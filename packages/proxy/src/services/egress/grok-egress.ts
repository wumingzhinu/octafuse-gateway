/**
 * grok 反代出口代理：undici ProxyAgent/dispatcher 接入 + CF clearance 注入。
 * 复用 core GrokProxyDirectory（游标粘滞轮转 + bundle 单飞/失效），
 * 配置来自环境变量（第一版；admin 二期接管）。
 *
 * 评审 R1-01：acquireGrokEgress 返回的租约必须真正接入请求——driver 把
 * dispatcher（ProxyAgent）传给 fetch，并把租约的 cf_cookies/cf_clearance/UA
 * 并入请求头（对齐 grok2api build_http_headers(lease=lease) 的语义）。
 */

import type { Dispatcher } from 'undici-types';
import { createRequire } from 'node:module';

/**
 * undici ProxyAgent 加载（运行时解析，两种途径依次尝试；均用 createRequire
 * 以兼容 tsx/ESM 执行环境）：
 * 1. `node:undici` 内置模块（Node >=22 标准途径）；
 * 2. hoisted `undici` 包（npm 树内 7.x，@types/node 传递依赖）。
 * 都不可用时降级为「无代理 dispatcher」，grok 直连路径不受影响。
 * 类型：undici-types（与全局 fetch 的 init.dispatcher 兼容）。
 */
const nodeRequire = createRequire(import.meta.url);
let ProxyAgentCtor: (new (options?: { uri?: string }) => Dispatcher) | null = null;
for (const specifier of ['node:undici', 'undici'] as const) {
	try {
		const mod = nodeRequire(specifier) as {
			ProxyAgent?: new (options?: { uri?: string }) => Dispatcher;
		};
		if (mod.ProxyAgent) {
			ProxyAgentCtor = mod.ProxyAgent;
			break;
		}
	} catch {
		// 下一个途径。
	}
}
import {
	GrokProxyDirectory,
	resolveProxyProfile,
	type EgressNode,
	type ProxyFeedback,
	type ProxyLease,
} from '@octafuse/core/grok-reverse';
import { readGrokRuntimeConfig, type GrokRuntimeConfig } from './grok-config';

let directory: GrokProxyDirectory | null = null;
let fingerprint = '';
/** ProxyAgent 缓存：proxyUrl → dispatcher（进程内复用连接池）。 */
const dispatcherCache = new Map<string, Dispatcher>();

function buildNodes(cfg: GrokRuntimeConfig): EgressNode[] {
	return cfg.proxyUrls.map((proxyUrl, i) => ({
		nodeId: `grok-egress-${i}`,
		proxyUrl,
		healthy: true,
		inflight: 0,
	}));
}

/** 取得出口代理目录（配置变化时重建）。 */
export function getGrokProxyDirectory(cfg = readGrokRuntimeConfig()): GrokProxyDirectory | null {
	const fp = `${cfg.egressMode}|${cfg.proxyUrls.join(',')}`;
	if (directory && fingerprint === fp) return directory;
	directory = new GrokProxyDirectory({
		egressMode: cfg.egressMode,
		nodes: buildNodes(cfg),
		clearanceMode: cfg.clearance.cfClearance ? 'manual' : 'none',
		clearanceHost: 'grok.com',
	});
	fingerprint = fp;
	return directory;
}

/** 测试钩子。 */
export function resetGrokProxyDirectory(): void {
	directory = null;
	fingerprint = '';
	dispatcherCache.clear();
}

/**
 * 按代理 URL 取得（或创建）undici ProxyAgent。
 * socks 系 URL 由 undici ProxyAgent 原生支持（socks5/socks5h/socks4）。
 */
export function getProxyDispatcher(proxyUrl: string): Dispatcher | undefined {
	const cached = dispatcherCache.get(proxyUrl);
	if (cached) return cached;
	if (!ProxyAgentCtor) return undefined;
	const agent = new ProxyAgentCtor({ uri: proxyUrl });
	dispatcherCache.set(proxyUrl, agent);
	return agent;
}

/** 测试钩子：关闭并清空 dispatcher 缓存。 */
export async function closeGrokDispatchers(): Promise<void> {
	for (const agent of dispatcherCache.values()) {
		try {
			await agent.close();
		} catch {
			// 关闭失败忽略（测试清理路径）。
		}
	}
	dispatcherCache.clear();
}

/**
 * 「配了代理但 ProxyAgent 不可用」的一次性告警（评审 R3-02）：
 * 两途径（node:undici / hoisted undici）都解析失败时降级直连，
 * 静默直连会被 Cloudflare 403——必须让运维看见。
 */
let missingProxyAgentWarned = false;
function warnMissingProxyAgentOnce(proxyUrl: string | null): void {
	if (missingProxyAgentWarned || !proxyUrl) return;
	missingProxyAgentWarned = true;
	console.warn(
		'[Gateway Grok] egress proxy configured but undici ProxyAgent unavailable ' +
			`(node:undici and hoisted undici both failed to load); falling back to DIRECT egress ` +
			`(proxyUrl=${proxyUrl}) — expect Cloudflare 403 without clearance`
	);
}

/** 测试钩子：重置一次性告警标记。 */
export function resetGrokProxyWarnings(): void {
	missingProxyAgentWarned = false;
}

export interface GrokEgressLease {
	/** 上游请求应走的代理 URL（null = 直连）。 */
	proxyUrl: string | null;
	/** undici dispatcher：driver 作为 fetch init.dispatcher 传入，请求真正走代理出口。 */
	dispatcher?: Dispatcher;
	/** 租约解析出的 CF clearance cookies / UA / cf_clearance（请求头注入用）。 */
	cfCookies: string;
	userAgent: string;
	cfClearance: string;
	/** 归还租约（失败时反馈 CHALLENGE 等，驱动 bundle 失效与游标轮转）。单射。 */
	feedback(result: ProxyFeedback): void;
	/** 原始 core 租约（headers 组装用）。 */
	lease: ProxyLease;
}

/**
 * 获取出口租约：proxyUrl + dispatcher + clearance 字段一次取齐。
 * 无代理配置时 proxyUrl=null 直连（无 dispatcher）。
 */
export function acquireGrokEgress(cfg = readGrokRuntimeConfig()): GrokEgressLease | null {
	const dir = getGrokProxyDirectory(cfg);
	if (!dir) return null;
	const lease = dir.acquire();

	// clearance bundle（manual 模式环境变量灌入）→ 画像解析（UA→浏览器族、
	// cf_clearance 提取），供 driver 并入请求头；对齐 resolve_proxy_profile。
	// 注意 cfCookies 透传原始租约值（clearance 合并是 buildSsoCookie 的职责——
	// 它会用 cfClearance 覆盖/追加 Cookie 里的旧 cf_clearance）。
	const profile = resolveProxyProfile(lease, cfg.clearance);

	// R3-02：配了代理出口但 ProxyAgent 不可用 → 一次性告警（不静默直连）。
	const dispatcher = lease.proxyUrl ? getProxyDispatcher(lease.proxyUrl) : undefined;
	if (lease.proxyUrl && !dispatcher) {
		warnMissingProxyAgentOnce(lease.proxyUrl);
	}

	let released = false;
	return {
		proxyUrl: lease.proxyUrl,
		dispatcher,
		cfCookies: profile.cfCookies,
		userAgent: profile.userAgent,
		cfClearance: profile.cfClearance,
		lease,
		feedback(result: ProxyFeedback): void {
			if (released) return;
			released = true;
			dir.feedback(lease, result);
		},
	};
}

/**
 * grok 账号租约运行时（目录注册表 + lease 绑定目录快照）。
 *
 * 从环境变量 / 路由 custom_params 灌入 sso token，复用 core GrokAccountDirectory
 * 的 quota/random 双策略、reserve/release/feedback 与配额轮换语义
 * （grok2api dataplane/account 的移植，见 packages/core/src/grok-reverse）。
 *
 * 并发安全（评审 R1-02）：模块级不再持有可变「当前目录」单例——目录按
 * (策略|冷却覆盖|token 集合|池) 指纹登记在注册表中；每次 reserve 时把所选
 * 目录快照绑定进 lease，release/feedback 一律走 lease 持有的目录实例。
 * 并发 prime 不同配置时各建各的目录，互不覆盖；进行中的 lease 的反馈
 * 始终落回它被预留时的目录。
 */

import {
	GrokAccountDirectory,
	poolCoolingSec,
	type AccountLease,
	type FeedbackKind,
} from '@octafuse/core/grok-reverse';
import type { GrokRuntimeConfig } from './grok-config';

export interface GrokAccountLease extends AccountLease {
	/** 租约创建时刻（ms），供反馈时间戳。 */
	acquiredAtMs: number;
	/**
	 * 预留时绑定的目录快照：反馈/释放恒定落回该目录，
	 * 不受后续配置变化或并发 prime 影响。
	 */
	directory: GrokAccountDirectory;
}

export interface AcquireAccountOptions {
	/** 候选池顺序（planner poolCandidates），逐池尝试。 */
	poolCandidates: number[];
	modeId: number;
	strategy?: 'quota' | 'random';
	/** 已试 token（换号重试）。 */
	excludeTokens?: string[];
	/** 配置快照（缺省用最近一次 primeGrokAccounts 的配置）。 */
	config?: GrokRuntimeConfig;
	/** token 集合（缺省用最近一次 primeGrokAccounts 的集合）。 */
	tokens?: string[];
	/** 池 ID（缺省 0）。 */
	pool?: number;
	nowMs?: number;
}

// ---------------------------------------------------------------------------
// 目录注册表（指纹 → 目录）。指纹相同复用，不同则并存——并发 prime 不互踩。
// ---------------------------------------------------------------------------

const directoryRegistry = new Map<string, GrokAccountDirectory>();
/** 最近一次 prime 的配置（acquire 未显式传参时沿用）。 */
let lastPrime: { config: GrokRuntimeConfig; tokens: string[]; pool: number } | null = null;

function fingerprint(cfg: GrokRuntimeConfig, tokens: string[], poolId: number): string {
	const clean = [...tokens].sort();
	return [
		cfg.strategy,
		cfg.coolingOverrides ? JSON.stringify(cfg.coolingOverrides) : '',
		poolId,
		clean.join(','),
	].join('|');
}

function buildDirectory(cfg: GrokRuntimeConfig, tokens: string[], poolId: number): GrokAccountDirectory {
	const next = new GrokAccountDirectory({
		strategy: cfg.strategy,
		maxInflight: 8,
		nowS: () => Math.floor(Date.now() / 1000),
	});
	for (const token of tokens) {
		// random 策略忽略配额：全部 mode 入桶即可选；quota 策略按配额入桶。
		if (cfg.strategy === 'random') {
			next.addRandomAccount(token, poolId);
		} else {
			next.addAccount({ token, poolId });
		}
	}
	return next;
}

/**
 * 取得（或按指纹登记）账号目录。token 集合为空返回 null。
 * 同指纹复用现有目录（配额/冷却状态延续）；异指纹并存互不影响。
 */
export function getGrokAccountDirectory(
	cfg: GrokRuntimeConfig,
	tokens: string[],
	poolId = 0
): GrokAccountDirectory | null {
	const clean = tokens.filter((t) => t !== '');
	if (clean.length === 0) return null;

	const fp = fingerprint(cfg, clean, poolId);
	const existing = directoryRegistry.get(fp);
	if (existing) return existing;

	const next = buildDirectory(cfg, clean, poolId);
	directoryRegistry.set(fp, next);
	return next;
}

/** 测试钩子：清空注册表与 prime 缓存。 */
export function resetGrokAccountDirectory(): void {
	directoryRegistry.clear();
	lastPrime = null;
}

/** driver 在 dispatch 入口灌入配置（登记目录 + 记住缺省参数）。 */
export function primeGrokAccounts(cfg: GrokRuntimeConfig, tokens: string[], poolId = 0): void {
	lastPrime = { config: cfg, tokens, pool: poolId };
	getGrokAccountDirectory(cfg, tokens, poolId);
}

/** 预留账号（inflight+1、last_use 刷新），lease 绑定目录快照。无可用账号返回 null。 */
export function acquireGrokAccount(options: AcquireAccountOptions): GrokAccountLease | null {
	const cfg = options.config ?? lastPrime?.config;
	const tokens = options.tokens ?? lastPrime?.tokens ?? [];
	const pool = options.pool ?? lastPrime?.pool ?? 0;
	if (!cfg) return null;

	const dir = getGrokAccountDirectory(cfg, tokens, pool);
	if (!dir) return null;

	const nowSValue =
		options.nowMs != null ? Math.floor(options.nowMs / 1000) : undefined;
	const lease = dir.reserve(options.poolCandidates, options.modeId, {
		excludeTokens: options.excludeTokens,
		nowSOverride: nowSValue,
	});
	if (!lease) return null;
	return { ...lease, acquiredAtMs: options.nowMs ?? Date.now(), directory: dir };
}

/**
 * 反馈（finally 语义，每次尝试结束必调）：
 * - release：inflight-1（落 lease 绑定的目录快照）；
 * - feedback：SUCCESS/RATE_LIMITED/UNAUTHORIZED/FORBIDDEN/SERVER_ERROR →
 *   配额清零或冷却（random）/ EXPIRED 出池（unauthorized）/ 健康衰减；
 * - invalidCredentials：命中无效凭证标记 → 直接 EXPIRED 出池。
 */
export function releaseGrokAccount(
	lease: GrokAccountLease | null,
	kind: FeedbackKind,
	options: { invalidCredentials?: boolean; nowMs?: number } = {}
): void {
	if (!lease) return;
	const dir = lease.directory;

	if (options.invalidCredentials) {
		dir.markInvalidCredentials(lease.token);
	}
	dir.feedback(lease.token, kind, lease.modeId, {
		nowSValue:
			options.nowMs != null ? Math.floor(options.nowMs / 1000) : undefined,
	});
	dir.release(lease);
}

/** 429 冷却秒（random 策略反馈用；导出供测试与诊断）。 */
export { poolCoolingSec };

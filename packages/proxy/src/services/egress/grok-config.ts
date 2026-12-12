/**
 * grok 反代 driver 的运行时配置读取（环境变量 + 路由 custom_params）。
 *
 * 账号池与出口代理属部署级配置（第一版：环境变量灌入，admin 二期接管）：
 * - GROK_ACCOUNTS_TOKENS：逗号分隔的 grok.com sso token（random 策略，池按
 *   GROK_ACCOUNT_POOL 缺省 basic=0）；
 * - GROK_ACCOUNT_STRATEGY：quota | random（缺省 random）；
 * - GROK_EGRESS_MODE：direct | single_proxy | proxy_pool（缺省 direct）；
 * - GROK_EGRESS_PROXIES：逗号分隔代理 URL（single_proxy 取首个；proxy_pool 全量）；
 * - GROK_CLEARANCE_COOKIES / GROK_CLEARANCE_UA / GROK_CLEARANCE：静态 CF clearance
 *   注入（manual 模式的外部刷新器可直接改环境变量滚动）；
 * - GROK_DYNAMIC_STATSIG：1 时启用 x-statsig-id 动态伪造模式。
 */

import type { ClearanceConfig } from '@octafuse/core/grok-reverse';
import type { EgressMode, SelectionStrategyLike } from './grok-types';

export interface GrokRuntimeConfig {
	strategy: 'quota' | 'random';
	egressMode: EgressMode;
	proxyUrls: string[];
	clearance: ClearanceConfig;
	dynamicStatsig: boolean;
	/** random 策略 429 冷却秒覆盖（缺省用 core 默认 basic=24h/super,heavy=2h/console=4h）。 */
	coolingOverrides: Record<string, number> | undefined;
}

function env(name: string): string | undefined {
	const v = process.env[name];
	return v != null && v !== '' ? v : undefined;
}

function envBool(name: string, procEnv: NodeJS.ProcessEnv = process.env): boolean {
	const v = procEnv[name];
	return v != null && v !== '' && ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

function splitList(value: string | undefined): string[] {
	if (!value) return [];
	return value
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
}

export function readGrokRuntimeConfig(procEnv: NodeJS.ProcessEnv = process.env): GrokRuntimeConfig {
	const strategyRaw = (procEnv.GROK_ACCOUNT_STRATEGY ?? '').trim().toLowerCase();
	const strategy: 'quota' | 'random' = strategyRaw === 'quota' ? 'quota' : 'random';

	const modeRaw = (procEnv.GROK_EGRESS_MODE ?? '').trim().toLowerCase();
	const egressMode: EgressMode =
		modeRaw === 'single_proxy' || modeRaw === 'proxy_pool' ? modeRaw : 'direct';

	const coolingOverrides: Record<string, number> = {};
	for (const [name, key] of [
		['GROK_COOLING_BASIC_SEC', 'basic'],
		['GROK_COOLING_SUPER_SEC', 'super'],
		['GROK_COOLING_HEAVY_SEC', 'heavy'],
	] as const) {
		const v = Number(procEnv[name]);
		if (Number.isFinite(v) && v >= 0) coolingOverrides[key] = Math.floor(v);
	}

	return {
		strategy,
		egressMode,
		proxyUrls: splitList(procEnv.GROK_EGRESS_PROXIES),
		clearance: {
			cfCookies: procEnv.GROK_CLEARANCE_COOKIES ?? '',
			userAgent: procEnv.GROK_CLEARANCE_UA ?? '',
			cfClearance: procEnv.GROK_CLEARANCE ?? '',
			browser: '',
		},
		dynamicStatsig: envBool('GROK_DYNAMIC_STATSIG', procEnv),
		coolingOverrides: Object.keys(coolingOverrides).length > 0 ? coolingOverrides : undefined,
	};
}

/**
 * 路由级 custom_params.grok 覆盖（可选）：
 * `{ "grok": { "modeId": 1, "strategy": "random", "pool": 0, "ssoTokens": ["…"] } }`。
 * 未配置时全部走环境变量缺省。
 */
export interface GrokRouteParams {
	modeId?: number;
	strategy?: 'quota' | 'random';
	pool?: number;
	ssoTokens?: string[];
	/** 该路由是否启用（缺省 true）。 */
	enabled?: boolean;
}

export function readGrokRouteParams(
	customParams: Record<string, unknown> | null | undefined
): GrokRouteParams {
	const raw = customParams?.grok;
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
	const p = raw as Record<string, unknown>;
	const out: GrokRouteParams = {};
	if (typeof p.modeId === 'number') out.modeId = p.modeId;
	if (p.strategy === 'quota' || p.strategy === 'random') out.strategy = p.strategy;
	if (typeof p.pool === 'number') out.pool = p.pool;
	if (Array.isArray(p.ssoTokens)) {
		out.ssoTokens = p.ssoTokens.filter((t): t is string => typeof t === 'string' && t !== '');
	}
	if (typeof p.enabled === 'boolean') out.enabled = p.enabled;
	return out;
}

export type { SelectionStrategyLike };

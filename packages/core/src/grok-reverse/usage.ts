/**
 * rate-limits 配额协议纯函数与无效凭证判定
 * —— 移植自 grok2api app/dataplane/reverse/protocol/xai_usage.py。
 *
 * HTTP 抓取部分（fetch_all_quotas 等）属于传输层，不在本纯逻辑层移植；
 * 这里保留 payload 构造、响应解析、无效凭证判定与配额窗口结构。
 */

import type { ProxyFeedbackKind } from './types';

/** modeId → rate-limits 请求 modelName（源：_MODE_NAMES）。 */
export const MODE_NAMES: Record<number, string> = {
	0: 'auto',
	1: 'fast',
	2: 'expert',
	3: 'heavy',
	4: 'grok-420-computer-use-sa',
};

/** rate-limits 请求失败时的默认窗口秒数（源：_DEFAULT_WINDOW_SECS）。 */
export const DEFAULT_WINDOW_SECS: Record<number, number> = {
	0: 7_200, // auto
	1: 86_400, // fast
	2: 7_200, // expert
	3: 7_200, // heavy
	4: 7_200, // grok_4_3
};

/** 构造 rate-limits 请求体：{"modelName": "fast"}（源：_build_payload）。 */
export function buildRateLimitsPayload(modeName: string): { modelName: string } {
	return { modelName: modeName };
}

/** 配额窗口（源：QuotaWindow，control/account/models.py）。 */
export interface QuotaWindow {
	remaining: number;
	total: number;
	windowSeconds: number;
	/** 估算的当前窗口结束时刻（ms）= syncedAt + window*1000。 */
	resetAt: number;
	syncedAt: number;
}

/** parse_rate_limits 的中间结果。 */
interface ParsedRateLimits {
	remaining: number;
	total: number;
	windowSeconds: number;
}

/**
 * 解析 rate-limits 扁平响应（源：parse_rate_limits）。
 * 必需字段 remainingQueries 缺失时返回 null。
 */
export function parseRateLimits(
	body: Record<string, unknown>,
	defaultWindowSeconds = 72_000
): ParsedRateLimits | null {
	const remaining = body.remainingQueries;
	if (remaining == null) return null;
	const total = body.totalQueries;
	const windowSecs = body.windowSizeSeconds;
	const rem = Number(remaining);
	return {
		remaining: Number.isFinite(rem) ? Math.trunc(rem) : 0,
		total:
			total != null && Number.isFinite(Number(total))
				? Math.trunc(Number(total))
				: Math.trunc(rem),
		windowSeconds:
			windowSecs != null && Number(windowSecs) > 0
				? Math.trunc(Number(windowSecs))
				: defaultWindowSeconds,
	};
}

/** 由解析结果构造 QuotaWindow（源：_to_quota_window）。 */
export function toQuotaWindow(data: ParsedRateLimits, syncedAtMs: number): QuotaWindow {
	const ws = data.windowSeconds;
	return {
		remaining: data.remaining,
		total: data.total,
		windowSeconds: ws,
		resetAt: syncedAtMs + ws * 1000,
		syncedAt: syncedAtMs,
	};
}

/** 九个无效/封禁账号标记（源：is_invalid_credentials_body）。 */
export const INVALID_CREDENTIALS_MARKERS = [
	'invalid-credentials',
	'bad-credentials',
	'failed to look up session id',
	'blocked-user',
	'email-domain-rejected',
	'session not found',
	'account suspended',
	'token revoked',
	'token expired',
] as const;

/** 响应体（小写化后）是否命中无效/封禁账号标记（源：is_invalid_credentials_body）。 */
export function isInvalidCredentialsBody(body: string | null | undefined): boolean {
	const text = String(body ?? '').toLowerCase();
	return INVALID_CREDENTIALS_MARKERS.some((marker) => text.includes(marker));
}

/** UpstreamError 语义：带状态码与响应体的上游错误。 */
export interface UpstreamErrorLike {
	status: number;
	body?: string;
	message?: string;
}

/**
 * 异常是否表明账号无效/被封（源：is_invalid_credentials_error）。
 * 仅 400/401/403 且响应体命中无效凭证标记时为 true。
 */
export function isInvalidCredentialsError(exc: UpstreamErrorLike | null | undefined): boolean {
	if (!exc) return false;
	if (![400, 401, 403].includes(exc.status)) return false;
	return isInvalidCredentialsBody(exc.body ?? '');
}

/**
 * 配额抓取失败 → 代理反馈类别（源：_proxy_feedback_kind_for_error）。
 * 无效凭证是账号问题而非代理问题 → FORBIDDEN（不误烧健康 clearance）。
 */
export function proxyFeedbackKindForFetchError(
	exc: UpstreamErrorLike | null | undefined,
	status?: number | null
): ProxyFeedbackKind {
	if (isInvalidCredentialsError(exc)) return 'forbidden';
	if (status === 429) return 'rate_limited';
	if (status === 403) return 'challenge';
	if (status === 401) return 'unauthorized';
	if (status != null && status >= 500) return 'upstream_5xx';
	return 'transport_error';
}

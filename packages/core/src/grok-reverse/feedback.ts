/**
 * 反代管道反馈 —— ReverseResult → 账号/代理反馈的结构构造。
 * 移植自 grok2api：
 *   app/dataplane/reverse/feedback.py
 *   app/dataplane/reverse/transport/_proxy_feedback.py
 */

import type { FeedbackKind, ProxyFeedback, ProxyFeedbackKind, ResultCategory, ReverseResult } from './types';

/** ResultCategory → FeedbackKind（账号侧）。 */
export function categoryToFeedbackKind(category: ResultCategory): FeedbackKind | null {
	switch (category) {
		case 'success':
			return 'success';
		case 'rate_limited':
			return 'rate_limited';
		case 'auth_failure':
			return 'unauthorized';
		case 'forbidden':
			return 'forbidden';
		case 'upstream_5xx':
		case 'transport_err':
			return 'server_error';
		default:
			return null;
	}
}

/** 账号补丁（源：control/account/commands.py AccountPatch 的delta字段子集）。 */
export interface AccountPatch {
	token: string;
	usageUseDelta?: number;
	usageFailDelta?: number;
	lastUseAt?: number;
	lastFailAt?: number;
	lastFailReason?: string;
	/** 仅 RATE_LIMITED 且 mode 有对应配额键时给出 {remaining:0}。 */
	quota?: { modeKey: 'quota_auto' | 'quota_fast' | 'quota_expert'; remaining: 0 };
}

const MODE_QUOTA_KEY: Record<number, 'quota_auto' | 'quota_fast' | 'quota_expert'> = {
	0: 'quota_auto',
	1: 'quota_fast',
	2: 'quota_expert',
};

/**
 * 由结果构造账号补丁（源：build_account_feedback）。
 *
 * SUCCESS → use+1 + last_use_at；RATE_LIMITED → fail+1 + 该 mode 配额置零；
 * 其他 → fail+1 + 失败原因。
 */
export function buildAccountFeedback(
	token: string,
	result: ReverseResult,
	options: { modeId?: number; nowMs?: number } = {}
): AccountPatch {
	const modeId = options.modeId ?? 0;
	const ts = options.nowMs ?? Date.now();

	if (result.category === 'success') {
		return { token, usageUseDelta: 1, lastUseAt: ts };
	}

	if (result.category === 'rate_limited') {
		const modeKey = MODE_QUOTA_KEY[modeId];
		const patch: AccountPatch = {
			token,
			usageFailDelta: 1,
			lastFailAt: ts,
			lastFailReason: `rate_limited (mode=${modeId})`,
		};
		if (modeKey) patch.quota = { modeKey, remaining: 0 };
		return patch;
	}

	return {
		token,
		usageFailDelta: 1,
		lastFailAt: ts,
		lastFailReason: result.error || result.category,
	};
}

/** ResultCategory → ProxyFeedbackKind（源：_CATEGORY_TO_PROXY 表）。 */
const CATEGORY_TO_PROXY: Partial<Record<ResultCategory, ProxyFeedbackKind>> = {
	success: 'success',
	rate_limited: 'rate_limited',
	auth_failure: 'unauthorized',
	forbidden: 'challenge',
	upstream_5xx: 'upstream_5xx',
	transport_err: 'transport_error',
};

/** 由 ReverseResult 构造代理反馈（源：build_proxy_feedback）。 */
export function buildProxyFeedback(result: ReverseResult): ProxyFeedback {
	const kind = CATEGORY_TO_PROXY[result.category] ?? 'transport_error';
	return {
		kind,
		statusCode: result.statusCode,
		reason: result.error,
	};
}

/**
 * 由上游 HTTP 错误构造代理反馈（源：transport/_proxy_feedback.upstream_feedback）。
 *
 * 401→UNAUTHORIZED、403→CHALLENGE（全部 403 视为疑似 CF）、429→RATE_LIMITED、
 * ≥500→UPSTREAM_5XX、其余→TRANSPORT_ERROR。
 */
export function upstreamFeedback(status: number | null | undefined): ProxyFeedback {
	const code = status ?? 0;
	let kind: ProxyFeedbackKind;
	if (code === 401) kind = 'unauthorized';
	else if (code === 403) kind = 'challenge';
	else if (code === 429) kind = 'rate_limited';
	else if (code >= 500) kind = 'upstream_5xx';
	else kind = 'transport_error';
	return { kind, statusCode: code || null };
}

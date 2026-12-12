/**
 * grok 反代 driver：账号池租约 → 出口代理 → app-chat SSE 上游请求 →
 * OpenAI 兼容流重组 → 失败反馈（配额轮换 / 失效标记）。
 *
 * 挂接方式：model_routes.adapter = 'grok-app-chat'（upstream_protocol 仍为
 * openai 经 normalize 兼容；driver 按 adapter 分派，见 proxy.ts proxyGrokChat）。
 * 账号凭据在账号池（provider.api_key 仅占位）；sso token 来自环境变量
 * GROK_ACCOUNTS_TOKENS 或路由 custom_params.grok.ssoTokens。
 *
 * 出口代理（评审 R1-01）：acquireGrokEgress 的租约真正接入请求——
 * proxyUrl 经 undici ProxyAgent 作为 fetch dispatcher 传递（SSE 流复用同一
 * dispatcher 直至流结束）；cf_cookies/cf_clearance/UA 并入请求头；
 * egress.feedback 按真实结果（成功/带内错误/HTTP 状态/传输异常）上报，
 * 驱动代理永标轮转与 CF clearance 失效（规格 §4.7）。
 */

import {
	buildChatPayload,
	buildHttpHeaders,
	buildSsoCookie,
	classifyResult,
	isInvalidCredentialsBody,
	ModeId,
	sanitizeHeaderValue,
	type ResultCategory,
} from '@octafuse/core/grok-reverse';
import { CHAT } from '@octafuse/core/grok-reverse';
import type { ProxyFeedbackKind } from '@octafuse/core/grok-reverse';
import type { RouteResult } from '../model-router';
import type { UsageFromStream } from '../proxy';
import { fetchUntilHeaders } from './upstream-fetch-timeout';
import { extractUpstreamRequestId } from './upstream-request-id';
import type { RequestTimingAttempt, RequestTimingCollector } from '../request-timing';
import { readGrokRouteParams, readGrokRuntimeConfig } from './grok-config';
import {
	acquireGrokAccount,
	primeGrokAccounts,
	releaseGrokAccount,
	type GrokAccountLease,
} from './grok-account-lease';
import { acquireGrokEgress, type GrokEgressLease } from './grok-egress';
import { flattenOpenAiMessages } from './grok-message';
import { GrokOpenAiStreamRebuilder } from './grok-stream-rebuilder';

const EMPTY_USAGE: UsageFromStream = {
	input_tokens: 0,
	output_tokens: 0,
	cache_read_tokens: 0,
	cache_write_tokens: 0,
	reasoning_tokens: 0,
	total_tokens: 0,
	raw_usage: null,
};

/** ResultCategory → 账号 FeedbackKind（core feedback.categoryToFeedbackKind 的 driver 内联，避免额外导入面）。 */
const CATEGORY_TO_FEEDBACK: Record<ResultCategory, 'success' | 'rate_limited' | 'unauthorized' | 'forbidden' | 'server_error' | null> = {
	success: 'success',
	rate_limited: 'rate_limited',
	auth_failure: 'unauthorized',
	forbidden: 'forbidden',
	upstream_5xx: 'server_error',
	transport_err: 'server_error',
	not_found: null,
	unknown: null,
};

/** HTTP 状态 → 代理反馈类别（源 transport/_proxy_feedback.upstream_feedback 规则）。 */
function proxyFeedbackKindForStatus(status: number): ProxyFeedbackKind {
	if (status === 401) return 'unauthorized';
	if (status === 403) return 'challenge';
	if (status === 429) return 'rate_limited';
	if (status >= 500) return 'upstream_5xx';
	return 'transport_error';
}

/** 供 upstream-failure-classifier 桥接：grok 类别 → octafuse 动作口径。 */
export function grokCategoryToFailureAction(category: ResultCategory): {
	action: 'retry_key' | 'fail_immediately';
	failureKind?: 'rate_limit' | 'server' | 'auth';
} {
	switch (category) {
		case 'rate_limited':
			return { action: 'retry_key', failureKind: 'rate_limit' };
		case 'auth_failure':
			return { action: 'retry_key', failureKind: 'auth' };
		case 'upstream_5xx':
		case 'transport_err':
			return { action: 'retry_key', failureKind: 'server' };
		default:
			return { action: 'fail_immediately' };
	}
}

export type GrokDispatchOptions = {
	headersTimeoutMs?: number;
	/** 测试注入：fetch 实现。 */
	fetchImpl?: typeof fetch;
	/** 测试注入：nowMs。 */
	nowMs?: number;
};

export type GrokDispatchResult = {
	response: Response;
	usagePromise: Promise<UsageFromStream>;
	upstreamRequestId: string | null;
};

export async function dispatchGrokChatRoute(
	route: RouteResult,
	body: Record<string, unknown>,
	requestSignal?: AbortSignal,
	timing?: RequestTimingCollector | null,
	attempt?: RequestTimingAttempt,
	options?: GrokDispatchOptions
): Promise<GrokDispatchResult> {
	const doFetch = options?.fetchImpl ?? fetch;
	const nowMs = options?.nowMs ?? Date.now();
	const cfg = readGrokRuntimeConfig();
	const routeParams = readGrokRouteParams(route.customParams);

	// 路由停用：对齐源 _validate_chat 的 model_not_found 语义——不 throw，
	// 返回 404 JSON（failover-dispatch 视为 fail_immediately，不重试其它候选）。
	if (routeParams.enabled === false) {
		return routeDisabledResponse(route.providerModelName);
	}

	const tokens =
		routeParams.ssoTokens && routeParams.ssoTokens.length > 0
			? routeParams.ssoTokens
			: splitEnvList(process.env.GROK_ACCOUNTS_TOKENS);
	const poolId = routeParams.pool ?? 0;
	const modeId = routeParams.modeId ?? ModeId.AUTO;

	// 账号池灌入（注册表按指纹登记；lease 绑定目录快照，反馈不受并发 prime 影响）。
	primeGrokAccounts(cfg, tokens, poolId);

	const lease = acquireGrokAccount({
		poolCandidates: [poolId],
		modeId,
		strategy: routeParams.strategy ?? cfg.strategy,
		tokens,
		pool: poolId,
		config: cfg,
		nowMs,
	});
	if (!lease) {
		// 无可用账号：对齐 grok2api RATE_LIMITED 语义 → 429 + Retry-After。
		return noAvailableAccountResponse(route.providerModelName);
	}

	const egress = acquireGrokEgress(cfg);

	// 账号反馈（单射；lease 绑定目录快照，恒定落回预留时的目录）。
	let accountFeedbackGiven = false;
	const giveAccountFeedback = (category: ResultCategory | null, invalidCredentials = false) => {
		if (accountFeedbackGiven) return;
		accountFeedbackGiven = true;
		const kind = category ? CATEGORY_TO_FEEDBACK[category] : null;
		releaseGrokAccount(lease, kind ?? 'server_error', { invalidCredentials, nowMs });
	};

	// 代理反馈（单射；按真实结果上报——评审 R1-01）。
	let egressFeedbackGiven = false;
	const giveEgressFeedback = (kind: ProxyFeedbackKind, statusCode?: number | null) => {
		if (!egress || egressFeedbackGiven) return;
		egressFeedbackGiven = true;
		egress.feedback({ kind, statusCode: statusCode ?? null });
	};

	try {
		const flattened = flattenOpenAiMessages(body.messages);
		// 附件防护（评审 R1-08）：fileAttachments 只接受已上传资产 id
		// （upload-file 换得的短 id）。image_url/data URI/文件名在批次 5
		// 接入 asset_upload 前一律不进 fileAttachments——grok 上游会把
		// 非 id 字符串当资产引用处理导致 400/脏数据。
		const payload = buildChatPayload({
			message: flattened.message,
			modeId,
			fileAttachments: [],
			requestOverrides: pickChatOverrides(body),
		});

		const headers = buildHttpHeaders(lease.token, {
			clearanceConfig: cfg.clearance,
			dynamicStatsig: cfg.dynamicStatsig,
		});
		// clearance 注入（评审 R1-01）：租约/画像解析出的 cf_clearance 覆盖或
		// 追加进 Cookie（对齐 grok2api build_http_headers(lease=lease) 链路：
		// buildSsoCookie 内 cf_clearance 强制覆盖 cf_cookies 中的旧值）。
		if (egress?.cfClearance) {
			headers.Cookie = buildSsoCookie(lease.token, {
				cfCookies: egress.cfCookies,
				cfClearance: egress.cfClearance,
			});
		}
		if (egress?.userAgent) {
			headers['User-Agent'] = sanitizeHeaderValue(egress.userAgent, { field: 'user_agent' });
		}

		const response = await fetchUntilHeaders(
			CHAT,
			{
				method: 'POST',
				headers,
				body: JSON.stringify(payload),
				signal: requestSignal,
				// undici dispatcher：请求与后续 SSE 流真正走代理出口。
				...(egress?.dispatcher ? { dispatcher: egress.dispatcher } : {}),
			} as RequestInit & { dispatcher?: unknown },
			options?.headersTimeoutMs,
			doFetch
		);
		timing?.markAttemptHeaders(attempt, response.status);
		const upstreamRequestId = extractUpstreamRequestId(response.headers);

		// 错误体只读一次（评审 R1-06）：先取文本供分类与无效凭证判定，
		// 再以同一文本重建透传响应，避免 response.text() 二次消费抛错。
		let errorBody = '';
		if (!response.ok) {
			errorBody = await safeReadBody(response);
		}
		const category = classifyResult(response.status, response.ok ? '' : errorBody);

		if (category === 'success' && response.body) {
			const rebuilder = new GrokOpenAiStreamRebuilder({
				model: route.providerModelName,
				emitReasoning: true,
				appendSources: true,
			});
			giveAccountFeedback('success');

			const { stream, usagePromise: rebundleUsage } = rebundleUpstream(
				response.body,
				rebuilder,
				requestSignal
			);

			const usagePromise = rebundleUsage.then((snap) => {
				// 代理反馈按流的真实结局上报（评审 R1-01）：
				// 流内错误 → transport_error（代理永标轮转）；正常收尾 → success。
				giveEgressFeedback(snap.streamError ? 'transport_error' : 'success', 200);
				const usage: UsageFromStream = { ...EMPTY_USAGE };
				if (snap.streamError) usage.stream_error = snap.streamError;
				if (snap.cancelled) usage.cancelled = true;
				return usage;
			});

			return {
				response: new Response(stream, {
					status: 200,
					headers: {
						'Content-Type': 'text/event-stream',
						'Cache-Control': 'no-cache',
						Connection: 'keep-alive',
					},
				}),
				usagePromise,
				upstreamRequestId,
			};
		}

		// 非 2xx：分类反馈后透传错误响应（failover-dispatch 按 classifyUpstreamHttpFailure 接管）。
		const invalidCredentials = !response.ok && isInvalidCredentialsBody(errorBody);
		giveAccountFeedback(category, invalidCredentials);
		// 代理反馈按真实 HTTP 状态（403→CHALLENGE 作废 clearance、401→UNAUTHORIZED、
		// 429/5xx/其他按源 _proxy_feedback 规则）。
		giveEgressFeedback(proxyFeedbackKindForStatus(response.status), response.status);

		return {
			response: new Response(errorBody, {
				status: response.status,
				statusText: response.statusText,
				headers: { 'Content-Type': response.headers.get('Content-Type') ?? 'application/json' },
			}),
			usagePromise: Promise.resolve({ ...EMPTY_USAGE }),
			upstreamRequestId,
		};
	} catch (err) {
		// 传输异常：账号按 server_error 衰减，代理按 transport_error 轮转。
		giveAccountFeedback('transport_err');
		giveEgressFeedback('transport_error');
		throw err;
	}
}

/** 上游 SSE body → OpenAI SSE 流（复用 rebuilder 逐行重组）。 */
function rebundleUpstream(
	upstreamBody: ReadableStream<Uint8Array>,
	rebuilder: GrokOpenAiStreamRebuilder,
	requestSignal?: AbortSignal
): {
	stream: ReadableStream<Uint8Array>;
	usagePromise: Promise<{ streamError: string | null; cancelled: boolean }>;
} {
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let buffer = '';
	let streamError: string | null = null;

	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const writer = writable.getWriter();

	const pump = (async () => {
		const reader = upstreamBody.getReader();
		try {
			for (;;) {
				if (requestSignal?.aborted) break;
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let nl: number;
				while ((nl = buffer.indexOf('\n')) !== -1) {
					const line = buffer.slice(0, nl);
					buffer = buffer.slice(nl + 1);
					const out = rebuilder.feedLine(line);
					if (out) await writer.write(encoder.encode(out));
				}
			}
			const tail = rebuilder.finish(streamError);
			if (tail) await writer.write(encoder.encode(tail));
		} catch (err) {
			streamError = err instanceof Error ? err.message : String(err);
			try {
				const tail = rebuilder.finish(streamError);
				if (tail) await writer.write(encoder.encode(tail));
			} catch {
				// writer 已关闭。
			}
		} finally {
			try {
				await writer.close();
			} catch {
				// 客户端断连后关闭失败可忽略。
			}
		}
	})();

	const usagePromise = pump.then(() => ({
		streamError,
		cancelled: requestSignal?.aborted === true,
	}));

	return { stream: readable, usagePromise };
}

function noAvailableAccountResponse(model: string): GrokDispatchResult {
	const body = JSON.stringify({
		error: {
			message: 'No grok account available (pool exhausted or cooling down); retry later',
			type: 'rate_limit_error',
			code: 'grok_no_account',
		},
	});
	return {
		response: new Response(body, {
			status: 429,
			headers: {
				'Content-Type': 'application/json',
				'Retry-After': '30',
			},
		}),
		usagePromise: Promise.resolve({ ...EMPTY_USAGE }),
		upstreamRequestId: null,
	};
}

/** 路由停用响应：对齐源 _validate_chat 的 model_not_found 404 形态。 */
function routeDisabledResponse(model: string): GrokDispatchResult {
	const body = JSON.stringify({
		error: {
			message: `Model '${model}' does not exist or you do not have access to it.`,
			type: 'invalid_request_error',
			code: 'model_not_found',
			},
	});
	return {
		response: new Response(body, {
			status: 404,
			headers: { 'Content-Type': 'application/json' },
		}),
		usagePromise: Promise.resolve({ ...EMPTY_USAGE }),
		upstreamRequestId: null,
	};
}

/** 读取错误体文本（一次消费；失败回空串）。 */
async function safeReadBody(response: Response): Promise<string> {
	try {
		return await response.text();
	} catch {
		return '';
	}
}

function splitEnvList(value: string | undefined): string[] {
	if (!value) return [];
	return value.split(',').map((s) => s.trim()).filter(Boolean);
}

/** OpenAI 请求体 → grok request_overrides 白名单（temperature 等直接平铺覆盖）。 */
function pickChatOverrides(body: Record<string, unknown>): Record<string, unknown> | null {
	const out: Record<string, unknown> = {};
	if (body.stream === false) out.disableTextFollowUps = true;
	return Object.keys(out).length > 0 ? out : null;
}

export type { GrokAccountLease, GrokEgressLease };

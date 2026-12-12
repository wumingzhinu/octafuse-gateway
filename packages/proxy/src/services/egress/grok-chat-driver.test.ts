import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';
import {
	dispatchGrokChatRoute,
	grokCategoryToFailureAction,
} from './grok-chat-driver';
import { resetGrokAccountDirectory } from './grok-account-lease';
import { resetGrokProxyDirectory } from './grok-egress';
import type { RouteResult } from '../model-router';

function route(overrides: Partial<RouteResult> = {}): RouteResult {
	return {
		targetId: 'route-1',
		modelSurfaceId: null,
		routePoolId: null,
		providerId: 'prov-grok',
		providerName: 'Grok',
		providerKind: 'grok',
		providerModelName: 'grok-4',
		upstreamProtocol: 'openai',
		upstreamOperation: 'chat',
		adapter: 'grok-app-chat',
		providerEndpoints: {},
		providerApiKey: 'placeholder',
		priceOverrideRaw: null,
		routeMeteredProfileJson: null,
		routeChargedProfileJson: null,
		customParams: null,
		routeGroup: 'default',
		routePriority: 0,
		routeWeight: 1,
		...overrides,
	};
}

function sseResponse(lines: string[], status = 200): Response {
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const line of lines) controller.enqueue(encoder.encode(line + '\n'));
			controller.close();
		},
	});
	return new Response(stream, {
		status,
		headers: { 'Content-Type': 'text/event-stream' },
	});
}

function collectStream(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = '';
	return (async () => {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
		}
		return text;
	})();
}

const CHAT_LINES = [
	'data: {"result":{"response":{"token":"Hello","messageTag":"final"}}}',
	'data: {"result":{"response":{"token":" grok","messageTag":"final","webSearchResults":{"results":[{"url":"https://a.com","title":"A"}]}}}}',
	'data: [DONE]',
];

beforeEach(() => {
	resetGrokAccountDirectory();
	resetGrokProxyDirectory();
	process.env.GROK_ACCOUNTS_TOKENS = 'sso-test-token';
	delete process.env.GROK_EGRESS_MODE;
	delete process.env.GROK_EGRESS_PROXIES;
	delete process.env.GROK_CLEARANCE;
	delete process.env.GROK_DYNAMIC_STATSIG;
});

describe('grok-chat-driver dispatch', () => {
	it('streams OpenAI-compatible SSE from app-chat frames with Sources suffix', async () => {
		let capturedUrl = '';
		let capturedHeaders: Headers | null = null;
		let capturedBody: Record<string, unknown> | null = null;
		const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
			capturedUrl = String(url);
			capturedHeaders = new Headers(init?.headers);
			capturedBody = JSON.parse(String(init?.body));
			return sseResponse(CHAT_LINES);
		}) as unknown as typeof fetch;

		const result = await dispatchGrokChatRoute(
			route(),
			{ model: 'grok-4', messages: [{ role: 'user', content: 'hi' }], stream: true },
			undefined,
			undefined,
			undefined,
			{ fetchImpl }
		);

		assert.equal(capturedUrl, 'https://grok.com/rest/app-chat/conversations/new');
		assert.ok(capturedHeaders?.get('x-statsig-id'));
		assert.ok(capturedHeaders?.get('Cookie')?.includes('sso=sso-test-token'));
		assert.equal(capturedBody?.message, '[user]: hi');
		assert.equal(capturedBody?.modeId, 'auto');

		const text = await collectStream(result.response.body!);
		assert.ok(text.includes('"content":"Hello"'));
		assert.ok(text.includes('"content":" grok"'));
		assert.ok(text.includes('## Sources'));
		assert.ok(text.includes('[grok2api-sources]: #'));
		assert.ok(text.includes('[A](https://a.com)'));
		assert.ok(text.endsWith('data: [DONE]\n\n'));

		const usage = await result.usagePromise;
		assert.equal(usage.input_tokens, 0);
		assert.equal(usage.stream_error, undefined);
	});

	it('passes the egress dispatcher into fetch init (R1-01)', async () => {
		process.env.GROK_EGRESS_MODE = 'single_proxy';
		process.env.GROK_EGRESS_PROXIES = 'http://proxy.local:8080';
		let capturedInit: RequestInit | null = null;
		const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
			capturedInit = init ?? null;
			return sseResponse(['data: [DONE]']);
		}) as unknown as typeof fetch;

		await dispatchGrokChatRoute(
			route(),
			{ messages: [{ role: 'user', content: 'hi' }] },
			undefined,
			undefined,
			undefined,
			{ fetchImpl }
		);

		assert.ok(capturedInit, 'fetch called');
		const dispatcher = (capturedInit as { dispatcher?: unknown } | null)?.dispatcher;
		assert.ok(dispatcher, 'dispatcher present in fetch init when egress proxied');
		// 直连模式不带 dispatcher。
		resetGrokProxyDirectory();
		delete process.env.GROK_EGRESS_MODE;
		delete process.env.GROK_EGRESS_PROXIES;
		capturedInit = null;
		await dispatchGrokChatRoute(
			route(),
			{ messages: [{ role: 'user', content: 'hi' }] },
			undefined,
			undefined,
			undefined,
			{ fetchImpl }
		);
		assert.equal((capturedInit as { dispatcher?: unknown } | null)?.dispatcher, undefined);
	});

	it('injects configured cf_clearance into the Cookie header (R1-01)', async () => {
		process.env.GROK_CLEARANCE = 'CLEAR-VAL';
		process.env.GROK_CLEARANCE_UA = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0.0.0';
		let capturedHeaders: Headers | null = null;
		const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
			capturedHeaders = new Headers(init?.headers);
			return sseResponse(['data: [DONE]']);
		}) as unknown as typeof fetch;

		await dispatchGrokChatRoute(
			route(),
			{ messages: [{ role: 'user', content: 'hi' }] },
			undefined,
			undefined,
			undefined,
			{ fetchImpl }
		);
		const cookie = capturedHeaders?.get('Cookie') ?? '';
		assert.ok(cookie.includes('cf_clearance=CLEAR-VAL'), `cookie=${cookie}`);
		assert.ok((capturedHeaders?.get('User-Agent') ?? '').includes('Chrome/131'));
	});

	it('returns 429 + Retry-After when the account pool is empty', async () => {
		delete process.env.GROK_ACCOUNTS_TOKENS;
		const fetchImpl = (async () => {
			throw new Error('fetch must not be called without an account');
		}) as unknown as typeof fetch;

		const result = await dispatchGrokChatRoute(
			route({ customParams: { grok: { ssoTokens: [] } } }),
			{ messages: [{ role: 'user', content: 'hi' }] },
			undefined,
			undefined,
			undefined,
			{ fetchImpl }
		);
		assert.equal(result.response.status, 429);
		assert.equal(result.response.headers.get('Retry-After'), '30');
		const body = (await result.response.json()) as { error?: { code?: string } };
		assert.equal(body.error?.code, 'grok_no_account');
	});

	it('enabled=false returns model_not_found 404 instead of throwing (R1-08)', async () => {
		const fetchImpl = (async () => {
			throw new Error('fetch must not be called for a disabled route');
		}) as unknown as typeof fetch;

		const result = await dispatchGrokChatRoute(
			route({ customParams: { grok: { enabled: false } } }),
			{ messages: [{ role: 'user', content: 'hi' }] },
			undefined,
			undefined,
			undefined,
			{ fetchImpl }
		);
		assert.equal(result.response.status, 404);
		const body = (await result.response.json()) as { error?: { code?: string; type?: string } };
		assert.equal(body.error?.code, 'model_not_found');
		assert.equal(body.error?.type, 'invalid_request_error');
	});

	it('classifies 429 upstream and feeds back rate_limited (error passthrough with readable body)', async () => {
		const fetchImpl = (async () =>
			new Response('{"error":"slow"}', { status: 429 })) as unknown as typeof fetch;

		const result = await dispatchGrokChatRoute(
			route(),
			{ messages: [{ role: 'user', content: 'hi' }] },
			undefined,
			undefined,
			undefined,
			{ fetchImpl }
		);
		assert.equal(result.response.status, 429);
		// 错误体可二次读取（R1-06：透传响应是重建的，不是已消费的原响应）。
		assert.equal(await result.response.text(), '{"error":"slow"}');
	});

	it('expires the account on invalid-credentials body (403)', async () => {
		const fetchImpl = (async () =>
			new Response('blocked-user: session revoked', { status: 403 })) as unknown as typeof fetch;

		const result = await dispatchGrokChatRoute(
			route(),
			{ messages: [{ role: 'user', content: 'hi' }] },
			undefined,
			undefined,
			undefined,
			{ fetchImpl }
		);
		assert.equal(result.response.status, 403);
		// 反馈后账号 EXPIRED：下一次 dispatch 拿不到该 token → 429 无账号。
		const second = await dispatchGrokChatRoute(
			route(),
			{ messages: [{ role: 'user', content: 'hi' }] },
			undefined,
			undefined,
			undefined,
			{ fetchImpl }
		);
		assert.equal(second.response.status, 429);
	});

	it('route custom_params.grok.modeId flows into the app-chat payload', async () => {
		let capturedBody: Record<string, unknown> | null = null;
		const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
			capturedBody = JSON.parse(String(init?.body));
			return sseResponse(['data: [DONE]']);
		}) as unknown as typeof fetch;

		await dispatchGrokChatRoute(
			route({ customParams: { grok: { modeId: 2 } } }),
			{ messages: [{ role: 'user', content: 'hi' }] },
			undefined,
			undefined,
			undefined,
			{ fetchImpl }
		);
		assert.equal(capturedBody?.modeId, 'expert');
	});

	it('keeps un-uploaded attachments out of fileAttachments (R1-08)', async () => {
		let capturedBody: Record<string, unknown> | null = null;
		const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
			capturedBody = JSON.parse(String(init?.body));
			return sseResponse(['data: [DONE]']);
		}) as unknown as typeof fetch;

		await dispatchGrokChatRoute(
			route(),
			{
				messages: [
					{
						role: 'user',
						content: [
							{ type: 'text', text: 'look' },
							{ type: 'image_url', image_url: { url: 'https://x/i.png' } },
						],
					},
				],
			},
			undefined,
			undefined,
			undefined,
			{ fetchImpl }
		);
		// 附件未上传（批次 5 待办）→ fileAttachments 必须为空。
		assert.deepEqual(capturedBody?.fileAttachments, []);
	});

	it('propagates transport errors after feedback (failover layer retries)', async () => {
		const fetchImpl = (async () => {
			throw new Error('connection reset');
		}) as unknown as typeof fetch;

		await assert.rejects(
			dispatchGrokChatRoute(
				route(),
				{ messages: [{ role: 'user', content: 'hi' }] },
				undefined,
				undefined,
				undefined,
				{ fetchImpl }
			),
			/connection reset/
		);
	});
});

describe('grok-category bridge to upstream-failure-classifier actions', () => {
	it('maps grok ResultCategory to retry_key/fail_immediately actions', () => {
		assert.deepEqual(grokCategoryToFailureAction('rate_limited'), {
			action: 'retry_key',
			failureKind: 'rate_limit',
		});
		assert.deepEqual(grokCategoryToFailureAction('auth_failure'), {
			action: 'retry_key',
			failureKind: 'auth',
		});
		assert.deepEqual(grokCategoryToFailureAction('upstream_5xx'), {
			action: 'retry_key',
			failureKind: 'server',
		});
		assert.deepEqual(grokCategoryToFailureAction('transport_err'), {
			action: 'retry_key',
			failureKind: 'server',
		});
		assert.deepEqual(grokCategoryToFailureAction('forbidden'), { action: 'fail_immediately' });
		assert.deepEqual(grokCategoryToFailureAction('not_found'), { action: 'fail_immediately' });
		assert.deepEqual(grokCategoryToFailureAction('success'), { action: 'fail_immediately' });
	});
});

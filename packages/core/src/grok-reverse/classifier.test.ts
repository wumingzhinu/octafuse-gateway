import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyResult } from './classifier';
import {
	isInvalidCredentialsBody,
	isInvalidCredentialsError,
	parseRateLimits,
	toQuotaWindow,
	buildRateLimitsPayload,
	proxyFeedbackKindForFetchError,
	MODE_NAMES,
	DEFAULT_WINDOW_SECS,
} from './usage';

describe('grok-reverse classifier', () => {
	it('classifies 200 as success', () => {
		assert.equal(classifyResult(200, ''), 'success');
		assert.equal(classifyResult(200, 'anything'), 'success');
	});

	it('classifies 429 as rate_limited', () => {
		assert.equal(classifyResult(429, 'rate limit'), 'rate_limited');
	});

	it('classifies 401 as auth_failure regardless of body', () => {
		assert.equal(classifyResult(401, ''), 'auth_failure');
		assert.equal(classifyResult(401, 'nope'), 'auth_failure');
	});

	it('classifies 400: invalid-credentials → auth_failure, otherwise unknown', () => {
		assert.equal(classifyResult(400, '{"error":"invalid-credentials"}'), 'auth_failure');
		assert.equal(classifyResult(400, 'bad request'), 'unknown');
	});

	it('classifies 403 branches: invalid-credentials, cloudflare, generic', () => {
		assert.equal(classifyResult(403, 'Account suspended: token revoked'), 'auth_failure');
		assert.equal(classifyResult(403, '<title>cf-challenge page</title>'), 'forbidden');
		assert.equal(classifyResult(403, 'Cloudflare ray id 123'), 'forbidden');
		// 泛化 403 也归 FORBIDDEN（源行为）。
		assert.equal(classifyResult(403, ''), 'forbidden');
		assert.equal(classifyResult(403, 'waf block'), 'forbidden');
	});

	it('classifies 404 as not_found and >=500 as upstream_5xx', () => {
		assert.equal(classifyResult(404, ''), 'not_found');
		assert.equal(classifyResult(500, 'oops'), 'upstream_5xx');
		assert.equal(classifyResult(502, ''), 'upstream_5xx');
		assert.equal(classifyResult(503, ''), 'upstream_5xx');
	});

	it('classifies other statuses as unknown', () => {
		assert.equal(classifyResult(418, 'teapot'), 'unknown');
		assert.equal(classifyResult(301, ''), 'unknown');
	});
});

describe('grok-reverse usage', () => {
	it('covers all nine invalid-credentials markers (case-insensitive)', () => {
		const markers = [
			'invalid-credentials',
			'bad-credentials',
			'failed to look up session id',
			'blocked-user',
			'email-domain-rejected',
			'session not found',
			'account suspended',
			'token revoked',
			'token expired',
		];
		for (const marker of markers) {
			assert.equal(isInvalidCredentialsBody(`prefix ${marker.toUpperCase()} suffix`), true, marker);
			assert.equal(isInvalidCredentialsBody(marker), true, marker);
		}
		assert.equal(isInvalidCredentialsBody('all good'), false);
		assert.equal(isInvalidCredentialsBody(''), false);
		assert.equal(isInvalidCredentialsBody(null), false);
	});

	it('isInvalidCredentialsError only fires for 400/401/403 with marker body', () => {
		assert.equal(isInvalidCredentialsError({ status: 401, body: 'invalid-credentials' }), true);
		assert.equal(isInvalidCredentialsError({ status: 403, body: 'blocked-user' }), true);
		assert.equal(isInvalidCredentialsError({ status: 429, body: 'invalid-credentials' }), false);
		assert.equal(isInvalidCredentialsError({ status: 401, body: 'plain' }), false);
		assert.equal(isInvalidCredentialsError(null), false);
	});

	it('parseRateLimits returns null when remainingQueries missing', () => {
		assert.equal(parseRateLimits({}), null);
		assert.equal(parseRateLimits({ totalQueries: 5 }), null);
	});

	it('parseRateLimits tolerates missing total/window fields', () => {
		const r = parseRateLimits({ remainingQueries: 7 }, 3600);
		assert.deepEqual(r, { remaining: 7, total: 7, windowSeconds: 3600 });

		const r2 = parseRateLimits({ remainingQueries: 3, totalQueries: 20, windowSizeSeconds: 7200 });
		assert.deepEqual(r2, { remaining: 3, total: 20, windowSeconds: 7200 });

		// windowSizeSeconds 为 0 / null 时用默认值。
		const r3 = parseRateLimits({ remainingQueries: 1, windowSizeSeconds: 0 }, 86_400);
		assert.equal(r3?.windowSeconds, 86_400);
	});

	it('toQuotaWindow computes resetAt = syncedAt + window*1000', () => {
		const w = toQuotaWindow({ remaining: 10, total: 20, windowSeconds: 7200 }, 1_000_000);
		assert.equal(w.resetAt, 1_000_000 + 7_200_000);
		assert.equal(w.syncedAt, 1_000_000);
	});

	it('rate-limits payload/mode tables match source', () => {
		assert.deepEqual(buildRateLimitsPayload('fast'), { modelName: 'fast' });
		assert.equal(MODE_NAMES[4], 'grok-420-computer-use-sa');
		assert.equal(DEFAULT_WINDOW_SECS[1], 86_400);
		assert.equal(DEFAULT_WINDOW_SECS[0], 7_200);
	});

	it('maps fetch errors to proxy feedback kinds without burning healthy clearance', () => {
		assert.equal(proxyFeedbackKindForFetchError({ status: 403, body: 'invalid-credentials' }, 403), 'forbidden');
		assert.equal(proxyFeedbackKindForFetchError(null, 429), 'rate_limited');
		assert.equal(proxyFeedbackKindForFetchError(null, 403), 'challenge');
		assert.equal(proxyFeedbackKindForFetchError(null, 401), 'unauthorized');
		assert.equal(proxyFeedbackKindForFetchError(null, 503), 'upstream_5xx');
		assert.equal(proxyFeedbackKindForFetchError(null, null), 'transport_error');
	});
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	buildAccountFeedback,
	buildProxyFeedback,
	categoryToFeedbackKind,
	upstreamFeedback,
} from './feedback';
import type { ReverseResult } from './types';

function result(category: ReverseResult['category'], statusCode = 0): ReverseResult {
	return { category, statusCode, body: '', error: '', latencyMs: 0 };
}

describe('grok-reverse feedback: account patch', () => {
	it('success → use+1 with last_use_at', () => {
		const patch = buildAccountFeedback('tok', result('success'), { nowMs: 5_000 });
		assert.equal(patch.usageUseDelta, 1);
		assert.equal(patch.lastUseAt, 5_000);
		assert.equal(patch.usageFailDelta, undefined);
	});

	it('rate_limited → fail+1 and zeroes the mode quota for mapped modes', () => {
		for (const [modeId, modeKey] of [
			[0, 'quota_auto'],
			[1, 'quota_fast'],
			[2, 'quota_expert'],
		] as const) {
			const patch = buildAccountFeedback('tok', result('rate_limited', 429), {
				modeId,
				nowMs: 1,
			});
			assert.equal(patch.usageFailDelta, 1);
			assert.equal(patch.lastFailReason, `rate_limited (mode=${modeId})`);
			assert.deepEqual(patch.quota, { modeKey, remaining: 0 });
		}
	});

	it('rate_limited on unmapped modes (heavy/grok_4_3/console) has no quota key', () => {
		for (const modeId of [3, 4, 5]) {
			const patch = buildAccountFeedback('tok', result('rate_limited', 429), { modeId });
			assert.equal(patch.quota, undefined);
		}
	});

	it('other categories → fail+1 with error or category as reason', () => {
		const withError = buildAccountFeedback('tok', {
			...result('forbidden', 403),
			error: 'cf blocked',
		});
		assert.equal(withError.usageFailDelta, 1);
		assert.equal(withError.lastFailReason, 'cf blocked');

		const noError = buildAccountFeedback('tok', result('upstream_5xx', 502));
		assert.equal(noError.lastFailReason, 'upstream_5xx');
	});
});

describe('grok-reverse feedback: proxy mapping', () => {
	it('category → proxy feedback follows _CATEGORY_TO_PROXY', () => {
		assert.equal(buildProxyFeedback(result('success', 200)).kind, 'success');
		assert.equal(buildProxyFeedback(result('rate_limited', 429)).kind, 'rate_limited');
		assert.equal(buildProxyFeedback(result('auth_failure', 401)).kind, 'unauthorized');
		assert.equal(buildProxyFeedback(result('forbidden', 403)).kind, 'challenge');
		assert.equal(buildProxyFeedback(result('upstream_5xx', 500)).kind, 'upstream_5xx');
		assert.equal(buildProxyFeedback(result('transport_err')).kind, 'transport_error');
		// 未映射类别（not_found/unknown）回落 transport_error（源 get 默认）。
		assert.equal(buildProxyFeedback(result('not_found', 404)).kind, 'transport_error');
		assert.equal(buildProxyFeedback(result('unknown')).kind, 'transport_error');
	});

	it('upstream_feedback maps status codes with the 403→CHALLENGE rule', () => {
		assert.equal(upstreamFeedback(401).kind, 'unauthorized');
		assert.equal(upstreamFeedback(403).kind, 'challenge');
		assert.equal(upstreamFeedback(429).kind, 'rate_limited');
		assert.equal(upstreamFeedback(500).kind, 'upstream_5xx');
		assert.equal(upstreamFeedback(503).kind, 'upstream_5xx');
		assert.equal(upstreamFeedback(400).kind, 'transport_error');
		assert.equal(upstreamFeedback(null).statusCode, null);
	});

	it('categoryToFeedbackKind covers every actionable category', () => {
		assert.equal(categoryToFeedbackKind('success'), 'success');
		assert.equal(categoryToFeedbackKind('rate_limited'), 'rate_limited');
		assert.equal(categoryToFeedbackKind('auth_failure'), 'unauthorized');
		assert.equal(categoryToFeedbackKind('forbidden'), 'forbidden');
		assert.equal(categoryToFeedbackKind('upstream_5xx'), 'server_error');
		assert.equal(categoryToFeedbackKind('transport_err'), 'server_error');
		assert.equal(categoryToFeedbackKind('not_found'), null);
		assert.equal(categoryToFeedbackKind('unknown'), null);
	});
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	GrokAccountDirectory,
	AccountRuntimeTable,
	quotaSelect,
	randomSelect,
	poolCoolingSec,
	StatusId,
} from './account-directory';

function dir(opts: ConstructorParameters<typeof GrokAccountDirectory>[0] = {}) {
	return new GrokAccountDirectory({ nowS: () => 1_000, ...opts });
}

describe('grok-reverse account directory: quota strategy', () => {
	/** quota 策略账号灌入后手动登记桶（对齐源 sync 后 mode_available 状态）。 */
	function seedQuota(d: GrokAccountDirectory, token: string, poolId: number, quota: number): number {
		const idx = d.addAccount({ token, poolId, quota: { 0: quota } });
		d.table.bucketAdd(poolId, 0, idx);
		return idx;
	}

	it('scores candidates by health/quota/inflight/fails and recent-use penalty', () => {
		const d = dir({ strategy: 'quota' });
		// a: 健康 1.0、配额 10、无负载 → 100 + 250 = 350。
		// b: 健康 0.5、配额 20、负载 5 → 50 + 500 - 100 = 450；reserve 时
		//    last_use 刷新为 now，但 15 权重扣分至多 15，不影响胜负。
		seedQuota(d, 'a', 0, 10);
		seedQuota(d, 'b', 0, 20);
		d.table.inflightByIdx[1] = 5;
		const lease = d.reserve([0], 0)!;
		assert.equal(lease.token, 'b');
		// reserve 同时 inflight+1 并刷新 last_use。
		assert.equal(d.diagnose(1).inflight, 6);
		assert.equal(d.table.lastUseAtByIdx[1], 1_000);
	});

	it('recent-use penalty rotates away from the just-used account', () => {
		const d = dir({ strategy: 'quota' });
		seedQuota(d, 'a', 0, 10);
		seedQuota(d, 'b', 0, 10);
		const first = d.reserve([0], 0, { nowSOverride: 1_000 })!;
		d.release(first);
		// a 刚用过（60s 内），b 未用 → 第二次应选 b。
		const second = d.reserve([0], 0, { nowSOverride: 1_001 })!;
		assert.notEqual(second.token, first.token);
	});

	it('respects the inflight hard cap of 12', () => {
		const d = dir({ strategy: 'quota' });
		seedQuota(d, 'a', 0, 100);
		d.table.inflightByIdx[0] = 12;
		assert.equal(d.reserve([0], 0), null);
		d.table.inflightByIdx[0] = 11;
		assert.ok(d.reserve([0], 0));
	});

	it('excludes zero-quota accounts and null when nothing available', () => {
		const d = dir({ strategy: 'quota' });
		seedQuota(d, 'a', 0, 0);
		assert.equal(d.reserve([0], 0), null);
	});

	it('reset windows in place when expired (no upstream call)', () => {
		const d = dir({ strategy: 'quota' });
		const idx = d.addAccount({
			token: 'a',
			poolId: 0,
			quota: { 0: 0 },
			total: { 0: 20 },
			windowSeconds: { 0: 7200 },
		});
		d.table.bucketAdd(0, 0, idx);
		d.table.reset[0][idx] = 500; // 已过期（now=1000）
		const lease = d.reserve([0], 0, { nowSOverride: 1_000 })!;
		assert.equal(d.table.quota[0][idx], 20);
		assert.equal(d.table.reset[0][idx], 1_000 + 7200);
		assert.equal(lease.token, 'a');
	});

	it('tries pools in candidate order until one has an account', () => {
		const d = dir({ strategy: 'quota' });
		seedQuota(d, 'heavy1', 2, 5);
		const lease = d.reserve([0, 1, 2], 0)!;
		assert.equal(lease.token, 'heavy1');
		assert.equal(lease.poolId, 2);
	});

	it('excludeTokens skips already-tried accounts', () => {
		const d = dir({ strategy: 'quota' });
		seedQuota(d, 'a', 0, 10);
		seedQuota(d, 'b', 0, 10);
		const lease = d.reserve([0], 0, { excludeTokens: ['a'] })!;
		assert.equal(lease.token, 'b');
	});

	it('429 feedback zeroes the mode quota and cuts health', () => {
		const d = dir({ strategy: 'quota' });
		seedQuota(d, 'a', 0, 10);
		d.feedback('a', 'rate_limited', 0);
		assert.equal(d.table.quota[0][0], 0);
		assert.ok(d.table.healthByIdx[0] < 1.0);
		assert.equal(d.table.failCountByIdx[0], 1);
		// 配额清零后不可再选。
		assert.equal(d.reserve([0], 0), null);
	});

	it('unauthorized feedback expires the account out of the pool', () => {
		const d = dir({ strategy: 'quota' });
		seedQuota(d, 'a', 0, 10);
		d.feedback('a', 'unauthorized', 0);
		assert.equal(d.diagnose(0).status, StatusId.EXPIRED);
		assert.equal(d.reserve([0], 0), null);
		assert.equal(d.table.healthByIdx[0], 0.55);
	});

	it('authoritative quota update re-adds the account to availability', () => {
		const d = dir({ strategy: 'quota' });
		d.addAccount({ token: 'a', poolId: 0, quota: { 0: 0 }, windowSeconds: { 0: 7200 } });
		d.feedback('a', 'rate_limited', 0);
		d.feedback('a', 'server_error', 0, { remaining: 15, resetAtMs: 2_000_000 });
		assert.equal(d.table.quota[0][0], 15);
		assert.equal(d.table.reset[0][0], 2000);
		const lease = d.reserve([0], 0, { nowSOverride: 1_000 })!;
		assert.equal(lease.token, 'a');
	});

	it('markInvalidCredentials drops the account from all buckets', () => {
		const d = dir({ strategy: 'quota' });
		seedQuota(d, 'a', 0, 10);
		d.markInvalidCredentials('a');
		assert.equal(d.diagnose(0).status, StatusId.EXPIRED);
		assert.equal(d.reserve([0], 0), null);
	});

	it('health floor and ceiling are enforced', () => {
		const d = dir({ strategy: 'quota' });
		seedQuota(d, 'a', 0, 10);
		for (let i = 0; i < 50; i++) d.feedback('a', 'forbidden', 0);
		assert.equal(d.table.healthByIdx[0], 0.05);
		for (let i = 0; i < 50; i++) d.feedback('a', 'success', 0);
		assert.equal(d.table.healthByIdx[0], 1.0);
	});
});

describe('grok-reverse account directory: random strategy', () => {
	it('excludes cooling, high-inflight and fail>=5 accounts', () => {
		const d = dir({ strategy: 'random', rnd: () => 0 });
		d.addAccount({ token: 'cooling', poolId: 0 });
		d.table.coolingUntilSByIdx[0] = 5_000; // now=1000，仍在冷却
		d.addAccount({ token: 'busy', poolId: 0 });
		d.table.inflightByIdx[1] = 8; // max_inflight 缺省 8
		d.addAccount({ token: 'flaky', poolId: 0 });
		d.table.failCountByIdx[2] = 5;
		d.addAccount({ token: 'fresh', poolId: 0 });
		for (const idx of [0, 1, 2, 3]) d.table.bucketAdd(0, 0, idx);
		// 只有 fresh 可选。
		const lease = d.reserve([0], 0)!;
		assert.equal(lease.token, 'fresh');
	});

	it('429 sets cooling (basic=24h, console=4h) instead of touching quota', () => {
		const d = dir({ strategy: 'random' });
		d.addAccount({ token: 'a', poolId: 0 });
		d.addAccount({ token: 'c', poolId: 0 });
		d.table.bucketAdd(0, 0, 0);
		d.table.bucketAdd(0, 0, 1);
		d.feedback('a', 'rate_limited', 0, { nowSValue: 1_000 });
		assert.equal(d.table.coolingUntilSByIdx[0], 1_000 + 86_400);
		d.feedback('c', 'rate_limited', 5, { nowSValue: 1_000 });
		assert.equal(d.table.coolingUntilSByIdx[1], 1_000 + 14_400);
		// 配额列不受 random 策略影响。
		assert.equal(d.table.quota[0][0], 0);
	});

	it('cooling table values match source pools', () => {
		assert.equal(poolCoolingSec(0, 0), 86_400);
		assert.equal(poolCoolingSec(1, 0), 7_200);
		assert.equal(poolCoolingSec(2, 0), 7_200);
		assert.equal(poolCoolingSec(0, 5), 14_400);
	});

	it('success feedback only bumps health (quota untouched)', () => {
		const d = dir({ strategy: 'random' });
		d.addAccount({ token: 'a', poolId: 0 });
		d.feedback('a', 'success', 0);
		assert.equal(d.table.healthByIdx[0], 1.0); // 封顶 1.0
		d.table.healthByIdx[0] = 0.5;
		d.feedback('a', 'success', 0);
		assert.ok(Math.abs(d.table.healthByIdx[0] - 0.62) < 1e-9);
	});
});

describe('grok-reverse account directory: selection helpers', () => {
	it('quotaSelect null for empty buckets', () => {
		const table = new AccountRuntimeTable();
		table.addAccount({ token: 'a', poolId: 0 });
		assert.equal(quotaSelect(table, 0, 0, { nowS: 100 }), null);
	});

	it('randomSelect is deterministic with injected rnd and prefers tags', () => {
		const table = new AccountRuntimeTable();
		table.addAccount({ token: 'a', poolId: 0, tags: ['vip'] });
		table.addAccount({ token: 'b', poolId: 0 });
		// 与目录一致：灌入后登记 (pool,mode) 桶，池并集才可见。
		table.bucketAdd(0, 0, 0);
		table.bucketAdd(0, 0, 1);
		const idx = randomSelect(table, 0, {
			nowS: 100,
			preferTagIdxs: new Set([1]),
			rnd: () => 0.9,
		});
		// rnd 指向最后元素，但 prefer 集合非空时只在 prefer 集合内选。
		assert.equal(idx, 1);
	});

	it('release decrements inflight but never below zero', () => {
		const d = dir({ strategy: 'random', rnd: () => 0 });
		d.addAccount({ token: 'a', poolId: 0 });
		d.table.bucketAdd(0, 0, 0);
		const lease = d.reserve([0], 0)!;
		d.release(lease);
		assert.equal(d.diagnose(0).inflight, 0);
		d.release(lease);
		assert.equal(d.diagnose(0).inflight, 0);
	});
});

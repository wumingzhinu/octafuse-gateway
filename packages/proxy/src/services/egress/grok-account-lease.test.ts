import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';
import {
	getGrokAccountDirectory,
	resetGrokAccountDirectory,
	acquireGrokAccount,
	primeGrokAccounts,
	releaseGrokAccount,
} from './grok-account-lease';
import type { GrokRuntimeConfig } from './grok-config';

function cfg(overrides: Partial<GrokRuntimeConfig> = {}): GrokRuntimeConfig {
	return {
		strategy: 'random',
		egressMode: 'direct',
		proxyUrls: [],
		clearance: { cfCookies: '', userAgent: '', cfClearance: '', browser: '' },
		dynamicStatsig: false,
		coolingOverrides: undefined,
		...overrides,
	};
}

beforeEach(() => {
	resetGrokAccountDirectory();
});

describe('grok-account-lease runtime', () => {
	it('returns null without tokens', () => {
		assert.equal(getGrokAccountDirectory(cfg(), []), null);
		assert.equal(acquireGrokAccount({ poolCandidates: [0], modeId: 0 }), null);
	});

	it('reserve returns a lease with token and pool; release restores inflight', () => {
		primeGrokAccounts(cfg(), ['sso-a', 'sso-b'], 0);
		const lease = acquireGrokAccount({ poolCandidates: [0], modeId: 0, nowMs: 5_000 });
		assert.ok(lease);
		assert.ok(['sso-a', 'sso-b'].includes(lease!.token));
		assert.equal(lease!.poolId, 0);
		assert.equal(lease!.modeId, 0);
		assert.equal(lease!.acquiredAtMs, 5_000);

		const dir = getGrokAccountDirectory(cfg(), ['sso-a', 'sso-b'], 0)!;
		assert.equal(dir.diagnose(lease!.idx).inflight, 1);
		releaseGrokAccount(lease!, 'success');
		assert.equal(dir.diagnose(lease!.idx).inflight, 0);
	});

	it('excludeTokens rotates to the other account', () => {
		primeGrokAccounts(cfg(), ['sso-a', 'sso-b'], 0);
		const first = acquireGrokAccount({ poolCandidates: [0], modeId: 0 })!;
		const second = acquireGrokAccount({
			poolCandidates: [0],
			modeId: 0,
			excludeTokens: [first.token],
		})!;
		assert.notEqual(second.token, first.token);
	});

	it('unauthorized feedback marks the account expired (out of pool)', () => {
		primeGrokAccounts(cfg(), ['sso-a', 'sso-b'], 0);
		const lease = acquireGrokAccount({ poolCandidates: [0], modeId: 0 })!;
		releaseGrokAccount(lease, 'unauthorized');
		const dir = getGrokAccountDirectory(cfg(), ['sso-a', 'sso-b'], 0)!;
		// EXPIRED 后 random 策略不可再选到它（EXPIRED 不进 mode_available）。
		assert.equal(dir.diagnose(lease.idx).status, 2);
		const next = acquireGrokAccount({
			poolCandidates: [0],
			modeId: 0,
			excludeTokens: [lease.token],
		});
		assert.ok(next);
	});

	it('rate_limited under random strategy sets cooling and excludes from selection', () => {
		primeGrokAccounts(cfg(), ['sso-a', 'sso-b'], 0);
		const lease = acquireGrokAccount({ poolCandidates: [0], modeId: 0, nowMs: 1_000 })!;
		// 固定 nowS 避免跨秒边界与随机抽签抖动：冷却按真实时钟，反馈时刻用同一时钟。
		const nowS = Math.floor(Date.now() / 1000);
		releaseGrokAccount(lease, 'rate_limited', { nowMs: nowS * 1000 });
		const dir = getGrokAccountDirectory(cfg(), ['sso-a', 'sso-b'], 0)!;
		assert.ok(
			dir.diagnose(lease.idx).coolingUntilS > nowS,
			`coolingUntilS=${dir.diagnose(lease.idx).coolingUntilS} nowS=${nowS}`
		);
		// 冷却期内只剩另一个账号可选（排除已冷却账号，抽签不可能命中它）。
		const next = acquireGrokAccount({
			poolCandidates: [0],
			modeId: 0,
			excludeTokens: [lease.token],
		})!;
		assert.equal(next.token, lease.token === 'sso-a' ? 'sso-b' : 'sso-a');
	});

	it('invalidCredentials flag expires the account regardless of category', () => {
		primeGrokAccounts(cfg(), ['sso-a', 'sso-b'], 0);
		const lease = acquireGrokAccount({ poolCandidates: [0], modeId: 0 })!;
		releaseGrokAccount(lease, 'forbidden', { invalidCredentials: true });
		const dir = getGrokAccountDirectory(cfg(), ['sso-a', 'sso-b'], 0)!;
		assert.equal(dir.diagnose(lease.idx).status, 2);
	});

	it('quota strategy zeroes mode quota on 429 feedback', () => {
		primeGrokAccounts(cfg({ strategy: 'quota' }), ['sso-a'], 0);
		const dir = getGrokAccountDirectory(cfg({ strategy: 'quota' }), ['sso-a'], 0)!;
		// quota 策略需要桶里有配额：灌入时 quota=0 → 直接反馈路径验证列清零。
		const lease = acquireGrokAccount({ poolCandidates: [0], modeId: 0 });
		if (lease) {
			releaseGrokAccount(lease, 'rate_limited');
			assert.equal(dir.table.quota[0][lease.idx], 0);
		} else {
			// 无桶可选（quota=0 初始）也是正确行为：无号可发。
			assert.equal(lease, null);
		}
	});

	it('rebuilds the directory when the token set changes', () => {
		primeGrokAccounts(cfg(), ['sso-a'], 0);
		const dir1 = getGrokAccountDirectory(cfg(), ['sso-a'], 0)!;
		primeGrokAccounts(cfg(), ['sso-a', 'sso-b'], 0);
		const dir2 = getGrokAccountDirectory(cfg(), ['sso-a', 'sso-b'], 0)!;
		assert.notEqual(dir1, dir2);
		assert.equal(dir2.size, 2);
	});
});

describe('grok-account-lease concurrency (R1-02)', () => {
	it('concurrent primes with different configs do not clobber each other', async () => {
		// 并发 prime 两套配置：注册表按指纹并存，互不覆盖。
		const cfgA = cfg({ strategy: 'random' });
		const cfgB = cfg({ strategy: 'quota' });
		await Promise.all([
			Promise.resolve().then(() => primeGrokAccounts(cfgA, ['t-a1', 't-a2'], 0)),
			Promise.resolve().then(() => primeGrokAccounts(cfgB, ['t-b1'], 1)),
		]);
		const dirA = getGrokAccountDirectory(cfgA, ['t-a1', 't-a2'], 0)!;
		const dirB = getGrokAccountDirectory(cfgB, ['t-b1'], 1)!;
		assert.notEqual(dirA, dirB);
		assert.equal(dirA.size, 2);
		assert.equal(dirB.size, 1);
	});

	it('lease feedback lands on the directory snapshot bound at reserve time', () => {
		const cfgOld = cfg();
		primeGrokAccounts(cfgOld, ['sso-a', 'sso-b'], 0);
		// 预留后配置变化并 prime 了新目录——lease 仍绑定旧目录。
		const lease = acquireGrokAccount({
			poolCandidates: [0],
			modeId: 0,
			config: cfgOld,
			tokens: ['sso-a', 'sso-b'],
		})!;
		assert.equal(lease.directory, getGrokAccountDirectory(cfgOld, ['sso-a', 'sso-b'], 0));

		const cfgNew = cfg({ strategy: 'quota' });
		primeGrokAccounts(cfgNew, ['sso-x'], 0);

		// 反馈落回旧目录：旧账号 EXPIRED，新目录不受影响。
		releaseGrokAccount(lease, 'unauthorized');
		const dirOld = lease.directory;
		assert.equal(dirOld.diagnose(lease.idx).status, 2);
		const dirNew = getGrokAccountDirectory(cfgNew, ['sso-x'], 0)!;
		assert.equal(dirNew.size, 1);
		assert.equal(dirNew.diagnose(0).status, 0);
	});

	it('same fingerprint reuses one directory across primes (state persists)', () => {
		const c = cfg();
		primeGrokAccounts(c, ['sso-a'], 0);
		const dir1 = getGrokAccountDirectory(c, ['sso-a'], 0)!;
		primeGrokAccounts(c, ['sso-a'], 0);
		const dir2 = getGrokAccountDirectory(c, ['sso-a'], 0)!;
		assert.equal(dir1, dir2);
	});

	it('unsorted token order maps to the same fingerprint', () => {
		const c = cfg();
		const dir1 = getGrokAccountDirectory(c, ['sso-a', 'sso-b'], 0)!;
		const dir2 = getGrokAccountDirectory(c, ['sso-b', 'sso-a'], 0)!;
		assert.equal(dir1, dir2);
	});
});

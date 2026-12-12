import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GrokProxyDirectory, bundleKey } from './proxy-directory';
import type { EgressNode, ProxyFeedback } from './types';

function nodes(count: number): EgressNode[] {
	return Array.from({ length: count }, (_, i) => ({
		nodeId: `n${i}`,
		proxyUrl: `http://p${i}:8080`,
		healthy: true,
		inflight: 0,
	}));
}

describe('grok-reverse proxy directory: egress modes', () => {
	it('direct mode never returns a proxy url', () => {
		const d = new GrokProxyDirectory({ egressMode: 'direct', nodes: nodes(2) });
		assert.equal(d.pickProxyUrl(), null);
		const lease = d.acquire();
		assert.equal(lease.proxyUrl, null);
	});

	it('single_proxy always returns nodes[0]', () => {
		const d = new GrokProxyDirectory({ egressMode: 'single_proxy', nodes: nodes(3) });
		assert.equal(d.pickProxyUrl(), 'http://p0:8080');
		// 失败反馈不轮转（仅 proxy_pool 轮转）。
		d.feedback(d.acquire(), { kind: 'challenge' });
		assert.equal(d.cursorValue, 0);
		assert.equal(d.pickProxyUrl(), 'http://p0:8080');
	});

	it('proxy_pool uses sticky cursor and rotates on failure kinds', () => {
		const d = new GrokProxyDirectory({ egressMode: 'proxy_pool', nodes: nodes(3) });
		assert.equal(d.pickProxyUrl(), 'http://p0:8080');

		const rotateKinds = ['challenge', 'unauthorized', 'forbidden', 'transport_error'] as const;
		for (const kind of rotateKinds) {
			d.feedback(d.acquire(), { kind });
		}
		assert.equal(d.cursorValue, 4);
		// 游标取模回绕。
		assert.equal(d.pickProxyUrl(), 'http://p1:8080');

		// success / rate_limited / upstream_5xx 不轮转。
		const before = d.cursorValue;
		d.feedback(d.acquire(), { kind: 'success' });
		d.feedback(d.acquire(), { kind: 'rate_limited' });
		d.feedback(d.acquire(), { kind: 'upstream_5xx' });
		assert.equal(d.cursorValue, before);
	});

	it('pool feedback only rotates when the lease has a proxy url', () => {
		const d = new GrokProxyDirectory({ egressMode: 'proxy_pool', nodes: [] });
		const lease = d.acquire();
		assert.equal(lease.proxyUrl, null);
		d.feedback(lease, { kind: 'challenge' });
		assert.equal(d.cursorValue, 0);
	});
});

describe('grok-reverse proxy directory: clearance bundles', () => {
	const leaseOf = (d: GrokProxyDirectory) => d.acquire();

	it('bundle key combines proxy url (or direct) and host', () => {
		assert.equal(bundleKey('http://p:1', 'grok.com'), 'http://p:1|grok.com');
		assert.equal(bundleKey(null, 'grok.com'), 'direct|grok.com');
	});

	it('CHALLENGE/UNAUTHORIZED invalidate the bundle; other kinds do not', () => {
		const d = new GrokProxyDirectory({ egressMode: 'single_proxy', nodes: nodes(1) });
		const lease = leaseOf(d);
		d.putBundle({
			bundleId: 'b1',
			cfCookies: 'cf_clearance=x',
			userAgent: 'ua',
			state: 0,
			affinityKey: 'http://p0:8080',
			clearanceHost: 'grok.com',
		});
		assert.equal(d.getBundle(lease)?.bundleId, 'b1');

		d.feedback(lease, { kind: 'challenge' });
		assert.equal(d.getBundle(lease)?.state, 2);

		d.putBundle({
			bundleId: 'b2',
			cfCookies: 'cf_clearance=y',
			userAgent: 'ua',
			state: 0,
			affinityKey: 'http://p0:8080',
			clearanceHost: 'grok.com',
		});
		d.feedback(lease, { kind: 'forbidden' });
		assert.equal(d.getBundle(lease)?.state, 0);
	});

	it('attachBundle injects cf_cookies/user_agent but skips invalid bundles', () => {
		const d = new GrokProxyDirectory({ egressMode: 'direct' });
		const lease = leaseOf(d);
		const attached = d.attachBundle(lease, {
			bundleId: 'b',
			cfCookies: 'cf_clearance=z',
			userAgent: 'my-ua',
			state: 0,
			affinityKey: 'direct',
			clearanceHost: 'grok.com',
		});
		assert.equal(attached.cfCookies, 'cf_clearance=z');
		assert.equal(attached.userAgent, 'my-ua');

		const invalid = d.attachBundle(lease, {
			bundleId: 'b2',
			cfCookies: 'cf_clearance=z',
			userAgent: 'my-ua',
			state: 2,
			affinityKey: 'direct',
			clearanceHost: 'grok.com',
		});
		assert.equal(invalid.cfCookies, '');
	});

	it('concurrent ensureBundle calls refresh only once (single-flight)', async () => {
		let calls = 0;
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const d = new GrokProxyDirectory({
			egressMode: 'single_proxy',
			nodes: nodes(1),
			clearanceMode: 'flaresolverr',
			clearanceResolver: async () => {
				calls += 1;
				await gate;
				return {
					bundleId: 'fresh',
					cfCookies: 'cf_clearance=new',
					userAgent: 'ua',
					state: 0,
					affinityKey: 'http://p0:8080',
					clearanceHost: 'grok.com',
				};
			},
		});
		const lease = leaseOf(d);
		const p1 = d.ensureBundle(lease);
		const p2 = d.ensureBundle(lease);
		release!();
		const [b1, b2] = await Promise.all([p1, p2]);
		assert.equal(calls, 1);
		assert.equal(b1?.bundleId, 'fresh');
		assert.equal(b2?.bundleId, 'fresh');
		// 成功后复用缓存，不再触发刷新。
		const b3 = await d.ensureBundle(lease);
		assert.equal(calls, 1);
		assert.equal(b3?.bundleId, 'fresh');
	});

	it('invalidate then ensureBundle refreshes again', async () => {
		let calls = 0;
		const d = new GrokProxyDirectory({
			egressMode: 'single_proxy',
			nodes: nodes(1),
			clearanceResolver: async () => {
				calls += 1;
				return {
					bundleId: `b${calls}`,
					cfCookies: 'cf_clearance=x',
					userAgent: 'ua',
					state: 0,
					affinityKey: 'http://p0:8080',
					clearanceHost: 'grok.com',
				};
			},
		});
		const lease = leaseOf(d);
		await d.ensureBundle(lease);
		d.feedback(lease, { kind: 'challenge' });
		const refreshed = await d.ensureBundle(lease);
		assert.equal(calls, 2);
		assert.equal(refreshed?.bundleId, 'b2');
	});

	it('no resolver → returns existing bundle or null', async () => {
		const d = new GrokProxyDirectory({ egressMode: 'direct' });
		const lease = leaseOf(d);
		assert.equal(await d.ensureBundle(lease), null);
	});

	it('lease acquiredAt reflects injected clock', () => {
		let t = 100;
		const d = new GrokProxyDirectory({ egressMode: 'direct', nowMs: () => (t += 50) });
		const lease = d.acquire();
		assert.equal(lease.acquiredAt, 150);
		const feedback: ProxyFeedback = { kind: 'success' };
		d.feedback(lease, feedback);
		assert.equal(lease.leaseId, 'pl1');
	});
});

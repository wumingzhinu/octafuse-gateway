import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';
import {
	getGrokProxyDirectory,
	resetGrokProxyDirectory,
	acquireGrokEgress,
	getProxyDispatcher,
	closeGrokDispatchers,
} from './grok-egress';
import { readGrokRuntimeConfig } from './grok-config';

function cfg(overrides: Partial<ReturnType<typeof readGrokRuntimeConfig>> = {}) {
	return { ...readGrokRuntimeConfig({} as NodeJS.ProcessEnv), ...overrides };
}

beforeEach(() => {
	resetGrokProxyDirectory();
});

describe('grok-egress proxy selection', () => {
	it('direct mode yields null proxy url', () => {
		const lease = acquireGrokEgress(cfg());
		assert.ok(lease);
		assert.equal(lease!.proxyUrl, null);
	});

	it('single_proxy always returns the first node', () => {
		const d = getGrokProxyDirectory(
			cfg({ egressMode: 'single_proxy', proxyUrls: ['http://a:1', 'http://b:2'] })
		)!;
		const lease = d.acquire();
		assert.equal(lease.proxyUrl, 'http://a:1');
		// challenge 反馈不轮转（仅 proxy_pool）。
		d.feedback(lease, { kind: 'challenge' });
		assert.equal(d.cursorValue, 0);
	});

	it('proxy_pool rotates the sticky cursor on CHALLENGE feedback', () => {
		const d = getGrokProxyDirectory(
			cfg({ egressMode: 'proxy_pool', proxyUrls: ['http://a:1', 'http://b:2', 'http://c:3'] })
		)!;
		assert.equal(d.acquire().proxyUrl, 'http://a:1');
		d.feedback(d.acquire(), { kind: 'challenge' });
		assert.equal(d.acquire().proxyUrl, 'http://b:2');
		d.feedback(d.acquire(), { kind: 'transport_error' });
		assert.equal(d.acquire().proxyUrl, 'http://c:3');
		// 游标回绕。
		d.feedback(d.acquire(), { kind: 'challenge' });
		assert.equal(d.acquire().proxyUrl, 'http://a:1');
	});

	it('directory is rebuilt when egress config changes', () => {
		const d1 = getGrokProxyDirectory(cfg({ egressMode: 'proxy_pool', proxyUrls: ['http://a:1'] }))!;
		const d2 = getGrokProxyDirectory(
			cfg({ egressMode: 'proxy_pool', proxyUrls: ['http://x:9'] })
		)!;
		assert.notEqual(d1, d2);
		assert.equal(d2.acquire().proxyUrl, 'http://x:9');
	});

	it('acquireGrokEgress wraps feedback as single-shot', () => {
		const lease = acquireGrokEgress(
			cfg({ egressMode: 'proxy_pool', proxyUrls: ['http://a:1', 'http://b:2'] })
		)!;
		lease.feedback({ kind: 'challenge' });
		// 二次反馈静默（幂等），游标只前进一次。
		lease.feedback({ kind: 'challenge' });
		const dir = getGrokProxyDirectory(
			cfg({ egressMode: 'proxy_pool', proxyUrls: ['http://a:1', 'http://b:2'] })
		)!;
		assert.equal(dir.cursorValue, 1);
	});
});

describe('grok-egress dispatcher wiring (R1-01)', () => {
	it('direct mode yields no dispatcher', () => {
		const lease = acquireGrokEgress(cfg())!;
		assert.equal(lease.proxyUrl, null);
		assert.equal(lease.dispatcher, undefined);
	});

	it('proxied leases carry a ProxyAgent dispatcher per URL (cached)', () => {
		const lease = acquireGrokEgress(
			cfg({ egressMode: 'single_proxy', proxyUrls: ['http://a:1'] })
		)!;
		assert.equal(lease.proxyUrl, 'http://a:1');
		assert.ok(lease.dispatcher, 'dispatcher present for proxied egress');
		// 同 URL 复用同一 dispatcher（连接池共享）。
		const again = getProxyDispatcher('http://a:1');
		assert.equal(lease.dispatcher, again);
	});

	it('clearance fields resolve from env config into the lease', () => {
		const lease = acquireGrokEgress(
			cfg({
				clearance: {
					cfCookies: 'cf_clearance=OLD; other=1',
					userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0.0.0',
					cfClearance: 'FRESH',
					browser: '',
				},
			})
		)!;
		assert.equal(lease.cfClearance, 'FRESH');
		assert.equal(lease.cfCookies, 'cf_clearance=OLD; other=1');
		assert.ok(lease.userAgent.includes('Chrome/131'));
	});

	it('resetGrokProxyDirectory clears dispatcher cache', async () => {
		acquireGrokEgress(cfg({ egressMode: 'single_proxy', proxyUrls: ['http://a:1'] }));
		resetGrokProxyDirectory();
		// 清空后同 URL 重建新 dispatcher 实例。
		const fresh = getProxyDispatcher('http://a:1');
		assert.ok(fresh);
		await closeGrokDispatchers();
	});
});

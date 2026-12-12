import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';
import {
	readGrokRuntimeConfig,
	readGrokRouteParams,
} from './grok-config';

describe('grok-config runtime env', () => {
	it('defaults to random strategy and direct egress', () => {
		const cfg = readGrokRuntimeConfig({} as NodeJS.ProcessEnv);
		assert.equal(cfg.strategy, 'random');
		assert.equal(cfg.egressMode, 'direct');
		assert.deepEqual(cfg.proxyUrls, []);
		assert.equal(cfg.dynamicStatsig, false);
	});

	it('parses strategy/egress/proxy lists and clearance', () => {
		const cfg = readGrokRuntimeConfig({
			GROK_ACCOUNT_STRATEGY: 'QUOTA',
			GROK_EGRESS_MODE: 'proxy_pool',
			GROK_EGRESS_PROXIES: 'http://a:1, http://b:2 ,',
			GROK_CLEARANCE_COOKIES: 'cf_cookies=x',
			GROK_CLEARANCE_UA: 'Mozilla/5.0 Test/1.0',
			GROK_CLEARANCE: 'CLEARVAL',
			GROK_DYNAMIC_STATSIG: '1',
			GROK_COOLING_BASIC_SEC: '3600',
		} as NodeJS.ProcessEnv);
		assert.equal(cfg.strategy, 'quota');
		assert.equal(cfg.egressMode, 'proxy_pool');
		assert.deepEqual(cfg.proxyUrls, ['http://a:1', 'http://b:2']);
		assert.equal(cfg.clearance.cfCookies, 'cf_cookies=x');
		assert.equal(cfg.clearance.userAgent, 'Mozilla/5.0 Test/1.0');
		assert.equal(cfg.clearance.cfClearance, 'CLEARVAL');
		assert.equal(cfg.dynamicStatsig, true);
		assert.deepEqual(cfg.coolingOverrides, { basic: 3600 });
	});

	it('unknown egress mode falls back to direct', () => {
		const cfg = readGrokRuntimeConfig({ GROK_EGRESS_MODE: 'chaos' } as NodeJS.ProcessEnv);
		assert.equal(cfg.egressMode, 'direct');
	});
});

describe('grok-config route params', () => {
	it('reads custom_params.grok overrides', () => {
		const p = readGrokRouteParams({
			grok: { modeId: 2, strategy: 'quota', pool: 1, ssoTokens: ['t1', '', 42], enabled: false },
		});
		assert.equal(p.modeId, 2);
		assert.equal(p.strategy, 'quota');
		assert.equal(p.pool, 1);
		assert.deepEqual(p.ssoTokens, ['t1']);
		assert.equal(p.enabled, false);
	});

	it('missing or malformed grok params yield empty object', () => {
		assert.deepEqual(readGrokRouteParams(null), {});
		assert.deepEqual(readGrokRouteParams({}), {});
		assert.deepEqual(readGrokRouteParams({ grok: 'nope' }), {});
		assert.deepEqual(readGrokRouteParams({ grok: [1] }), {});
	});
});

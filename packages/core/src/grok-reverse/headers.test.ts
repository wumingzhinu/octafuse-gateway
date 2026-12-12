import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	FIXED_STATSIG_ID,
	statsigId,
	sanitizeHeaderValue,
	clientHints,
	buildSsoCookie,
	buildHttpHeaders,
	buildWsHeaders,
	buildConsoleHeaders,
} from './headers';
import {
	browserFromUserAgent,
	extractCookieValue,
	resolveProxyProfile,
} from './profile';
import type { ProxyLease } from './types';

/** base64 → utf8（与 Python base64.b64decode(...).decode() 等价）。 */
function b64decode(value: string): string {
	return Buffer.from(value, 'base64').toString('utf8');
}

/** 固定序列的伪随机源（0..1）。 */
function seqRnd(values: number[]): () => number {
	let i = 0;
	return () => values[i++ % values.length];
}

describe('grok-reverse x-statsig-id', () => {
	it('fixed mode matches the grok2api headers.py snapshot byte-for-byte', () => {
		// 注意：源工程固定值解码后是 "e:TypeError: …"（首字符 z 缺失，历史快照
		// 笔误）；验收要求与 headers.py 行为等价，故按源常量原样保留并解码断言。
		assert.equal(
			b64decode(FIXED_STATSIG_ID),
			"e:TypeError: Cannot read properties of undefined (reading 'childNodes')"
		);
		assert.equal(statsigId(false), FIXED_STATSIG_ID);
	});

	it('dynamic mode form 1: null children with 5-char [a-z0-9] token', () => {
		// 第一次 rnd() 决定分支（<0.5 → null 形态），第二次生成 rand5。
		const id = statsigId(true, seqRnd([0.1, 0.0, 0.3, 0.9, 0.5, 0.7, 0.2, 0.4]));
		const decoded = b64decode(id);
		assert.match(
			decoded,
			/^x1:TypeError: Cannot read properties of null \(reading 'children\['[a-z0-9]{5}'\]'\)$/
		);
	});

	it('dynamic mode form 2: undefined with 10-char [a-z] token', () => {
		const id = statsigId(true, seqRnd([0.9, 0.0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.0]));
		const decoded = b64decode(id);
		assert.match(
			decoded,
			/^x1:TypeError: Cannot read properties of undefined \(reading '[a-z]{10}'\)$/
		);
	});

	it('dynamic output is valid base64 differing from the fixed value', () => {
		const id = statsigId(true, seqRnd([0.2, 0.5, 0.5, 0.5, 0.5, 0.5]));
		assert.notEqual(id, FIXED_STATSIG_ID);
		assert.doesNotThrow(() => b64decode(id));
	});
});

describe('grok-reverse header sanitization', () => {
	it('normalizes unicode dashes/quotes/spaces and strips non-latin1', () => {
		// U+2010（HYPHEN）映射 '-'；U+2014（EM DASH）映射 '-'；
		// U+2015（HORIZONTAL BAR）源 _CHAR_MAP 未收录 → 原样保留后被 Latin-1 过滤丢弃。
		assert.equal(sanitizeHeaderValue('\u2010\u2014z\u2015\u2018x\u2019\u00a0'), "--z'x'");
		assert.equal(sanitizeHeaderValue('\u2014y'), '-y');
		assert.equal(sanitizeHeaderValue('a\u200bb\u200c\u200d\ufeffc'), 'abc');
		assert.equal(sanitizeHeaderValue(' caf\u00e9 '), 'café');
		// 非 Latin-1 字符（中文/emoji）被丢弃。
		assert.equal(sanitizeHeaderValue('ok\u4e2d\u6587\ud83d\ude00'), 'ok');
	});

	it('stripSpaces removes all whitespace', () => {
		assert.equal(sanitizeHeaderValue(' a\tb\nc ', { stripSpaces: true }), 'abc');
	});

	it('null/undefined → empty string', () => {
		assert.equal(sanitizeHeaderValue(null), '');
		assert.equal(sanitizeHeaderValue(undefined), '');
	});
});

describe('grok-reverse client hints', () => {
	const CHROME_UA =
		'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

	it('derives Google Chrome hints with platform and arch from a Chrome UA', () => {
		const hints = clientHints('chrome131', CHROME_UA);
		assert.equal(hints['Sec-Ch-Ua'], '"Google Chrome";v="131", "Chromium";v="131", "Not(A:Brand";v="24"');
		assert.equal(hints['Sec-Ch-Ua-Mobile'], '?0');
		assert.equal(hints['Sec-Ch-Ua-Platform'], '"Windows"');
		assert.equal(hints['Sec-Ch-Ua-Arch'], 'x86');
		assert.equal(hints['Sec-Ch-Ua-Bitness'], '64');
	});

	it('returns empty hints for firefox/safari UAs', () => {
		assert.deepEqual(
			clientHints(
				'firefox121',
				'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0'
			),
			{}
		);
		assert.deepEqual(
			clientHints(
				'safari',
				'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'
			),
			{}
		);
	});

	it('mobile UAs flip Sec-Ch-Ua-Mobile to ?1 and map Android platform', () => {
		const ua =
			'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
		const hints = clientHints('chrome131', ua);
		assert.equal(hints['Sec-Ch-Ua-Mobile'], '?1');
		assert.equal(hints['Sec-Ch-Ua-Platform'], '"Android"');
		// 与源一致：Chrome 桌面/移动 UA 不含 arm/x86 字样时无 Arch/Bitness。
		assert.equal(hints['Sec-Ch-Ua-Arch'], undefined);
		assert.equal(hints['Sec-Ch-Ua-Bitness'], undefined);
	});

	it('emits arch/bitness hints when the UA declares the CPU', () => {
		const ua =
			'Mozilla/5.0 (Linux; Android 14; aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
		const hints = clientHints('chrome131', ua);
		assert.equal(hints['Sec-Ch-Ua-Arch'], 'arm');
		assert.equal(hints['Sec-Ch-Ua-Bitness'], '64');
	});

	it('edge brand is detected from UA', () => {
		const ua =
			'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
		const hints = clientHints('edge131', ua);
		assert.ok(hints['Sec-Ch-Ua'].startsWith('"Microsoft Edge";v="131"'));
	});
});

describe('grok-reverse profile', () => {
	it('extractCookieValue finds and misses', () => {
		assert.equal(extractCookieValue('a=1; cf_clearance=abc; b=2', 'cf_clearance'), 'abc');
		assert.equal(extractCookieValue('cf_clearance=abc', 'cf_clearance'), 'abc');
		assert.equal(extractCookieValue('x=1', 'cf_clearance'), '');
		assert.equal(extractCookieValue('', 'cf_clearance'), '');
	});

	it('browserFromUserAgent maps chrome/edge/firefox/safari families', () => {
		assert.equal(
			browserFromUserAgent(
				'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
			),
			'chrome'
		);
		assert.equal(
			browserFromUserAgent(
				'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
			),
			// 与源一致：android 后缀仅精确匹配 chrome{ver}_android；支持列表
			// 无该精确项时回落族前缀 chrome（源 _supported_browser 行为）。
			'chrome'
		);
		assert.equal(
			browserFromUserAgent('Mozilla/5.0 (Windows NT 10.0) Gecko/20100101 Firefox/121.0'),
			'firefox'
		);
		assert.equal(
			browserFromUserAgent(
				'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
			),
			'safari_ios'
		);
		assert.equal(browserFromUserAgent('curl/8.0'), '');
	});

	it('resolveProxyProfile prefers lease values then falls back to config', () => {
		const lease: ProxyLease = {
			leaseId: 'l1',
			proxyUrl: null,
			cfCookies: 'cf_clearance=lease-clear',
			userAgent: '',
			clearanceHost: 'grok.com',
			acquiredAt: 0,
		};
		const cfg = {
			cfCookies: 'cf_cookies=cfg',
			userAgent: 'cfg-ua',
			cfClearance: 'cfg-clear',
			browser: '',
		};
		// 源语义：cf_cookies 整值只认租约（lease.cf_cookies || cfg.cf_cookies）。
		const p1 = resolveProxyProfile(lease, cfg);
		assert.equal(p1.cfCookies, 'cf_clearance=lease-clear');
		assert.equal(p1.cfClearance, 'lease-clear');

		const p2 = resolveProxyProfile(null, cfg);
		assert.equal(p2.cfCookies, 'cf_cookies=cfg');
		assert.equal(p2.cfClearance, 'cfg-clear');
		assert.equal(p2.userAgent, 'cfg-ua');

		// 空配置 → 缺省 chrome120。
		const p3 = resolveProxyProfile(null, { cfCookies: '', userAgent: '', cfClearance: '', browser: '' });
		assert.equal(p3.browser, 'chrome120');
	});
});

describe('grok-reverse buildSsoCookie', () => {
	const CLEAR_CFG = { cfCookies: '', userAgent: '', cfClearance: 'CLEAR123', browser: '' };

	it('builds sso/sso-rw and appends cf_clearance from config', () => {
		const cookie = buildSsoCookie('tok123', { clearanceConfig: CLEAR_CFG });
		assert.equal(cookie, 'sso=tok123; sso-rw=tok123; cf_clearance=CLEAR123');
	});

	it('strips sso= prefix and sanitizes spaces from token', () => {
		const cookie = buildSsoCookie('sso= tok 123 ', { clearanceConfig: CLEAR_CFG });
		assert.ok(cookie.startsWith('sso=tok123; sso-rw=tok123;'));
	});

	it('overrides an existing cf_clearance inside cf_cookies', () => {
		const cookie = buildSsoCookie('tok', {
			cfCookies: 'cf_clearance=OLD; other=1',
			cfClearance: 'NEW',
		});
		assert.equal(cookie, 'sso=tok; sso-rw=tok; cf_clearance=NEW; other=1');
	});

	it('appends cf_clearance when cf_cookies lacks it', () => {
		const cookie = buildSsoCookie('tok', { cfCookies: 'other=1', cfClearance: 'NEW' });
		assert.equal(cookie, 'sso=tok; sso-rw=tok; other=1; cf_clearance=NEW');
	});

	it('without any clearance the cookie has no cf_clearance key (historical 403 bug)', () => {
		const cookie = buildSsoCookie('tok', { cfCookies: 'other=1' });
		assert.equal(cookie, 'sso=tok; sso-rw=tok; other=1');
		assert.ok(!cookie.includes('cf_clearance'));
	});
});

describe('grok-reverse buildHttpHeaders', () => {
	const UA =
		'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
	const CFG = { cfCookies: '', userAgent: UA, cfClearance: 'C1', browser: '' };

	it('produces the full anti-detection header set with JSON defaults', () => {
		const headers = buildHttpHeaders('tok', { clearanceConfig: CFG, requestId: 'req-1' });
		assert.equal(headers['Content-Type'], 'application/json');
		assert.equal(headers.Accept, '*/*');
		assert.equal(headers['Sec-Fetch-Dest'], 'empty');
		assert.equal(headers['Sec-Fetch-Mode'], 'cors');
		assert.equal(headers['Sec-Fetch-Site'], 'same-origin');
		assert.equal(headers.Priority, 'u=1, i');
		assert.equal(headers['Accept-Language'], 'zh-CN,zh;q=0.9,en;q=0.8');
		assert.ok(headers.Baggage.includes('sentry-environment=production'));
		assert.equal(headers['x-xai-request-id'], 'req-1');
		assert.equal(headers.Origin, 'https://grok.com');
		assert.equal(headers.Referer, 'https://grok.com/');
		assert.ok(headers.Cookie.includes('cf_clearance=C1'));
		// client hints 由 UA 推导。
		assert.ok(headers['Sec-Ch-Ua'].includes('Google Chrome'));
		// x-statsig-id 固定模式。
		assert.equal(headers['x-statsig-id'], FIXED_STATSIG_ID);
	});

	it('binary content types use document fetch dest and html accept', () => {
		const headers = buildHttpHeaders('tok', {
			clearanceConfig: CFG,
			contentType: 'image/jpeg',
		});
		assert.equal(headers['Sec-Fetch-Dest'], 'document');
		assert.ok(headers.Accept.includes('image/avif'));
	});

	it('cross-site origin/referer flips Sec-Fetch-Site', () => {
		const headers = buildHttpHeaders('tok', {
			clearanceConfig: CFG,
			origin: 'https://example.com',
			referer: 'https://other.com/',
		});
		assert.equal(headers['Sec-Fetch-Site'], 'same-site');
	});

	it('dynamic statsig mode produces a base64 x1 TypeError frame', () => {
		const headers = buildHttpHeaders('tok', {
			clearanceConfig: CFG,
			dynamicStatsig: true,
		});
		const decoded = b64decode(headers['x-statsig-id']);
		assert.ok(decoded.startsWith('x1:TypeError: Cannot read properties of '));
	});
});

describe('grok-reverse buildWsHeaders / buildConsoleHeaders', () => {
	const UA =
		'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';
	const CFG = { cfCookies: '', userAgent: UA, cfClearance: 'CW', browser: '' };

	it('ws headers carry cookie, origin and hints', () => {
		const headers = buildWsHeaders('tok', { clearanceConfig: CFG });
		assert.equal(headers.Origin, 'https://grok.com');
		assert.equal(headers['Cache-Control'], 'no-cache');
		assert.ok(headers.Cookie.includes('sso=tok'));
		assert.ok(headers.Cookie.includes('cf_clearance=CW'));
		assert.ok(headers['Sec-Ch-Ua'].includes('Google Chrome'));
	});

	it('ws headers omit cookie without token and accept extra overrides', () => {
		const headers = buildWsHeaders(null, { extra: { 'X-Custom': 'v' } });
		assert.ok(!('Cookie' in headers));
		assert.equal(headers['X-Custom'], 'v');
	});

	it('console headers use Bearer anonymous + x-cluster + console origin', () => {
		const headers = buildConsoleHeaders('tok', { clearanceConfig: CFG });
		assert.equal(headers.Authorization, 'Bearer anonymous');
		assert.equal(headers['x-cluster'], 'https://us-east-1.api.x.ai');
		assert.equal(headers.Origin, 'https://console.x.ai');
		assert.equal(headers.Referer, 'https://console.x.ai/');
		assert.equal(headers['Sec-Fetch-Site'], 'same-origin');
		assert.equal(headers.Cookie, 'sso=tok; sso-rw=tok; cf_clearance=CW');
	});

	it('console headers fall back to the default Chrome UA when profile UA is empty', () => {
		const headers = buildConsoleHeaders('tok', { clearanceConfig: undefined });
		assert.ok(headers['User-Agent'].startsWith('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'));
		assert.ok(!headers.Cookie.includes('cf_clearance'));
	});
});

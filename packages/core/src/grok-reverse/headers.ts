/**
 * HTTP / WebSocket 请求头构造
 * —— 移植自 grok2api app/dataplane/proxy/adapters/headers.py。
 *
 * 所有值先做 Unicode→ASCII(Latin-1) 消毒再使用。
 */

import { resolveProxyProfile, type ClearanceConfig } from './profile';
import type { ProxyLease } from './types';

// ---------------------------------------------------------------------------
// Unicode → ASCII 归一化表（源：_CHAR_MAP）
// ---------------------------------------------------------------------------

const CHAR_MAP: Record<string, string> = {
	'\u2010': '-',
	'\u2011': '-',
	'\u2012': '-',
	'\u2013': '-',
	'\u2014': '-',
	'\u2212': '-',
	'\u2018': "'",
	'\u2019': "'",
	'\u201C': '"',
	'\u201D': '"',
	'\u00A0': ' ',
	'\u2007': ' ',
	'\u202F': ' ',
	'\u200B': '',
	'\u200C': '',
	'\u200D': '',
	// 源工程未映射 U+2015（HORIZONTAL BAR）——忠实保留其原样输出行为。
	'\uFEFF': '',
};

// 由 CHAR_MAP 派生匹配字符集（避免手写字面量类与映射表漂移）。
const CHAR_MAP_RE = new RegExp(`[${Object.keys(CHAR_MAP).map((ch) => `\\u${ch.codePointAt(0)!.toString(16).padStart(4, '0')}`).join('')}]`, 'g');

/**
 * 消毒：Unicode 归一化 → （可选）去空白 → Latin-1 可编码过滤。
 * 源实现依赖 str.translate + latin-1 encode(errors=ignore)。
 */
export function sanitizeHeaderValue(
	value: string | null | undefined,
	_options: { field?: string; stripSpaces?: boolean } = {}
): string {
	const raw = value == null ? '' : String(value);
	let out = raw.replace(CHAR_MAP_RE, (ch) => CHAR_MAP[ch] ?? '');
	if (_options.stripSpaces) {
		out = out.replace(/\s+/g, '');
	} else {
		out = out.trim();
	}
	// latin-1 消毒：仅保留 codepoint ≤ 0xFF 的字符（与 Python encode('latin-1', 'ignore') 等价）。
	out = Array.from(out)
		.filter((ch) => ch.codePointAt(0)! <= 0xff)
		.join('');
	return out;
}

// ---------------------------------------------------------------------------
// Statsig / request-id 生成（源：_statsig_id）
// ---------------------------------------------------------------------------

/** dynamic 关闭时的固定 x-statsig-id（base64 解码 = z:TypeError: ... 'childNodes')。 */
export const FIXED_STATSIG_ID =
	'ZTpUeXBlRXJyb3I6IENhbm5vdCByZWFkIHByb3BlcnRpZXMgb2YgdW5kZWZpbmVkIChyZWFkaW5nICdjaGls' +
	'ZE5vZGVzJyk=';

const LOWERCASE = 'abcdefghijklmnopqrstuvwxyz';
const LOWERCASE_DIGITS = LOWERCASE + '0123456789';

function randomFrom(alphabet: string, len: number, rnd: () => number): string {
	let out = '';
	for (let i = 0; i < len; i++) out += alphabet[Math.floor(rnd() * alphabet.length)];
	return out;
}

/**
 * 生成 x-statsig-id（源：_statsig_id）。
 *
 * dynamicStatsig=true：随机二选一伪造 JS 报错并 base64：
 *   x1:TypeError: Cannot read properties of null (reading 'children['{rand5}']')（rand5=小写+数字）
 *   x1:TypeError: Cannot read properties of undefined (reading '{rand10}')（rand10=小写字母）
 * false：返回固定历史快照值。
 * rnd 可注入以便测试（缺省 Math.random）。
 */
export function statsigId(
	dynamicStatsig: boolean,
	rnd: () => number = Math.random
): string {
	if (dynamicStatsig) {
		let msg: string;
		if (rnd() < 0.5) {
			const rand = randomFrom(LOWERCASE_DIGITS, 5, rnd);
			msg = `x1:TypeError: Cannot read properties of null (reading 'children['${rand}']')`;
		} else {
			const rand = randomFrom(LOWERCASE, 10, rnd);
			msg = `x1:TypeError: Cannot read properties of undefined (reading '${rand}')`;
		}
		return Buffer.from(msg, 'utf8').toString('base64');
	}
	return FIXED_STATSIG_ID;
}

// ---------------------------------------------------------------------------
// Client hints（源：_major_version / _platform / _arch / _client_hints）
// ---------------------------------------------------------------------------

function majorVersion(browser: string | null | undefined, ua: string | null | undefined): string | null {
	for (const src of [browser ?? '', ua ?? '']) {
		const m = /(\d{2,3})/.exec(src);
		if (m) return m[1];
	}
	return null;
}

function platformOf(ua: string): string | null {
	const u = ua.toLowerCase();
	if (u.includes('windows')) return 'Windows';
	if (u.includes('mac os x') || u.includes('macintosh')) return 'macOS';
	if (u.includes('android')) return 'Android';
	if (u.includes('iphone') || u.includes('ipad')) return 'iOS';
	if (u.includes('linux')) return 'Linux';
	return null;
}

function archOf(ua: string): string | null {
	const u = ua.toLowerCase();
	if (u.includes('aarch64') || u.includes('arm')) return 'arm';
	if (u.includes('x86_64') || u.includes('x64') || u.includes('win64') || u.includes('intel')) return 'x86';
	return null;
}

/** 按 UA/浏览器族推导 Sec-Ch-Ua client hints 三件套（源：_client_hints）。 */
export function clientHints(
	browser: string | null | undefined,
	ua: string | null | undefined
): Record<string, string> {
	const b = (browser ?? '').toLowerCase();
	const u = (ua ?? '').toLowerCase();
	const isChromium =
		['chrome', 'chromium', 'edge', 'brave'].some((k) => b.includes(k)) ||
		['chrome', 'chromium', 'edg'].some((k) => u.includes(k));
	if (!isChromium || u.includes('firefox') || (u.includes('safari') && !u.includes('chrome'))) {
		return {};
	}
	const ver = majorVersion(browser, ua);
	if (!ver) return {};
	let brand: string;
	if (b.includes('edge') || u.includes('edg')) brand = 'Microsoft Edge';
	else if (b.includes('brave')) brand = 'Brave';
	else if (b.includes('chromium')) brand = 'Chromium';
	else brand = 'Google Chrome';

	const secChUa = `"${brand}";v="${ver}", "Chromium";v="${ver}", "Not(A:Brand";v="24"`;
	const plat = platformOf(ua ?? '');
	const arch = archOf(ua ?? '');
	const mobile = u.includes('mobile') || plat === 'Android' || plat === 'iOS' ? '?1' : '?0';

	const hints: Record<string, string> = {
		'Sec-Ch-Ua': secChUa,
		'Sec-Ch-Ua-Mobile': mobile,
		'Sec-Ch-Ua-Model': '',
	};
	if (plat) hints['Sec-Ch-Ua-Platform'] = `"${plat}"`;
	if (arch) {
		hints['Sec-Ch-Ua-Arch'] = arch;
		hints['Sec-Ch-Ua-Bitness'] = '64';
	}
	return hints;
}

// ---------------------------------------------------------------------------
// 公共构造器（源：build_sso_cookie / build_http_headers / build_ws_headers /
// build_console_headers）
// ---------------------------------------------------------------------------

export interface HeaderBuildOptions {
	/** clearance 全局配置（外部刷新器写入的平铺值）。 */
	clearanceConfig?: ClearanceConfig;
	/** features.dynamic_statsig。 */
	dynamicStatsig?: boolean;
}

const SENTRY_BAGGAGE =
	'sentry-environment=production,' +
	'sentry-release=d6add6fb0460641fd482d767a335ef72b9b6abb8,' +
	'sentry-public_key=b311e0f2690c81f25e2c4cf6d4f7ce1c';

function acceptAndFetchDest(contentType: string): { accept: string; fd: string } {
	const ct = contentType || 'application/json';
	if (ct === 'application/json') return { accept: '*/*', fd: 'empty' };
	if (['image/jpeg', 'image/png', 'video/mp4', 'video/webm'].includes(ct)) {
		return {
			accept:
				'text/html,application/xhtml+xml,application/xml;q=0.9,' +
				'image/avif,image/webp,image/apng,*/*;q=0.8',
			fd: 'document',
		};
	}
	return { accept: '*/*', fd: 'empty' };
}

function hostnameOf(url: string): string | null {
	try {
		return new URL(url).hostname;
	} catch {
		return null;
	}
}

/**
 * 构造 SSO 认证请求的 Cookie 头（源：build_sso_cookie）。
 *
 * 历史 bug：早期版本未显式传 cf_clearance 时静默缺省为空串，导致 Cookie 无
 * CF clearance token 而每次 grok.com 调用立即 403 —— cf_clearance 从租约
 * cf_cookies 解析或回落全局配置，缺失时不追加 cf_clearance 键。
 */
export function buildSsoCookie(
	ssoToken: string,
	options: {
		lease?: ProxyLease | null;
		cfCookies?: string | null;
		cfClearance?: string | null;
		clearanceConfig?: ClearanceConfig;
	} = {}
): string {
	let tok = ssoToken.startsWith('sso=') ? ssoToken.slice(4) : ssoToken;
	tok = sanitizeHeaderValue(tok, { field: 'sso_token', stripSpaces: true });

	const cookie = `sso=${tok}; sso-rw=${tok}`;
	const cfg = options.clearanceConfig ?? undefined;
	const profile = resolveProxyProfile(options.lease ?? null, cfg);
	const effCookies = sanitizeHeaderValue(
		options.cfCookies !== null && options.cfCookies !== undefined
			? options.cfCookies
			: profile.cfCookies,
		{ field: 'cf_cookies' }
	);
	const effClearance = sanitizeHeaderValue(
		options.cfClearance !== null && options.cfClearance !== undefined
			? options.cfClearance
			: profile.cfClearance,
		{ field: 'cf_clearance', stripSpaces: true }
	);

	let cookies = effCookies;
	if (effClearance && cookies) {
		if (/(?:^|;\s*)cf_clearance=/.test(cookies)) {
			cookies = cookies.replace(
				/(^|;\s*)cf_clearance=[^;]*/,
				(_m, p1: string) => `${p1}cf_clearance=${effClearance}`
			);
		} else {
			cookies = `${cookies.replace(/[; ]+$/, '')}; cf_clearance=${effClearance}`;
		}
	} else if (effClearance) {
		cookies = `cf_clearance=${effClearance}`;
	}

	return cookies ? `${cookie}; ${cookies}` : cookie;
}

/** 构造标准 HTTP 反代请求头（源：build_http_headers）。 */
export function buildHttpHeaders(
	cookieToken: string,
	options: {
		contentType?: string | null;
		origin?: string | null;
		referer?: string | null;
		lease?: ProxyLease | null;
		clearanceConfig?: ClearanceConfig;
		dynamicStatsig?: boolean;
		requestId?: string;
	} = {}
): Record<string, string> {
	const cfg = options.clearanceConfig ?? undefined;
	const profile = resolveProxyProfile(options.lease ?? null, cfg);
	const rawUa = profile.userAgent;
	const ua = sanitizeHeaderValue(rawUa, { field: 'user_agent' });
	const browser = profile.browser;
	const org = sanitizeHeaderValue(options.origin || 'https://grok.com', { field: 'origin' });
	const ref = sanitizeHeaderValue(options.referer || 'https://grok.com/', { field: 'referer' });

	const ct = options.contentType || 'application/json';
	const { accept, fd } = acceptAndFetchDest(ct);

	const orgHost = hostnameOf(org);
	const refHost = hostnameOf(ref);
	const site = orgHost && orgHost === refHost ? 'same-origin' : 'same-site';

	const headers: Record<string, string> = {
		Accept: accept,
		'Accept-Encoding': 'gzip, deflate, br, zstd',
		'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
		Baggage: SENTRY_BAGGAGE,
		'Content-Type': ct,
		Origin: org,
		Priority: 'u=1, i',
		Referer: ref,
		'Sec-Fetch-Dest': fd,
		'Sec-Fetch-Mode': 'cors',
		'Sec-Fetch-Site': site,
		'User-Agent': ua,
		'x-statsig-id': statsigId(options.dynamicStatsig ?? false),
		'x-xai-request-id': options.requestId ?? crypto.randomUUID(),
	};
	Object.assign(headers, clientHints(browser, rawUa));
	headers.Cookie = buildSsoCookie(cookieToken, { lease: options.lease ?? null, clearanceConfig: cfg });
	return headers;
}

/** 构造 WebSocket 升级请求头（源：build_ws_headers）。 */
export function buildWsHeaders(
	token?: string | null,
	options: {
		origin?: string | null;
		extra?: Record<string, string> | null;
		lease?: ProxyLease | null;
		clearanceConfig?: ClearanceConfig;
	} = {}
): Record<string, string> {
	const cfg = options.clearanceConfig ?? undefined;
	const profile = resolveProxyProfile(options.lease ?? null, cfg);
	const rawUa = profile.userAgent;
	const ua = sanitizeHeaderValue(rawUa, { field: 'user_agent' });
	const browser = profile.browser;
	const org = sanitizeHeaderValue(options.origin || 'https://grok.com', { field: 'origin' });

	const headers: Record<string, string> = {
		'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
		'Cache-Control': 'no-cache',
		Origin: org,
		Pragma: 'no-cache',
		'User-Agent': ua,
	};
	Object.assign(headers, clientHints(browser, rawUa));
	if (token) headers.Cookie = buildSsoCookie(token, { lease: options.lease ?? null, clearanceConfig: cfg });
	if (options.extra) Object.assign(headers, options.extra);
	return headers;
}

/** console.x.ai 缺省 UA（源：build_console_headers 兜底值）。 */
const CONSOLE_DEFAULT_UA =
	'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
	'AppleWebKit/537.36 (KHTML, like Gecko) ' +
	'Chrome/136.0.0.0 Safari/537.36';

/**
 * 构造 console.x.ai/v1/responses 请求头（源：build_console_headers）。
 * Authorization 固定 `Bearer anonymous`；身份靠 Cookie（sso + cf_clearance）。
 */
export function buildConsoleHeaders(
	ssoToken: string,
	options: {
		lease?: ProxyLease | null;
		contentType?: string;
		clearanceConfig?: ClearanceConfig;
	} = {}
): Record<string, string> {
	let tok = ssoToken.startsWith('sso=') ? ssoToken.slice(4) : ssoToken;
	tok = sanitizeHeaderValue(tok, { field: 'sso_token', stripSpaces: true });

	const cfg = options.clearanceConfig ?? undefined;
	const profile = resolveProxyProfile(options.lease ?? null, cfg);
	const ua = sanitizeHeaderValue(profile.userAgent, { field: 'user_agent' });
	const cfClearance = sanitizeHeaderValue(profile.cfClearance, {
		field: 'cf_clearance',
		stripSpaces: true,
	});

	let cookie = `sso=${tok}; sso-rw=${tok}`;
	if (cfClearance) cookie += `; cf_clearance=${cfClearance}`;

	const headers: Record<string, string> = {
		Accept: '*/*',
		'Accept-Encoding': 'gzip, deflate, br, zstd',
		'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
		Authorization: 'Bearer anonymous',
		'Content-Type': options.contentType ?? 'application/json',
		Cookie: cookie,
		Origin: 'https://console.x.ai',
		Priority: 'u=1, i',
		Referer: 'https://console.x.ai/',
		'Sec-Fetch-Dest': 'empty',
		'Sec-Fetch-Mode': 'cors',
		'Sec-Fetch-Site': 'same-origin',
		'User-Agent': ua || CONSOLE_DEFAULT_UA,
		'x-cluster': 'https://us-east-1.api.x.ai',
	};
	Object.assign(headers, clientHints(profile.browser, profile.userAgent));
	return headers;
}

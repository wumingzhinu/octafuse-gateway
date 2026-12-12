/**
 * Cloudflare 出口代理画像解析
 * —— 移植自 grok2api app/dataplane/proxy/adapters/profile.py。
 *
 * 差异说明：Python 侧从 curl_cffi BrowserTypeLiteral 动态读取受支持浏览器族；
 * TS 侧无 curl_cffi，改为可注入的「受支持族前缀」列表（默认常见 chrome/edge/
 * firefox/safari 族），语义保持：不在支持列表时截取 [a-z_]+ 族前缀再匹配。
 */

import type { ProxyLease } from './types';

/** 出口画像（源：ProxyProfile frozen dataclass）。 */
export interface ProxyProfile {
	cfCookies: string;
	userAgent: string;
	cfClearance: string;
	/** 传输层浏览器指纹族（如 chrome120）。 */
	browser: string;
}

/** 解析全局缺省画像（源：resolve_clearance_config）；缺省即空值。 */
export interface ClearanceConfig {
	cfCookies: string;
	userAgent: string;
	cfClearance: string;
	browser: string;
}

export const EMPTY_CLEARANCE_CONFIG: ClearanceConfig = {
	cfCookies: '',
	userAgent: '',
	cfClearance: '',
	browser: '',
};

/** curl_cffi 支持的浏览器族前缀（TS 侧静态默认值，可注入覆盖）。 */
export const DEFAULT_SUPPORTED_BROWSERS: readonly string[] = [
	'chrome',
	'chrome_android',
	'edge',
	'firefox',
	'safari',
	'safari_ios',
	'safari15_3',
	'safari15_5',
	'safari17_0',
	'safari18_0',
];

/** 从 Cookie 头取指定 cookie 值（源：extract_cookie_value）。 */
export function extractCookieValue(cookieHeader: string | null | undefined, name: string): string {
	if (!cookieHeader) return '';
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const match = new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`).exec(cookieHeader);
	return match ? match[1] : '';
}

function isSupportedBrowser(candidate: string, supported: readonly string[]): string {
	if (!candidate) return '';
	const set = new Set(supported);
	if (set.size === 0 || set.has(candidate)) return candidate;
	const family = /^[a-z_]+/.exec(candidate);
	if (family && set.has(family[0])) return family[0];
	return '';
}

/** UA → curl_cffi 浏览器族（源：browser_from_user_agent）。 */
export function browserFromUserAgent(
	userAgent: string,
	supported: readonly string[] = DEFAULT_SUPPORTED_BROWSERS
): string {
	const ua = userAgent || '';
	const lower = ua.toLowerCase();

	const firefox = /firefox\/(\d+)/.exec(lower);
	if (firefox) {
		return (
			isSupportedBrowser(`firefox${firefox[1]}`, supported) ||
			isSupportedBrowser('firefox', supported)
		);
	}

	const edge = /edg\/(\d+)/.exec(lower);
	if (edge) {
		return isSupportedBrowser(`edge${edge[1]}`, supported) || isSupportedBrowser('edge', supported);
	}

	const chrome = /(?:chrome|chromium|crios)\/(\d+)/.exec(lower);
	if (chrome) {
		const suffix = lower.includes('android') ? '_android' : '';
		const exact = isSupportedBrowser(`chrome${chrome[1]}${suffix}`, supported);
		return exact || isSupportedBrowser(suffix ? 'chrome_android' : 'chrome', supported);
	}

	const safari =
		lower.includes('safari/') && !lower.includes('chrome/') && !lower.includes('chromium/');
	if (safari) {
		return isSupportedBrowser(
			lower.includes('iphone') || lower.includes('ipad') ? 'safari_ios' : 'safari',
			supported
		);
	}

	return '';
}

/**
 * 从租约/全局配置解析 cookies、UA、clearance 与浏览器族（源：resolve_proxy_profile）。
 *
 * 优先级：租约值 > 全局配置值；cf_clearance 优先取租约 cf_cookies 内的
 * cf_clearance，再回落全局配置。browser 依次由有效 UA 推导、配置值、缺省
 * chrome120 决定。
 */
export function resolveProxyProfile(
	lease: ProxyLease | null | undefined,
	cfg: ClearanceConfig = EMPTY_CLEARANCE_CONFIG,
	supported: readonly string[] = DEFAULT_SUPPORTED_BROWSERS
): ProxyProfile {
	let cookies: string;
	let userAgent: string;
	let clearance: string;

	if (lease != null) {
		cookies = lease.cfCookies || cfg.cfCookies;
		userAgent = lease.userAgent || cfg.userAgent;
		clearance = extractCookieValue(lease.cfCookies, 'cf_clearance') || cfg.cfClearance;
	} else {
		cookies = cfg.cfCookies;
		userAgent = cfg.userAgent;
		clearance = cfg.cfClearance;
	}

	const browser =
		browserFromUserAgent(userAgent, supported) ||
		isSupportedBrowser(cfg.browser, supported) ||
		'chrome120';

	return { cfCookies: cookies, userAgent, cfClearance: clearance, browser };
}

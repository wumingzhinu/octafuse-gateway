/**
 * 上游响应分类器
 * —— 移植自 grok2api app/dataplane/reverse/classifier.py。
 */

import { isInvalidCredentialsBody } from './usage';
import type { ResultCategory } from './types';

/**
 * 把上游状态码 + 响应体分类为 ResultCategory。
 *
 * body 为原始响应体（错误响应可只取前 ~400 字符）；payload 为可选的已解析 JSON。
 */
export function classifyResult(
	statusCode: number,
	body = '',
	_payload?: unknown
): ResultCategory {
	if (statusCode === 200) return 'success';
	if (statusCode === 429) return 'rate_limited';
	if (statusCode === 401) return 'auth_failure';

	if (statusCode === 400 && isInvalidCredentialsBody(body)) return 'auth_failure';

	if (statusCode === 403) {
		// 已知的封禁/无效账号标记优先。
		if (isInvalidCredentialsBody(body)) return 'auth_failure';
		// 响应体表明 Cloudflare challenge。
		if (body && (body.toLowerCase().includes('cf-challenge') || body.toLowerCase().includes('cloudflare'))) {
			return 'forbidden';
		}
		// 泛化 403（封号、WAF 等）——不是凭证问题，同样归 FORBIDDEN。
		return 'forbidden';
	}

	if (statusCode === 404) return 'not_found';
	if (statusCode >= 500) return 'upstream_5xx';

	return 'unknown';
}

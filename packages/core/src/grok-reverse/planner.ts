/**
 * 反代规划器 —— 由 ModelSpec + 请求元数据构造 ReversePlan。
 * 移植自 grok2api app/dataplane/reverse/planner.py。
 */

import { CHAT, MEDIA_POST, WS_IMAGINE } from './endpoint-table';
import {
	isChat,
	isImage,
	isImageEdit,
	isVideo,
	isVoice,
	poolCandidates,
	type ModelSpec,
} from './model-spec';
import type { ReversePlan, TransportKind } from './types';

/** 每传输类型的超时 / Content-Type 缺省（源：_DEFAULTS）。 */
const TRANSPORT_DEFAULTS: Record<TransportKind, { timeoutS: number; contentType: string }> = {
	http_sse: { timeoutS: 120.0, contentType: 'application/json' },
	http_json: { timeoutS: 30.0, contentType: 'application/json' },
	websocket: { timeoutS: 300.0, contentType: 'application/json' },
	grpc_web: { timeoutS: 15.0, contentType: 'application/grpc-web+proto' },
};

/**
 * 为给定 ModelSpec 产出 ReversePlan。
 *
 * request 是原始 API 请求体 —— 用于细化计划（如区分 image-edit / image-gen），
 * 可为空。纯数据变换，不执行任何 IO。
 */
export function buildPlan(spec: ModelSpec, _request?: Record<string, unknown> | null): ReversePlan {
	const [endpoint, transportKind] = resolveEndpoint(spec);
	const defaults = TRANSPORT_DEFAULTS[transportKind] ?? TRANSPORT_DEFAULTS.http_json;

	return {
		endpoint,
		transportKind,
		poolCandidates: poolCandidates(spec),
		modeId: spec.modeId,
		timeoutS: defaults.timeoutS,
		contentType: defaults.contentType,
		origin: 'https://grok.com',
		referer: 'https://grok.com/',
	};
}

/** 判定 (endpoint, transportKind)（源：_resolve_endpoint，分支顺序与源一致）。 */
function resolveEndpoint(spec: ModelSpec): [string, TransportKind] {
	if (isChat(spec)) return [CHAT, 'http_sse'];
	if (isImage(spec)) return [WS_IMAGINE, 'websocket'];
	if (isImageEdit(spec)) return [CHAT, 'http_sse'];
	if (isVideo(spec)) return [MEDIA_POST, 'http_json'];
	if (isVoice(spec)) return [CHAT, 'http_sse'];
	// 兜底：按 chat 处理（console 模型无 CHAT 位时同样落入兜底；
	// driver 层会按 isConsoleChat 覆盖为 CONSOLE_RESPONSES）。
	return [CHAT, 'http_sse'];
}

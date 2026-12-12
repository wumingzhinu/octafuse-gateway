/**
 * xAI Imagine WebSocket 协议 —— 客户端消息构造与服务端帧解析。
 * 移植自 grok2api app/dataplane/reverse/protocol/xai_image.py。
 *
 * WS 端点: wss://grok.com/ws/imagine/listen
 * 每轮两条客户端消息：reset → 请求；一条连接跨轮复用直到收齐 n 张。
 */

const URL_PATTERN = /\/images\/([a-f0-9-]+)\.(png|jpg|jpeg)/i;

/** 构造每轮 prompt 前必发的 reset 消息（源：build_reset_message）。 */
export function buildResetMessage(nowMs?: number): Record<string, unknown> {
	return {
		type: 'conversation.item.create',
		timestamp: nowMs ?? Date.now(),
		item: { type: 'message', content: [{ type: 'reset' }] },
	};
}

export interface ImagineRequestOptions {
	requestId: string;
	prompt: string;
	aspectRatio?: string;
	enableNsfw?: boolean;
	enablePro?: boolean;
	nowMs?: number;
}

/** 构造图像生成请求消息（源：build_request_message）。 */
export function buildRequestMessage(options: ImagineRequestOptions): Record<string, unknown> {
	const {
		requestId,
		prompt,
		aspectRatio = '2:3',
		enableNsfw = true,
		enablePro = false,
		nowMs,
	} = options;
	return {
		type: 'conversation.item.create',
		timestamp: nowMs ?? Date.now(),
		item: {
			type: 'message',
			content: [
				{
					requestId,
					text: prompt,
					type: 'input_text',
					properties: {
						section_count: 0,
						is_kids_mode: false,
							enable_nsfw: enableNsfw,
							skip_upsampler: false,
							enable_side_by_side: true,
							is_initial: false,
							aspect_ratio: aspectRatio,
							enable_pro: enablePro,
						},
					},
			],
		},
	};
}

/** 从 /images/{id}.{ext} URL 提取 (imageId, ext)（源：parse_image_url）。 */
export function parseImageUrl(url: string): { imageId: string; ext: string } {
	const match = URL_PATTERN.exec(url ?? '');
	if (match) return { imageId: match[1], ext: match[2].toLowerCase() };
	// 源实现回落随机 UUID + jpg；TS 侧同样生成随机 hex。
	return { imageId: crypto.randomUUID().replace(/-/g, ''), ext: 'jpg' };
}

/** 归一化后的服务端 JSON 帧（源：parse_json_frame 返回值）。 */
export interface ParsedImageFrame {
	status: 'start_stage' | 'completed';
	imageId: string;
	order: number;
	width: number;
	height: number;
	moderated: boolean;
	rRated: boolean;
}

/**
 * 解析 {type:"json"} 帧；状态或 image_id 不可识别时返回 null。
 *
 * imageId 取 image_id 或 job_id；moderated/rRated 仅对 completed 有意义。
 */
export function parseJsonFrame(msg: Record<string, unknown>): ParsedImageFrame | null {
	const status = msg.current_status;
	if (status !== 'start_stage' && status !== 'completed') return null;

	const imageId = String(msg.image_id || msg.job_id || '');
	if (!imageId) return null;

	return {
		status,
		imageId,
		order: Number(msg.order ?? 0) || 0,
		width: Number(msg.width ?? 0) || 0,
		height: Number(msg.height ?? 0) || 0,
		moderated: Boolean(msg.moderated),
		rRated: Boolean(msg.r_rated),
	};
}

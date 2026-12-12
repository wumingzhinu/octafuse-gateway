/**
 * OpenAI messages → grok app-chat 单字符串拍平。
 * 移植语义来自 grok2api app/products/openai/chat.py `_extract_message`
 * （工具注入 / tool sieve 属批次 4；前轮 Sources 段落剥离已内置）。
 */

import { stripSourcesSuffix } from '@octafuse/core/grok-reverse';

export interface GrokFlattenResult {
	/** 拍平后的 message 全文。 */
	message: string;
	/** image_url / input_audio / file 附件引用（第一版仅记录，不上传）。 */
	attachments: string[];
	/** 是否包含 assistant.tool_calls（批次 4 的工具链钩子）。 */
	hasToolCalls: boolean;
}

interface MessageBlock {
	role?: string;
	content?: unknown;
	tool_call_id?: string;
	tool_calls?: unknown[];
	type?: string;
	text?: string;
	image_url?: { url?: string } | string;
	input_audio?: { data?: string };
	file?: { filename?: string; file_data?: string };
}

function isBlock(value: unknown): value is MessageBlock {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 拍平规则（对齐源语义的子集）：
 * - 普通文本 → `[role]: content` 段落拼接；
 * - `role=tool` → `[tool result for {tool_call_id}]:`；
 * - content blocks：text 取 text；image_url/input_audio/file 收集为附件；
 * - assistant.tool_calls → 标记 hasToolCalls（XML 重建在批次 4）。
 */
export function flattenOpenAiMessages(messages: unknown): GrokFlattenResult {
	const parts: string[] = [];
	const attachments: string[] = [];
	let hasToolCalls = false;

	if (!Array.isArray(messages)) {
		return { message: '', attachments, hasToolCalls };
	}

	for (const raw of messages) {
		if (!isBlock(raw)) continue;
		const role = typeof raw.role === 'string' ? raw.role : 'user';
		const content = raw.content;

		if (role === 'tool') {
			const callId = typeof raw.tool_call_id === 'string' ? raw.tool_call_id : '';
			const text = typeof content === 'string' ? content : '';
			parts.push(`[tool result for ${callId}]: ${text}`.trimEnd());
			continue;
		}

		if (typeof content === 'string') {
			// 多轮回传：剥离前轮注入的 `## Sources` 段落（源 _SOURCES_STRIP_RE）。
			const text = stripSourcesSuffix(content);
			if (text) parts.push(`[${role}]: ${text}`);
			continue;
		}

		if (Array.isArray(content)) {
			const textBits: string[] = [];
			for (const block of content) {
				if (!isBlock(block)) continue;
				if (block.type === 'text' && typeof block.text === 'string') {
					if (block.text) textBits.push(block.text);
				} else if (block.type === 'image_url') {
					const url =
						typeof block.image_url === 'string'
							? block.image_url
							: block.image_url?.url;
					if (url) attachments.push(url);
				} else if (block.type === 'input_audio') {
					attachments.push('input_audio');
				} else if (block.type === 'file') {
					attachments.push(block.file?.filename ?? 'file');
				}
			}
			if (textBits.length > 0) parts.push(`[${role}]: ${textBits.join('\n')}`);
			continue;
		}

		if (content != null) parts.push(`[${role}]: ${String(content)}`);

		if (Array.isArray(raw.tool_calls) && raw.tool_calls.length > 0) {
			hasToolCalls = true;
			// 批次 4：tool_calls_to_xml 重建上下文；当前仅保留占位说明。
			parts.push(`[${role}]: <tool_calls>${raw.tool_calls.length}</tool_calls>`);
		}
	}

	return { message: parts.join('\n\n'), attachments, hasToolCalls };
}

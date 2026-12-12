/**
 * console.x.ai 聊天协议 —— payload 构造与 SSE 流解析。
 * 移植自 grok2api app/dataplane/reverse/protocol/xai_console_chat.py。
 *
 * 端点: POST https://console.x.ai/v1/responses（OpenAI Responses API 形态）
 * 认证: Authorization: Bearer anonymous + Cookie: sso=<token>; sso-rw=<token>
 */

/** 对外模型名 → console.x.ai 实际 model 字段（源：CONSOLE_MODELS）。 */
export const CONSOLE_MODELS: Record<string, string> = {
	'grok-4.3-console': 'grok-4.3',
	'grok-4.3-low': 'grok-4.3',
	'grok-4.3-medium': 'grok-4.3',
	'grok-4.3-high': 'grok-4.3',
	'grok-4.20-0309-reasoning-console': 'grok-4.20-0309-reasoning',
	'grok-4.20-0309-console': 'grok-4.20-0309',
	'grok-4.20-0309-non-reasoning-console': 'grok-4.20-0309-non-reasoning',
	'grok-4.20-multi-agent-console': 'grok-4.20-multi-agent-0309',
	'grok-4.20-multi-agent-low': 'grok-4.20-multi-agent-0309',
	'grok-4.20-multi-agent-medium': 'grok-4.20-multi-agent-0309',
	'grok-4.20-multi-agent-high': 'grok-4.20-multi-agent-0309',
	'grok-4.20-multi-agent-xhigh': 'grok-4.20-multi-agent-0309',
	'grok-build-console': 'grok-build-0.1',
};

/** 需要附带 reasoning 字段的模型（源：_MODELS_WITH_REASONING_FIELD）。 */
export const MODELS_WITH_REASONING_FIELD: ReadonlySet<string> = new Set([
	'grok-4.3',
	'grok-4.20-multi-agent-0309',
]);

/** 模型名后缀 → 固定 effort（优先于用户 reasoning_effort，源：_MODEL_FIXED_EFFORT）。 */
export const MODEL_FIXED_EFFORT: Record<string, string> = {
	'grok-4.3-low': 'low',
	'grok-4.3-medium': 'medium',
	'grok-4.3-high': 'high',
	'grok-4.20-multi-agent-low': 'low',
	'grok-4.20-multi-agent-medium': 'medium',
	'grok-4.20-multi-agent-high': 'high',
	'grok-4.20-multi-agent-xhigh': 'xhigh',
};

/** 特殊 max_output_tokens（默认 1_000_000，源：_MODEL_MAX_OUTPUT_TOKENS）。 */
export const MODEL_MAX_OUTPUT_TOKENS: Record<string, number> = {
	'grok-4.20-multi-agent-0309': 2_000_000,
	'grok-build-0.1': 256_000,
};

/** 支持 web_search / x_search 工具的模型（源：_MODELS_WITH_SEARCH_TOOLS）。 */
export const MODELS_WITH_SEARCH_TOOLS: ReadonlySet<string> = new Set([
	'grok-4.20-multi-agent-0309',
	'grok-4.20-0309',
	'grok-4.20-0309-reasoning',
	'grok-4.20-0309-non-reasoning',
	'grok-4.3',
	'grok-build-0.1',
]);

/** OpenAI reasoning_effort → console API effort（源：_EFFORT_MAP）。 */
export const EFFORT_MAP: Record<string, string> = {
	none: 'none',
	minimal: 'low',
	low: 'low',
	medium: 'medium',
	high: 'high',
	xhigh: 'xhigh',
};

export interface ConsoleMessage {
	role?: string;
	content?: unknown;
}

export interface ConsolePayloadOptions {
	messages: ConsoleMessage[];
	model: string;
	temperature?: number;
	topP?: number;
	reasoningEffort?: string | null;
	stream?: boolean;
}

interface ContentBlock {
	type: string;
	[key: string]: unknown;
}

/** OpenAI messages → Responses API input（源：build_console_payload 内联转换）。 */
function toInputItems(messages: ConsoleMessage[]): Array<Record<string, unknown>> {
	const inputItems: Array<Record<string, unknown>> = [];
	for (const msg of messages) {
		const role = msg.role ?? 'user';
		const content = msg.content ?? '';

		let apiRole: string;
		if (role === 'system' || role === 'developer') apiRole = 'system';
		else if (role === 'assistant') apiRole = 'assistant';
		else apiRole = 'user';

		let contentBlocks: ContentBlock[];
		if (typeof content === 'string') {
			contentBlocks = [{ type: 'input_text', text: content }];
		} else if (Array.isArray(content)) {
			contentBlocks = [];
			for (const block of content) {
				if (!block || typeof block !== 'object') continue;
				const b = block as Record<string, unknown>;
				const btype = (b.type as string) ?? '';
				if (btype === 'text') {
					contentBlocks.push({ type: 'input_text', text: (b.text as string) ?? '' });
				} else if (btype === 'image_url') {
					const url = ((b.image_url as Record<string, unknown>) ?? {}).url as string;
					if (url) contentBlocks.push({ type: 'input_image', image_url: url });
				} else {
					contentBlocks.push({ type: 'input_text', text: (b.text as string) ?? JSON.stringify(block) });
				}
			}
		} else {
			contentBlocks = [{ type: 'input_text', text: String(content) }];
		}

		if (contentBlocks.length > 0) {
			inputItems.push({ role: apiRole, content: contentBlocks });
		}
	}
	return inputItems;
}

/**
 * 构造 POST console.x.ai/v1/responses 的 JSON payload。
 *
 * - reasoning effort：模型名固定值 > 用户传入（经 EFFORT_MAP）> 缺省 medium；
 * - reasoning 字段仅 grok-4.3 / multi-agent 附带；
 * - 支持搜索的模型自动附加 web_search / x_search tools。
 */
export function buildConsolePayload(options: ConsolePayloadOptions): Record<string, unknown> {
	const { messages, model } = options;
	const temperature = options.temperature ?? 0.7;
	const topP = options.topP ?? 0.95;
	const stream = options.stream ?? true;

	const inputItems = toInputItems(messages);

	const effort =
		MODEL_FIXED_EFFORT[model] ??
		EFFORT_MAP[options.reasoningEffort ?? 'medium'] ??
		'medium';

	const consoleModel = CONSOLE_MODELS[model] ?? model;

	const payload: Record<string, unknown> = {
		model: consoleModel,
		input: inputItems,
		max_output_tokens: MODEL_MAX_OUTPUT_TOKENS[consoleModel] ?? 1_000_000,
		temperature,
		top_p: topP,
		store: false,
		include: ['reasoning.encrypted_content'],
		stream,
	};

	if (MODELS_WITH_REASONING_FIELD.has(consoleModel)) {
		payload.reasoning = { effort };
	}

	if (MODELS_WITH_SEARCH_TOOLS.has(consoleModel)) {
		payload.tools = [
			{ type: 'web_search', enable_image_understanding: true },
			{ type: 'x_search', enable_video_understanding: true },
		];
		payload.tool_choice = 'auto';
	}

	return payload;
}

// ---------------------------------------------------------------------------
// SSE 流解析（源：classify_console_line + ConsoleStreamAdapter）
// ---------------------------------------------------------------------------

export type ConsoleLineKind = 'event' | 'data' | 'done' | 'skip';

export interface ClassifiedConsoleLine {
	kind: ConsoleLineKind;
	/** kind=event 时为事件名；kind=data 时为 JSON 文本。 */
	value: string;
}

/** console.x.ai 使用标准两行式 SSE（event: + data:）（源：classify_console_line）。 */
export function classifyConsoleLine(line: string): ClassifiedConsoleLine {
	const text = line.trim();
	if (!text) return { kind: 'skip', value: '' };
	if (text.startsWith('event:')) return { kind: 'event', value: text.slice(6).trim() };
	if (text.startsWith('data:')) {
		const data = text.slice(5).trim();
		if (data === '[DONE]') return { kind: 'done', value: '' };
		return { kind: 'data', value: data };
	}
	return { kind: 'skip', value: '' };
}

export interface ConsoleUsage {
	[key: string]: unknown;
}

/**
 * console SSE 流适配器（源：ConsoleStreamAdapter）。
 * 只消费 response.output_text.delta 文本与 response.completed usage；
 * error 事件返回错误标记（源工程抛 502 UpstreamError）。
 */
export class ConsoleStreamAdapter {
	private readonly textBuf: string[] = [];
	private usageOut: ConsoleUsage | null = null;
	private done = false;
	private errorMessage: string | null = null;

	/** 解析一个 SSE 事件，返回文本 token 列表（通常 0 或 1 个）。 */
	feed(eventType: string, data: string): string[] {
		if (this.done) return [];

		let obj: Record<string, unknown>;
		try {
			obj = JSON.parse(data) as Record<string, unknown>;
		} catch {
			return [];
		}

		if (eventType === 'response.output_text.delta') {
			const delta = obj.delta;
			if (typeof delta === 'string' && delta) {
				this.textBuf.push(delta);
				return [delta];
			}
		} else if (eventType === 'response.completed') {
			const resp = (obj.response ?? {}) as Record<string, unknown>;
			this.usageOut = (resp.usage as ConsoleUsage) ?? null;
			this.done = true;
		} else if (eventType === 'error') {
			this.errorMessage = String(obj.message ?? JSON.stringify(obj));
			this.done = true;
		}

		return [];
	}

	get fullText(): string {
		return this.textBuf.join('');
	}

	get usage(): ConsoleUsage | null {
		return this.usageOut;
	}

	get error(): string | null {
		return this.errorMessage;
	}
}

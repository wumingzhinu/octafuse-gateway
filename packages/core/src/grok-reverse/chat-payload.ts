/**
 * xAI app-chat 协议 —— payload 构造与 SSE 行分类 / 流事件解析。
 * 移植自 grok2api app/dataplane/reverse/protocol/xai_chat.py
 * 与 xai_chat_reasoning.py（精简聚合部分）。
 */

import { ModeId, modeIdToApiStr } from './model-spec';
import { classifyResult } from './classifier';
import type { ResultCategory } from './types';

export interface ChatPayloadOptions {
	message: string;
	modeId: number;
	fileAttachments?: string[];
	toolOverrides?: Record<string, unknown> | null;
	modelConfigOverride?: Record<string, unknown> | null;
	requestOverrides?: Record<string, unknown> | null;
	/** features.memory（缺省 false → disableMemory=true，与源工程一致）。 */
	memoryEnabled?: boolean;
	/** features.temporary（缺省 true）。 */
	temporary?: boolean;
	/** features.custom_instruction。 */
	customInstruction?: string;
}

/** 缺省 toolOverrides（源：build_chat_payload）。 */
export function defaultToolOverrides(): Record<string, boolean> {
	return {
		gmailSearch: false,
		googleCalendarSearch: false,
		outlookSearch: false,
		outlookCalendarSearch: false,
		googleDriveSearch: false,
	};
}

/** 构造 POST /rest/app-chat/conversations/new 的 JSON payload（源：build_chat_payload）。 */
export function buildChatPayload(options: ChatPayloadOptions): Record<string, unknown> {
	const payload: Record<string, unknown> = {
		collectionIds: [],
		connectors: [],
		deviceEnvInfo: {
			darkModeEnabled: false,
			devicePixelRatio: 2,
			screenHeight: 1329,
			screenWidth: 2056,
			viewportHeight: 1083,
			viewportWidth: 2056,
		},
		disableMemory: !(options.memoryEnabled ?? false),
		disableSearch: false,
		disableSelfHarmShortCircuit: false,
		disableTextFollowUps: false,
		enableImageGeneration: true,
		enableImageStreaming: true,
		enableSideBySide: true,
		fileAttachments: options.fileAttachments ?? [],
		forceConcise: false,
		forceSideBySide: false,
		imageAttachments: [],
		imageGenerationCount: 2,
		isAsyncChat: false,
		message: options.message,
		modeId: modeIdToApiStr(options.modeId ?? ModeId.AUTO),
		responseMetadata: {},
		returnImageBytes: false,
		returnRawGrokInXaiRequest: false,
		searchAllConnectors: false,
		sendFinalMetadata: true,
		temporary: options.temporary ?? true,
		toolOverrides: options.toolOverrides ?? defaultToolOverrides(),
	};

	const custom = (options.customInstruction ?? '').trim();
	if (custom) payload.customPersonality = custom;

	if (options.modelConfigOverride) {
		(payload.responseMetadata as Record<string, unknown>).modelConfigOverride =
			options.modelConfigOverride;
	}

	if (options.requestOverrides) {
		for (const [k, v] of Object.entries(options.requestOverrides)) {
			if (v !== null && v !== undefined) payload[k] = v;
		}
	}

	return payload;
}

// ---------------------------------------------------------------------------
// SSE 行分类（源：classify_line）
// ---------------------------------------------------------------------------

export type StreamLineKind = 'data' | 'done' | 'skip';

export interface ClassifiedLine {
	kind: StreamLineKind;
	data: string;
}

/**
 * 对原始 SSE 行返回 (event_type, data)。
 * 兼容标准 `data: {...}` 行与裸 JSON 行（上游有时省略 data: 前缀）；
 * `data: [DONE]` 返回 done；`event:` 行忽略。
 */
export function classifyLine(line: string | Uint8Array): ClassifiedLine {
	let text: string;
	if (typeof line === 'string') text = line;
	else text = new TextDecoder().decode(line);
	text = text.trim();
	if (!text) return { kind: 'skip', data: '' };
	if (text.startsWith('data:')) {
		const data = text.slice(5).trim();
		if (data === '[DONE]') return { kind: 'done', data: '' };
		return { kind: 'data', data };
	}
	if (text.startsWith('event:')) return { kind: 'skip', data: '' };
	if (text.startsWith('{')) return { kind: 'data', data: text };
	return { kind: 'skip', data: '' };
}

// ---------------------------------------------------------------------------
// 带内错误（源：stream_error_from_payload）
// ---------------------------------------------------------------------------

export interface StreamError {
	message: string;
	status: number;
	body: string;
}

/** 把上游带内流错误负载转为可重试错误；非错误帧返回 null。 */
export function streamErrorFromPayload(obj: Record<string, unknown>): StreamError | null {
	const error = obj.error;
	if (!error || typeof error !== 'object' || Array.isArray(error)) return null;
	const e = error as Record<string, unknown>;

	const rawMessage = e.message || e.error || 'Upstream stream error';
	const message = String(rawMessage);
	const code = e.code;
	const text = message.toLowerCase();
	const status =
		code === 8 || text.includes('too many requests') || text.includes('rate limit') ? 429 : 502;

	let body: string;
	try {
		body = JSON.stringify(obj);
	} catch {
		body = String(obj);
	}

	return {
		message: `Upstream stream error: ${message}`,
		status,
		body: body.slice(0, 400),
	};
}

// ---------------------------------------------------------------------------
// 帧结构解析（源：FrameEvent / StreamAdapter 事件语义）
// ---------------------------------------------------------------------------

// grok:render 标签正则见 cleanGrokRenderTokens（源：_GROK_RENDER_RE）。
const _IMAGE_BASE = 'https://assets.grok.com';

export interface StreamAnnotation {
	url: string;
	text?: string;
	startIndex: number;
	endIndex: number;
}

export type FrameEventKind =
	| 'text'
	| 'thinking'
	| 'image'
	| 'image_progress'
	| 'annotation'
	| 'soft_stop'
	| 'search_sources'
	| 'error';

export interface FrameEvent {
	kind: FrameEventKind;
	text?: string;
	/** image_progress 的进度值。 */
	progress?: number;
	/** image 事件的图片 URL（assets.grok.com/{imageUrl}）。 */
	url?: string;
	annotation?: StreamAnnotation;
	sources?: SearchSource[];
	error?: StreamError;
	/** Agent 切换前缀（thinking 事件，[rolloutId]）。 */
	rolloutId?: string;
}

export interface SearchSource {
	title?: string;
	url: string;
	/** 信源类型：web=普通搜索、x_post=X/Twitter 帖子（源：type 字段）。 */
	type?: 'web' | 'x_post';
}

export function searchSourceUrl(username: string, postId: string): string {
	return `https://x.com/${username}/status/${postId}`;
}

/**
 * xSearchResults 条目 → SearchSource（源：xai_chat.py StreamAdapter X 信源采集）。
 *
 * 需要 postId 与 username 同时存在；URL 构造为 x.com/{username}/status/{postId}；
 * 标题：text 归一化空白后截 50 字符（超出加 "..."），为空退回 `𝕏/@{username}`。
 * Markdown 转义统一在 referencesSuffix() 处理，此处不转义。
 */
export function xSearchResultToSource(item: Record<string, unknown>): SearchSource | null {
	const postId = item.postId;
	const username = item.username;
	if (!postId || !username) return null;
	const url = searchSourceUrl(String(username), String(postId));
	const raw = String(item.text ?? '').replace(/\s+/g, ' ').trim();
	const title = raw
		? `𝕏/@${username}: ${raw.slice(0, 50)}${raw.length > 50 ? '...' : ''}`
		: `𝕏/@${username}`;
	return { url, title, type: 'x_post' };
}

/** 解析单帧 result.response 对象为 FrameEvent 列表（纯函数，无内部缓冲）。 */
export function parseFrameEvents(
	frame: Record<string, unknown>,
	cardCache?: Map<string, RenderCard>
): FrameEvent[] {
	const result = frame.result as Record<string, unknown> | undefined;
	const resp = (result?.response ?? frame) as Record<string, unknown>;
	const events: FrameEvent[] = [];

	const isThinking = resp.isThinking === true;
	const token = typeof resp.token === 'string' ? (resp.token as string) : '';
	const messageTag = resp.messageTag;

	// 搜索信源（webSearchResults / xSearchResults）去重累积。
	// xSearchResults 走 {postId,username}→x.com/status 构造与 𝕏/@username 标题
	// （源：StreamAdapter 的 X 信源采集；缺 postId/username 的条目跳过）。
	const sources: SearchSource[] = [];
	const webHolder = resp.webSearchResults as Record<string, unknown> | undefined;
	const webResults = webHolder?.results;
	if (Array.isArray(webResults)) {
		for (const r of webResults) {
			if (!r || typeof r !== 'object') continue;
			const item = r as Record<string, unknown>;
			if (typeof item.url === 'string' && item.url) {
				sources.push({
					title: typeof item.title === 'string' ? item.title : undefined,
					url: item.url,
					type: 'web',
				});
			}
		}
	}
	const xHolder = resp.xSearchResults as Record<string, unknown> | undefined;
	const xResults = xHolder?.results;
	if (Array.isArray(xResults)) {
		for (const r of xResults) {
			if (!r || typeof r !== 'object') continue;
			const source = xSearchResultToSource(r as Record<string, unknown>);
			if (source) sources.push(source);
		}
	}
	if (sources.length > 0) events.push({ kind: 'search_sources', sources });

	// 文本 / 思考 token（源：isThinking/messageTag 分支语义）。
	if (token) {
		if (isThinking) {
			events.push({
				kind: 'thinking',
				text: token,
				rolloutId: typeof resp.rolloutId === 'string' ? resp.rolloutId : undefined,
			});
		} else if (messageTag === 'final') {
			const cleaned = cleanGrokRenderTokens(token, cardCache);
			events.push({ kind: 'text', text: cleaned.text });
			for (const annotation of cleaned.annotations) events.push({ kind: 'annotation', annotation });
		}
	}

	// 图像卡片（源：cardAttachment.jsonData 为 JSON 字符串，经 orjson.loads 解析；
	// 容忍已是对象的实现差异）。
	const card = resp.cardAttachment as Record<string, unknown> | undefined;
	let jsonData: Record<string, unknown> | undefined;
	if (card && card.jsonData != null) {
		if (typeof card.jsonData === 'string') {
			try {
				jsonData = JSON.parse(card.jsonData) as Record<string, unknown>;
			} catch {
				jsonData = undefined;
			}
		} else if (typeof card.jsonData === 'object') {
			jsonData = card.jsonData as Record<string, unknown>;
		}
	}
	const chunk = jsonData?.image_chunk as Record<string, unknown> | undefined;
	if (chunk) {
		const progressRaw = chunk.progress;
		const progress = typeof progressRaw === 'number' ? progressRaw : Number(progressRaw);
		if (Number.isFinite(progress)) {
			events.push({ kind: 'image_progress', progress });
		}
		if (progress === 100 && !chunk.moderated) {
			const imageUrl = typeof chunk.imageUrl === 'string' ? chunk.imageUrl : '';
			// 规范单斜杠拼接（源 _IMAGE_BASE 尾斜杠 + imageUrl 会产生 //，属笔误）。
			if (imageUrl) events.push({ kind: 'image', url: `${_IMAGE_BASE}/${imageUrl.replace(/^\/+/, '')}` });
		}
	}

	// 软停止。
	if (resp.isSoftStop === true || resp.finalMetadata != null) {
		events.push({ kind: 'soft_stop' });
	}

	return events;
}

/**
 * grok:render 卡引用清洗（源：_GROK_RENDER_RE + _render_replace）。
 *
 * 源标签形态：`<grok:render card_id="..." card_type="..." type="...">…</grok:render>`
 * （正文在卡缓存中，标签内文本不消费）：
 * - render_searched_image → 有 link 时 `[![title](thumb)](link)`，否则 `![title](thumb)`
 * - render_generated_image → 空（真实 URL 由 progress=100 帧发出）
 * - render_inline_citation → ` [[n]](url)` 并登记 annotation（连续相同引用去重）
 *
 * card_cache：card_id → 卡片数据（{image:{title,thumbnail,original,link}, url, title}），
 * 由调用方从上游 cardAttachment 帧登记；缺缓存时源实现返回空串。
 */
export interface RenderCard {
	image?: { title?: string; thumbnail?: string; original?: string; link?: string };
	url?: string;
	title?: string;
}

export function cleanGrokRenderTokens(
	token: string,
	cardCache: Map<string, RenderCard> = new Map()
): { text: string; annotations: StreamAnnotation[]; pendingCitations: Array<{ url: string; title: string }> } {
	const annotations: StreamAnnotation[] = [];
	const pendingCitations: Array<{ url: string; title: string }> = [];
	if (!token.includes('<grok:render')) {
		return { text: token, annotations, pendingCitations };
	}

	const citationOrder: string[] = [];
	const citationMap = new Map<string, number>();
	let lastIndex = -1;

	const re = /<grok:render\s+card_id="([^"]+)"\s+card_type="([^"]+)"\s+type="([^"]+)"[^>]*>[\s\S]*?<\/grok:render>/g;

	let text = token.replace(
		re,
		(_match, cardId: string, _cardType: string, renderType: string) => {
		const card = cardCache.get(cardId);
		if (!card) return '';

		if (renderType === 'render_searched_image') {
			const img = card.image ?? {};
			const title = img.title ?? 'image';
			const thumb = img.thumbnail || img.original || '';
			const link = img.link ?? '';
			if (link) return `[![${title}](${thumb})](${link})`;
			return `![${title}](${thumb})`;
		}

		if (renderType === 'render_generated_image') {
			return '';
		}

		if (renderType === 'render_inline_citation') {
			const url = card.url ?? '';
			if (!url) return '';
			let index = citationMap.get(url);
			if (index === undefined) {
				citationOrder.push(url);
				index = citationOrder.length;
				citationMap.set(url, index);
			}
			// 连续相同引用去重。
			if (index === lastIndex) return '';
			lastIndex = index;
			const title = card.title ?? '';
			pendingCitations.push({ url, title: title || url });
			return ` [[${index}]](${url})`;
		}

		return '';
		}
	);

	// 去除引用替换后残留的独占空白行（"\n [[1]](...)" → " [[1]](...)"）。
	if (text.startsWith('\n') && text.includes('[[')) text = text.replace(/^\n+/, '');

	// 从 cleaned 定位 pending citations 的局部位置（游标递进防碰撞；找不到跳过）。
	let searchStart = 0;
	for (const cite of pendingCitations) {
		const needle = ` [[${citationMap.get(cite.url)}]](${cite.url})`;
		const at = text.indexOf(needle, searchStart);
		if (at !== -1) {
			annotations.push({
				url: cite.url,
				text: cite.title,
				startIndex: at,
				endIndex: at + needle.length,
			});
			searchStart = at + needle.length;
		}
	}

	return { text, annotations, pendingCitations };
}

// ---------------------------------------------------------------------------
// 流适配器（有状态，累积 Sources / 文本缓冲）
// ---------------------------------------------------------------------------

export interface ChatStreamAdapter {
	/** 正文卡缓存（render_searched_image / render_inline_citation 的 card_id → 卡片数据），driver 灌入。 */
	readonly cardCache: Map<string, RenderCard>;
}

/** app-chat SSE 流适配器：feed 一帧 JSON，返回 FrameEvent 列表。 */
export class ChatStreamAdapter implements ChatStreamAdapter {
	/** 正文卡缓存（render_searched_image / render_inline_citation 的 card_id → 卡片数据），driver 灌入。 */
	readonly cardCache = new Map<string, RenderCard>();

	private textParts: string[] = [];
	private thinkingParts: string[] = [];
	private readonly sourcesSeen = new Map<string, SearchSource>();
	private readonly annotations: StreamAnnotation[] = [];
	private imageUrls: string[] = [];
	private done = false;

	/** 消费一个 classifyLine 产出的 data 帧。 */
	feed(data: string): FrameEvent[] {
		if (this.done) return [];
		let obj: Record<string, unknown>;
		try {
			obj = JSON.parse(data) as Record<string, unknown>;
		} catch {
			return [];
		}

		const inBandError = streamErrorFromPayload(obj);
		if (inBandError) return [{ kind: 'error', error: inBandError }];

		// 先登记正文卡缓存（cardAttachment.jsonData 为 JSON 字符串），再解析帧，
		// 保证同一帧里的 grok:render 引用可查（源：_handle_card 先于 token 清洗）。
		this.registerCardCache(obj);

		const events = parseFrameEvents(obj, this.cardCache);
		let offset = this.textParts.join('').length;
		for (const event of events) {
			if (event.kind === 'text' && event.text) {
				this.textParts.push(event.text);
				offset += event.text.length;
			} else if (event.kind === 'thinking' && event.text) {
				this.thinkingParts.push(event.text);
			} else if (event.kind === 'search_sources' && event.sources) {
				for (const src of event.sources) {
					if (!this.sourcesSeen.has(src.url)) this.sourcesSeen.set(src.url, src);
				}
			} else if (event.kind === 'annotation' && event.annotation) {
				this.annotations.push({ ...event.annotation, startIndex: offset });
			} else if (event.kind === 'image' && event.url) {
				this.imageUrls.push(event.url);
			} else if (event.kind === 'soft_stop') {
				this.done = true;
			}
		}
		return events;
	}

	/**
	 * 从帧内 cardAttachment 登记正文卡缓存（源：_handle_card 的 _card_cache）。
	 * jsonData 为 JSON 字符串时解析；含 image 或 url 字段的卡片才可被 grok:render 引用。
	 */
	private registerCardCache(obj: Record<string, unknown>): void {
		const result = obj.result as Record<string, unknown> | undefined;
		const resp = (result?.response ?? obj) as Record<string, unknown>;
		const card = resp.cardAttachment as Record<string, unknown> | undefined;
		if (!card || card.jsonData == null) return;
		let data: Record<string, unknown> | undefined;
		if (typeof card.jsonData === 'string') {
			try {
				data = JSON.parse(card.jsonData) as Record<string, unknown>;
			} catch {
				return;
			}
		} else if (typeof card.jsonData === 'object') {
			data = card.jsonData as Record<string, unknown>;
		}
		if (!data) return;
		const cardId = typeof data.id === 'string' ? data.id : '';
		if (!cardId) return;
		if (data.image === undefined && data.url === undefined) return;
		this.cardCache.set(cardId, {
			image: data.image as RenderCard['image'],
			url: typeof data.url === 'string' ? data.url : undefined,
			title: typeof data.title === 'string' ? data.title : undefined,
		});
	}

	/** 累积的正文文本。 */
	get text(): string {
		return this.textParts.join('');
	}

	get thinking(): string {
		return this.thinkingParts.join('');
	}

	get searchSources(): SearchSource[] {
		return Array.from(this.sourcesSeen.values());
	}

	get annotationsOut(): StreamAnnotation[] {
		return this.annotations;
	}

	get images(): string[] {
		return this.imageUrls;
	}
}

// ---------------------------------------------------------------------------
// 思维链精简聚合（源：xai_chat_reasoning.py ReasoningAggregator 的最小语义：
// 按行累积、丢弃空行；详细模式即原文透传，由调用方选择）
// ---------------------------------------------------------------------------

export class ReasoningAggregator {
	private lines: string[] = [];

	feed(thinkingText: string): void {
		if (!thinkingText) return;
		for (const line of thinkingText.split('\n')) {
			const trimmed = line.trim();
			if (trimmed) this.lines.push(trimmed);
		}
	}

	get summary(): string {
		return this.lines.join('\n');
	}
}

// 复用分类器（帧带内错误亦可整体重分类，保持单一入口）。
export function classifyFrame(frame: Record<string, unknown>): ResultCategory {
	return classifyResult(200);
}

// ---------------------------------------------------------------------------
// Sources 段落（源：xai_chat.py references_suffix + chat.py _SOURCES_STRIP_RE）
// ---------------------------------------------------------------------------

/**
 * Sources 标记行。是 markdown link reference definition，渲染器不显示，
 * 供多轮对话剥离锚点精确识别（源注释语义；grok2api 品牌名保留以剥离历史注入文本）。
 */
export const SOURCES_MARKER = '[grok2api-sources]: #';

/**
 * `## Sources` 段落（源：references_suffix）。
 * 标题做 Markdown 链接文本转义（`\` `[` `]`），防止打坏语法；标题缺失退回 URL。
 */
export function referencesSuffix(sources: SearchSource[]): string {
	if (sources.length === 0) return '';
	const lines = ['\n\n## Sources', SOURCES_MARKER];
	for (const item of sources) {
		const rawTitle = item.title || item.url;
		const title = rawTitle.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
		lines.push(`- [${title}](${item.url})`);
	}
	return `${lines.join('\n')}\n`;
}

/**
 * 多轮回传剥离：移除前轮注入的 `## Sources` 段落（源：_SOURCES_STRIP_RE）。
 * 正则与源等价：`(?:^|\r?\n\r?\n)## Sources\r?\n\[grok2api-sources\]: #\r?\n[\s\S]*$`。
 */
export function stripSourcesSuffix(text: string): string {
	if (!text) return text;
	return text.replace(
		/(?:^|\r?\n\r?\n)## Sources\r?\n\[grok2api-sources\]: #\r?\n[\s\S]*$/,
		''
	);
}

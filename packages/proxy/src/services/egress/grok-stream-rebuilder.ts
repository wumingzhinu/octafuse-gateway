/**
 * grok app-chat 上游 SSE → OpenAI 兼容 chat.completion.chunk 流重组。
 * 消费 core ChatStreamAdapter 的 FrameEvent（classifyLine 兼容 data:/裸 JSON），
 * 按 OpenAI SSE 形态产出 `data: {...}\n\n` 与收尾 `data: [DONE]\n\n`。
 */

import {
	ChatStreamAdapter,
	classifyLine,
	referencesSuffix,
	type FrameEvent,
	type SearchSource,
} from '@octafuse/core/grok-reverse';

export interface GrokChunkOptions {
	model: string;
	/** reasoning token 是否以 delta.reasoning_content 透传（详细模式）。 */
	emitReasoning?: boolean;
	/** 结尾附加 `## Sources` 段落（对齐 grok2api references_suffix）。 */
	appendSources?: boolean;
}

const EMPTY_USAGE = {
	prompt_tokens: 0,
	completion_tokens: 0,
	total_tokens: 0,
};

export class GrokOpenAiStreamRebuilder {
	private readonly adapter = new ChatStreamAdapter();
	private readonly encoder = new TextEncoder();
	private readonly chunkId = `chatcmpl-grok-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
	private readonly created = Math.floor(Date.now() / 1000);
	private sequence = 0;
	private finished = false;
	private sawContent = false;
	private sourcesWritten = false;

	constructor(private readonly options: GrokChunkOptions) {}

	/** 流末累积状态（正文 / 信源），供 driver 汇总 usage 与诊断。 */
	get state(): { text: string; sources: SearchSource[] } {
		return { text: this.adapter.text, sources: this.adapter.searchSources };
	}

	/** 消费一行上游 SSE（classifyLine 口径）；返回需写出的 OpenAI SSE 文本（可为空）。 */
	feedLine(line: string): string {
		if (this.finished) return '';
		const classified = classifyLine(line);
		if (classified.kind === 'done') {
			return this.finish(null);
		}
		if (classified.kind !== 'data') return '';

		const events = this.adapter.feed(classified.data);
		const out: string[] = [];
		for (const event of events) out.push(...this.renderEvent(event));
		return out.join('');
	}

	/** 上游流结束（未收到 [DONE]）时的兜底收尾。 */
	finish(error: string | null): string {
		if (this.finished) return '';
		this.finished = true;

		const out: string[] = [];
		// 搜索信源收尾段落（对齐 grok2api references_suffix：final chunk 前追加文本）。
		if (this.options.appendSources !== false) {
			const sources = this.adapter.searchSources;
			if (sources.length > 0 && this.sawContent) {
				out.push(this.chunk(this.formatSources(sources), 'stop'));
				this.sourcesWritten = true;
			}
		}
		if (error) {
			// 带内错误：以 OpenAI 形态发 error 帧后正常终止（对齐 grok2api _safe_sse）。
			out.push(
				`data: ${JSON.stringify({
					id: this.chunkId,
					object: 'chat.completion.chunk',
					created: this.created,
					model: this.options.model,
				 choices: [],
					error: { message: error, type: 'upstream_error' },
				})}\n\n`
			);
		}
		out.push(this.chunk(null, 'stop'));
		out.push('data: [DONE]\n\n');
		return out.join('');
	}

	private renderEvent(event: FrameEvent): string[] {
		switch (event.kind) {
			case 'text': {
				if (!event.text) return [];
				this.sawContent = true;
				return [this.chunk(event.text, null)];
			}
			case 'thinking': {
				if (!this.options.emitReasoning || !event.text) return [];
				// reasoning_content 非 OpenAI 标准字段；对齐主流兼容口径透传。
				return [this.rawChunk({ reasoning_content: event.text }, null)];
			}
			case 'annotation': {
				if (!event.annotation) return [];
				return [
					this.rawChunk(
						{ annotations: [{ type: 'url_citation', url: event.annotation.url, title: event.annotation.text ?? event.annotation.url, start_index: event.annotation.startIndex, end_index: event.annotation.endIndex }] },
						null
					),
				];
			}
			case 'image': {
				if (!event.url) return [];
				// 生成图以 markdown 文本增量输出（对齐 grok2api image_format 默认口径）。
				this.sawContent = true;
				return [this.chunk(`![image](${event.url})`, null)];
			}
			case 'soft_stop':
				return [];
			case 'error': {
				const message = event.error?.message ?? 'Upstream stream error';
				this.finished = true;
				return [
					`data: ${JSON.stringify({
						id: this.chunkId,
						object: 'chat.completion.chunk',
						created: this.created,
						model: this.options.model,
						choices: [],
						error: { message, type: 'upstream_error' },
					})}\n\n`,
					'data: [DONE]\n\n',
				];
			}
			default:
				return [];
		}
	}

	private chunk(content: string | null, finishReason: string | null): string {
		return this.rawChunk(
			{
				content,
				reasoning_content: undefined,
				...(finishReason ? { finish_reason: finishReason } : {}),
			},
			finishReason
		);
	}

	private rawChunk(delta: Record<string, unknown>, finishReason: string | null): string {
		// 清理 undefined 值，保持 JSON 紧凑。
		const cleanDelta: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(delta)) {
			if (v !== undefined) cleanDelta[k] = v;
		}
		const payload = {
			id: this.chunkId,
			object: 'chat.completion.chunk',
			created: this.created,
			model: this.options.model,
			choices: [
				{
					index: 0,
					delta: cleanDelta,
					...(finishReason ? { finish_reason: finishReason } : {}),
				},
			],
		};
		return `data: ${JSON.stringify(payload)}\n\n`;
	}

	/**
	 * `## Sources` 段落：与 grok2api references_suffix 对齐——标记行锚点 +
	 * 标题 Markdown 转义（core referencesSuffix），供多轮剥离与语法安全。
	 */
	private formatSources(sources: SearchSource[]): string {
		return referencesSuffix(sources);
	}

	/** 流末 usage（grok 上游不返回 token usage；口径同 chat 估算：0 + cancelled 标记）。 */
	usageSnapshot(): { input: number; output: number; cancelled: boolean } {
		return {
			input: EMPTY_USAGE.prompt_tokens,
			output: EMPTY_USAGE.completion_tokens,
			cancelled: false,
		};
	}
}

/** 把上游 SSE Response body 重组为 OpenAI SSE 流（含 usagePromise 解析）。 */
export function rebundleGrokStream(
	upstreamBody: ReadableStream<Uint8Array>,
	options: GrokChunkOptions,
	requestSignal?: AbortSignal
): {
	stream: ReadableStream<Uint8Array>;
	usagePromise: Promise<{ inputTokens: number; outputTokens: number; text: string; sources: SearchSource[]; streamError: string | null }>;
} {
	const rebuilder = new GrokOpenAiStreamRebuilder(options);
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let buffer = '';
	let streamError: string | null = null;
	let clientCancelled = false;

	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const writer = writable.getWriter();

	const write = async (text: string) => {
		if (!text) return;
		await writer.write(encoder.encode(text));
	};

	const pump = (async () => {
		const reader = upstreamBody.getReader();
		try {
			for (;;) {
				if (requestSignal?.aborted || clientCancelled) {
					clientCancelled = true;
					break;
				}
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let nl: number;
				while ((nl = buffer.indexOf('\n')) !== -1) {
					const line = buffer.slice(0, nl);
					buffer = buffer.slice(nl + 1);
					await write(rebuilder.feedLine(line));
				}
			}
			const tail = rebuilder.finish(null);
			await write(tail);
		} catch (err) {
			streamError = err instanceof Error ? err.message : String(err);
			await write(rebuilder.finish(streamError));
		} finally {
			try {
				await writer.close();
			} catch {
				// writer 已关闭（客户端断连）时忽略。
			}
		}
	})();

	const usagePromise = pump.then(() => ({
		inputTokens: 0,
		outputTokens: 0,
		text: rebuilder.state.text,
		sources: rebuilder.state.sources,
		streamError,
	}));

	return { stream: readable, usagePromise };
}

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GrokOpenAiStreamRebuilder } from './grok-stream-rebuilder';

/** 上游 app-chat SSE 帧构造。 */
function tokenFrame(token: string, extra: Record<string, unknown> = {}): string {
	return `data: ${JSON.stringify({ result: { response: { token, messageTag: 'final', ...extra } } })}`;
}

function parseChunks(sse: string): Array<Record<string, unknown>> {
	return sse
		.split('\n\n')
		.filter((block) => block.startsWith('data: ') && !block.includes('[DONE]'))
		.map((block) => JSON.parse(block.slice(6)));
}

describe('grok-stream-rebuilder', () => {
	it('rebuilds OpenAI SSE chunks from final tokens and terminates with [DONE]', () => {
		const r = new GrokOpenAiStreamRebuilder({ model: 'grok-4' });
		let out = r.feedLine(tokenFrame('Hello'));
		out += r.feedLine(tokenFrame(' world'));
		out += r.finish(null);

		const chunks = parseChunks(out);
		// 2 个 content chunk + 1 个 finish chunk。
		assert.equal(chunks.length, 3);
		assert.equal((chunks[0].choices as Array<Record<string, unknown>>)[0].delta.content, 'Hello');
		assert.equal((chunks[1].choices as Array<Record<string, unknown>>)[0].delta.content, ' world');
		const finish = (chunks[2].choices as Array<Record<string, unknown>>)[0];
		assert.equal(finish.finish_reason, 'stop');
		assert.equal(chunks[2].model, 'grok-4');
		assert.ok(out.endsWith('data: [DONE]\n\n'));
	});

	it('skips event:/blank/non-JSON lines and honours data: [DONE]', () => {
		const r = new GrokOpenAiStreamRebuilder({ model: 'm' });
		assert.equal(r.feedLine('event: message'), '');
		assert.equal(r.feedLine(' ''), '');
		assert.equal(r.feedLine('noise'), '');
		const done = r.feedLine('data: [DONE]');
		assert.ok(done.includes('data: [DONE]'));
		// done 之后 feedLine 静默。
		assert.equal(r.feedLine(tokenFrame('late')), '');
	});

	it('emits reasoning_content only when emitReasoning enabled', () => {
		const withReasoning = new GrokOpenAiStreamRebuilder({ model: 'm', emitReasoning: true });
		const out1 = withReasoning.feedLine(tokenFrame('hmm', { isThinking: true }));
		const delta1 = (parseChunks(out1)[0].choices as Array<Record<string, unknown>>)[0].delta;
		assert.equal(delta1.reasoning_content, 'hmm');

		const silent = new GrokOpenAiStreamRebuilder({ model: 'm' });
		assert.equal(silent.feedLine(tokenFrame('hmm', { isThinking: true })), '');
	});

	it('appends ## Sources section before finish when search sources present', () => {
		const r = new GrokOpenAiStreamRebuilder({ model: 'm', appendSources: true });
		r.feedLine(tokenFrame('text'));
		r.feedLine(
			`data: ${JSON.stringify({
				result: {
					response: {
						webSearchResults: { results: [{ url: 'https://a.com', title: 'A' }] },
					},
				},
			})}`
		);
		const out = r.finish(null);
		const chunks = parseChunks(out);
		const sourcesChunk = chunks.find((c) =>
			String((c.choices as Array<Record<string, unknown>>)[0]?.delta?.content ?? '').includes('## Sources')
		);
		assert.ok(sourcesChunk, 'sources chunk present');
		assert.ok(String((sourcesChunk!.choices as Array<Record<string, unknown>>)[0].delta.content).includes('[A](https://a.com)'));
	});

	it('does not append Sources when appendSources=false or no content yet', () => {
		const r = new GrokOpenAiStreamRebuilder({ model: 'm', appendSources: false });
		r.feedLine(
			`data: ${JSON.stringify({ result: { response: { webSearchResults: { results: [{ url: 'https://a.com' }] } } } })}`
		);
		const out = r.finish(null);
		assert.ok(!out.includes('## Sources'));

		const r2 = new GrokOpenAiStreamRebuilder({ model: 'm' });
		r2.feedLine(
			`data: ${JSON.stringify({ result: { response: { webSearchResults: { results: [{ url: 'https://a.com' }] } } } })}`
		);
		// 无正文（sawContent=false）→ 不加 Sources 段落。
		assert.ok(!r2.finish(null).includes('## Sources'));
	});

	it('converts in-band stream error into OpenAI error frame + [DONE]', () => {
		const r = new GrokOpenAiStreamRebuilder({ model: 'm' });
		const out = r.feedLine(
			`data: ${JSON.stringify({ error: { code: 8, message: 'Too Many Requests' } })}`
		);
		assert.ok(out.includes('"error"'));
		assert.ok(out.includes('Too Many Requests'));
		assert.ok(out.endsWith('data: [DONE]\n\n'));
		// error 帧后流已终结。
		assert.equal(r.feedLine(tokenFrame('x')), '');
	});

	it('finish(null) after error is a no-op', () => {
		const r = new GrokOpenAiStreamRebuilder({ model: 'm' });
		r.feedLine(`data: ${JSON.stringify({ error: { message: 'boom', code: 1 } })}`);
		assert.equal(r.finish(null), '');
	});

	it('image frames surface as markdown content chunks', () => {
		const r = new GrokOpenAiStreamRebuilder({ model: 'm' });
		const out = r.feedLine(
			`data: ${JSON.stringify({
				result: {
					response: {
						cardAttachment: {
							jsonData: JSON.stringify({
								image_chunk: { progress: 100, moderated: false, imageUrl: 'users/1/img.png' },
							}),
						},
					},
				},
			})}`
		);
		const chunks = parseChunks(out);
		const content = String((chunks[0].choices as Array<Record<string, unknown>>)[0].delta.content);
		assert.ok(content.includes('![image](https://assets.grok.com/users/1/img.png)'));
	});

	it('exposes accumulated state for usage accounting', () => {
		const r = new GrokOpenAiStreamRebuilder({ model: 'm' });
		r.feedLine(tokenFrame('abc'));
		r.finish(null);
		assert.equal(r.state.text, 'abc');
		assert.deepEqual(r.state.sources, []);
	});
});

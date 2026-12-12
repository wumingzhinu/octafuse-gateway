import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { flattenOpenAiMessages } from './grok-message';

describe('grok-message flatten', () => {
	it('joins plain messages as [role]: content paragraphs', () => {
		const out = flattenOpenAiMessages([
			{ role: 'system', content: 'be nice' },
			{ role: 'user', content: 'hello' },
			{ role: 'assistant', content: 'hi there' },
		]);
		assert.equal(out.message, '[system]: be nice\n\n[user]: hello\n\n[assistant]: hi there');
		assert.deepEqual(out.attachments, []);
		assert.equal(out.hasToolCalls, false);
	});

	it('renders tool results with tool_call_id', () => {
		const out = flattenOpenAiMessages([
			{ role: 'tool', tool_call_id: 'call_9', content: '42 degrees' },
		]);
		assert.equal(out.message, '[tool result for call_9]: 42 degrees');
	});

	it('collects image_url / input_audio / file blocks as attachments', () => {
		const out = flattenOpenAiMessages([
			{
				role: 'user',
				content: [
					{ type: 'text', text: 'look at this' },
					{ type: 'image_url', image_url: { url: 'https://x/i.png' } },
					{ type: 'image_url', image_url: 'https://x/direct.png' },
					{ type: 'input_audio', input_audio: { data: 'base64' } },
					{ type: 'file', file: { filename: 'doc.pdf' } },
				],
			},
		]);
		assert.equal(out.message, '[user]: look at this');
		assert.deepEqual(out.attachments, [
			'https://x/i.png',
			'https://x/direct.png',
			'input_audio',
			'doc.pdf',
		]);
	});

	it('flags assistant tool_calls for the (batch-4) XML rebuild hook', () => {
		const out = flattenOpenAiMessages([
			{
				role: 'assistant',
				content: null,
				tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
			},
		]);
		assert.equal(out.hasToolCalls, true);
		assert.ok(out.message.includes('<tool_calls>'));
	});

	it('non-array messages yield empty result', () => {
		const out = flattenOpenAiMessages('not-an-array');
		assert.equal(out.message, '');
		assert.deepEqual(out.attachments, []);
	});

	it('strips a previous-turn ## Sources block from assistant content (R1-04)', () => {
		const injected =
			'the answer\n\n## Sources\n[grok2api-sources]: #\n- [A](https://a.com)\n';
		const out = flattenOpenAiMessages([
			{ role: 'user', content: 'q' },
			{ role: 'assistant', content: injected },
		]);
		assert.equal(out.message, '[user]: q\n\n[assistant]: the answer');
		// 无标记行的普通文本不受影响。
		const plain = flattenOpenAiMessages([
			{ role: 'assistant', content: 'plain text with ## Sources mention inline' },
		]);
		assert.equal(plain.message, '[assistant]: plain text with ## Sources mention inline');
	});
});

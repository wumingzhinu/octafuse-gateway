import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	buildConsolePayload,
	classifyConsoleLine,
	ConsoleStreamAdapter,
	CONSOLE_MODELS,
} from './console-payload';
import {
	buildResetMessage,
	buildRequestMessage,
	parseImageUrl,
	parseJsonFrame,
} from './image-payload';

describe('grok-reverse buildConsolePayload', () => {
	it('maps model names through CONSOLE_MODELS and sets Responses defaults', () => {
		const payload = buildConsolePayload({
			messages: [{ role: 'user', content: 'hi' }],
			model: 'grok-4.3-console',
		});
		assert.equal(payload.model, 'grok-4.3');
		assert.equal(payload.max_output_tokens, 1_000_000);
		assert.equal(payload.temperature, 0.7);
		assert.equal(payload.top_p, 0.95);
		assert.equal(payload.store, false);
		assert.deepEqual(payload.include, ['reasoning.encrypted_content']);
		assert.equal(payload.stream, true);
		assert.deepEqual(payload.tools, [
			{ type: 'web_search', enable_image_understanding: true },
			{ type: 'x_search', enable_video_understanding: true },
		]);
		assert.equal(payload.tool_choice, 'auto');
		// grok-4.3 属于 reasoning 模型集。
		assert.deepEqual(payload.reasoning, { effort: 'medium' });
	});

	it('converts message roles and content blocks to input items', () => {
		const payload = buildConsolePayload({
			messages: [
				{ role: 'system', content: 'be nice' },
				{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'https://i/x.png' } }] },
				{ role: 'assistant', content: 'done' },
			],
			model: 'grok-4.3-console',
		});
		const input = payload.input as Array<Record<string, unknown>>;
		assert.equal(input.length, 3);
		assert.equal(input[0].role, 'system');
		assert.deepEqual(input[0].content, [{ type: 'input_text', text: 'be nice' }]);
		assert.deepEqual(input[1].content, [
			{ type: 'input_text', text: 'look' },
			{ type: 'input_image', image_url: 'https://i/x.png' },
		]);
		assert.equal(input[2].role, 'assistant');
	});

	it('model suffix pins reasoning effort above user value', () => {
		const payload = buildConsolePayload({
			messages: [{ role: 'user', content: 'x' }],
			model: 'grok-4.3-high',
			reasoningEffort: 'low',
		});
		assert.deepEqual(payload.reasoning, { effort: 'high' });
	});

	it('user effort flows through EFFORT_MAP when no fixed suffix', () => {
		const payload = buildConsolePayload({
			messages: [{ role: 'user', content: 'x' }],
			model: 'grok-4.3-console',
			reasoningEffort: 'minimal',
		});
		assert.deepEqual(payload.reasoning, { effort: 'low' });
	});

	it('grok-4.20 series omits reasoning field but keeps search tools', () => {
		const payload = buildConsolePayload({
			messages: [{ role: 'user', content: 'x' }],
			model: 'grok-4.20-0309-console',
		});
		assert.equal(payload.model, 'grok-4.20-0309');
		assert.ok(!('reasoning' in payload));
		assert.deepEqual(payload.tools, [
			{ type: 'web_search', enable_image_understanding: true },
			{ type: 'x_search', enable_video_understanding: true },
		]);
	});

	it('multi-agent and build models get special max_output_tokens', () => {
		const multi = buildConsolePayload({
			messages: [{ role: 'user', content: 'x' }],
			model: 'grok-4.20-multi-agent-console',
		});
		assert.equal(multi.model, 'grok-4.20-multi-agent-0309');
		assert.equal(multi.max_output_tokens, 2_000_000);
		assert.deepEqual(multi.reasoning, { effort: 'medium' });

		const build = buildConsolePayload({
			messages: [{ role: 'user', content: 'x' }],
			model: 'grok-build-console',
		});
		assert.equal(build.max_output_tokens, 256_000);
		assert.equal(build.model, 'grok-build-0.1');
		assert.ok(!('reasoning' in build));
	});

	it('unknown models pass through without tools/reasoning', () => {
		const payload = buildConsolePayload({
			messages: [{ role: 'user', content: 'x' }],
			model: 'some-other-model',
		});
		assert.equal(payload.model, 'some-other-model');
		assert.ok(!('reasoning' in payload));
		assert.ok(!('tools' in payload));
		assert.ok(CONSOLE_MODELS['grok-4.3-console'] === 'grok-4.3');
	});
});

describe('grok-reverse console SSE', () => {
	it('classifyConsoleLine parses two-line SSE format', () => {
		assert.deepEqual(classifyConsoleLine('event: response.output_text.delta'), {
			kind: 'event',
			value: 'response.output_text.delta',
		});
		assert.deepEqual(classifyConsoleLine('data: {"delta":"x"}'), { kind: 'data', value: '{"delta":"x"}' });
		assert.deepEqual(classifyConsoleLine('data: [DONE]'), { kind: 'done', value: '' });
		assert.deepEqual(classifyConsoleLine(''), { kind: 'skip', value: '' });
		assert.deepEqual(classifyConsoleLine('raw {json}'), { kind: 'skip', value: '' });
	});

	it('ConsoleStreamAdapter only consumes delta and completed', () => {
		const adapter = new ConsoleStreamAdapter();
		assert.deepEqual(adapter.feed('response.created', '{"type":"response.created"}'), []);
		assert.deepEqual(adapter.feed('response.output_text.delta', '{"delta":"he"}'), ['he']);
		assert.deepEqual(adapter.feed('response.output_text.delta', '{"delta":"llo"}'), ['llo']);
		assert.equal(adapter.fullText, 'hello');
		assert.deepEqual(adapter.feed('response.completed', '{"response":{"usage":{"input_tokens":3}}}'), []);
		assert.deepEqual(adapter.usage, { input_tokens: 3 });
		// done 后不再产出。
		assert.deepEqual(adapter.feed('response.output_text.delta', '{"delta":"x"}'), []);
	});

	it('error event terminates with message', () => {
		const adapter = new ConsoleStreamAdapter();
		adapter.feed('error', '{"message":"quota exhausted"}');
		assert.equal(adapter.error, 'quota exhausted');
		assert.equal(adapter.fullText, '');
	});
});

describe('grok-reverse imagine WS protocol', () => {
	it('reset message has the conversation.item.create envelope', () => {
		const msg = buildResetMessage(1234);
		assert.equal(msg.type, 'conversation.item.create');
		assert.equal(msg.timestamp, 1234);
		assert.deepEqual(msg.item, { type: 'message', content: [{ type: 'reset' }] });
	});

	it('request message carries full properties block', () => {
		const msg = buildRequestMessage({ requestId: 'r1', prompt: 'a cat', nowMs: 99 }) as {
			item: { content: Array<Record<string, unknown>> };
		};
		const content = msg.item.content[0];
		assert.equal(content.requestId, 'r1');
		assert.equal(content.text, 'a cat');
		assert.equal(content.type, 'input_text');
		assert.deepEqual(content.properties, {
			section_count: 0,
			is_kids_mode: false,
			enable_nsfw: true,
			skip_upsampler: false,
			enable_side_by_side: true,
			is_initial: false,
			aspect_ratio: '2:3',
			enable_pro: false,
		});
	});

	it('parseImageUrl extracts id and ext, falls back for others', () => {
		assert.deepEqual(parseImageUrl('https://x.example.com/images/abc-123.PNG'), {
			imageId: 'abc-123',
			ext: 'png',
		});
		const fallback = parseImageUrl('https://x.example.com/whatever');
		assert.equal(fallback.ext, 'jpg');
		assert.ok(/^[a-f0-9]{32}$/.test(fallback.imageId));
	});

	it('parseJsonFrame normalizes start_stage/completed and rejects others', () => {
		assert.equal(parseJsonFrame({ current_status: 'other' }), null);
		assert.equal(parseJsonFrame({ current_status: 'completed' }), null);
		const frame = parseJsonFrame({
			current_status: 'completed',
			image_id: 'img-1',
			order: 2,
			width: 1024,
			height: 1536,
			moderated: true,
			r_rated: true,
		});
		assert.deepEqual(frame, {
			status: 'completed',
			imageId: 'img-1',
			order: 2,
			width: 1024,
			height: 1536,
			moderated: true,
			rRated: true,
		});
		// job_id fallback for start_stage。
		const start = parseJsonFrame({ current_status: 'start_stage', job_id: 'job-9' });
		assert.equal(start?.imageId, 'job-9');
		assert.equal(start?.status, 'start_stage');
	});
});

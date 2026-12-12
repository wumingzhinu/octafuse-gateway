import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	buildChatPayload,
	classifyLine,
	streamErrorFromPayload,
	parseFrameEvents,
	cleanGrokRenderTokens,
	ChatStreamAdapter,
	ReasoningAggregator,
	searchSourceUrl,
} from './chat-payload';
import { ModeId } from './model-spec';

describe('grok-reverse buildChatPayload', () => {
	it('emits the full app-chat payload with defaults', () => {
		const payload = buildChatPayload({ message: 'hello', modeId: ModeId.FAST });
		assert.equal(payload.message, 'hello');
		assert.equal(payload.modeId, 'fast');
		assert.equal(payload.enableImageGeneration, true);
		assert.equal(payload.enableImageStreaming, true);
		assert.equal(payload.imageGenerationCount, 2);
		assert.equal(payload.sendFinalMetadata, true);
		assert.equal(payload.temporary, true);
		assert.equal(payload.disableMemory, true);
		assert.deepEqual(payload.collectionIds, []);
		assert.deepEqual(payload.connectors, []);
		assert.deepEqual(payload.fileAttachments, []);
		assert.deepEqual(payload.deviceEnvInfo, {
			darkModeEnabled: false,
			devicePixelRatio: 2,
			screenHeight: 1329,
			screenWidth: 2056,
			viewportHeight: 1083,
			viewportWidth: 2056,
		});
		assert.deepEqual(payload.toolOverrides, {
			gmailSearch: false,
			googleCalendarSearch: false,
			outlookSearch: false,
			outlookCalendarSearch: false,
			googleDriveSearch: false,
		});
		assert.ok(!('customPersonality' in payload));
	});

	it('honors memory/temporary flags, custom personality and overrides', () => {
		const payload = buildChatPayload({
			message: 'm',
			modeId: ModeId.GROK_4_3,
			fileAttachments: ['a1', 'a2'],
			memoryEnabled: true,
			temporary: false,
			customInstruction: '  be terse  ',
			modelConfigOverride: { modelName: 'grok-4' },
			requestOverrides: { forceConcise: true, dropped: null },
		});
		assert.equal(payload.modeId, 'grok-420-computer-use-sa');
		assert.equal(payload.disableMemory, false);
		assert.equal(payload.temporary, false);
		assert.equal(payload.customPersonality, 'be terse');
		assert.deepEqual(payload.fileAttachments, ['a1', 'a2']);
		assert.deepEqual((payload.responseMetadata as Record<string, unknown>).modelConfigOverride, {
			modelName: 'grok-4',
		});
		assert.equal(payload.forceConcise, true);
		assert.ok(!('dropped' in payload));
	});
});

describe('grok-reverse classifyLine', () => {
	it('handles data: prefix, [DONE], event: lines and bare JSON', () => {
		assert.deepEqual(classifyLine('data: {"a":1}'), { kind: 'data', data: '{"a":1}' });
		assert.deepEqual(classifyLine('data: [DONE]'), { kind: 'done', data: '' });
		assert.deepEqual(classifyLine('event: message'), { kind: 'skip', data: '' });
		assert.deepEqual(classifyLine('{"a":1}'), { kind: 'data', data: '{"a":1}' });
		assert.deepEqual(classifyLine(''), { kind: 'skip', data: '' });
		assert.deepEqual(classifyLine('  '), { kind: 'skip', data: '' });
		assert.deepEqual(classifyLine('noise'), { kind: 'skip', data: '' });
	});

	it('accepts Uint8Array frames', () => {
		const bytes = new TextEncoder().encode('data: {"a":2}');
		assert.deepEqual(classifyLine(bytes), { kind: 'data', data: '{"a":2}' });
	});
});

describe('grok-reverse streamErrorFromPayload', () => {
	it('maps code=8 and rate-limit text to 429', () => {
		assert.equal(streamErrorFromPayload({ error: { code: 8, message: 'x' } })?.status, 429);
		assert.equal(
			streamErrorFromPayload({ error: { message: 'Too Many Requests' } })?.status,
			429
		);
		assert.equal(
			streamErrorFromPayload({ error: { message: 'rate limit exceeded' } })?.status,
			429
		);
	});

	it('maps other in-band errors to 502 and truncates body to 400 chars', () => {
		const err = streamErrorFromPayload({ error: { message: 'boom', code: 1 } });
		assert.equal(err?.status, 502);
		assert.equal(err?.message, 'Upstream stream error: boom');
		const big = streamErrorFromPayload({ error: { message: 'x'.repeat(500) } });
		assert.ok((big?.body.length ?? 0) <= 400);
	});

	it('returns null for non-error frames and error.error fallback', () => {
		assert.equal(streamErrorFromPayload({ result: {} }), null);
		assert.equal(
			streamErrorFromPayload({ error: { error: 'nested', code: 3 } })?.message,
			'Upstream stream error: nested'
		);
	});
});

describe('grok-reverse grok:render cleaning', () => {
	const cardCache = new Map([
		['c1', { image: { title: 'Pic', thumbnail: 'https://t/1.png', link: 'https://t/1-full.png' } }],
		['c1b', { image: { title: 'NoLink', original: 'https://t/2.png' } }],
		['c3', { url: 'https://c/1', title: 'Source A' }],
	]);

	it('replaces searched image cards with markdown (link and no-link forms)', () => {
		const token =
			'before <grok:render card_id="c1" card_type="search" type="render_searched_image">raw</grok:render> mid ' +
			'<grok:render card_id="c1b" card_type="search" type="render_searched_image">raw</grok:render> after';
		const out = cleanGrokRenderTokens(token, cardCache);
		assert.equal(out.text, 'before [![Pic](https://t/1.png)](https://t/1-full.png) mid ![NoLink](https://t/2.png) after');
	});

	it('drops generated image cards and uncached card ids', () => {
		const token =
			'a <grok:render card_id="c2" card_type="gen" type="render_generated_image">x</grok:render> b ' +
			'<grok:render card_id="missing" card_type="x" type="render_searched_image">y</grok:render> c';
		const out = cleanGrokRenderTokens(token, cardCache);
		assert.equal(out.text, 'a  b  c');
	});

	it('turns inline citations into [[n]](url) and registers annotations', () => {
		const token =
			'text <grok:render card_id="c3" card_type="cite" type="render_inline_citation">3</grok:render> more';
		const out = cleanGrokRenderTokens(token, cardCache);
		assert.equal(out.text, 'text  [[1]](https://c/1) more');
		assert.equal(out.annotations.length, 1);
		assert.equal(out.annotations[0].url, 'https://c/1');
		assert.equal(out.annotations[0].text, 'Source A');
	});

	it('dedupes consecutive identical citations', () => {
		const token =
			'<grok:render card_id="c3" card_type="cite" type="render_inline_citation">3</grok:render>' +
			' <grok:render card_id="c3" card_type="cite" type="render_inline_citation">3</grok:render>';
		const out = cleanGrokRenderTokens(token, cardCache);
		assert.equal(out.text, ' [[1]](https://c/1) ');
		assert.equal(out.annotations.length, 1);
	});
});

describe('grok-reverse parseFrameEvents', () => {
	it('emits text only for final non-thinking tokens', () => {
		const events = parseFrameEvents({
			result: {
				response: { token: 'hi', isThinking: false, messageTag: 'final' },
			},
		});
		assert.deepEqual(events, [{ kind: 'text', text: 'hi' }]);

		// 非 final 标签的 token 不发 text 事件（源行为）。
		assert.deepEqual(
			parseFrameEvents({ result: { response: { token: 'hi', messageTag: 'answer' } } }),
			[]
		);

		const thinking = parseFrameEvents({
			result: { response: { token: 'hm', isThinking: true, messageTag: 'final', rolloutId: 'r1' } },
		});
		assert.equal(thinking[0].kind, 'thinking');
		assert.equal(thinking[0].text, 'hm');
		assert.equal(thinking[0].rolloutId, 'r1');
	});

	it('emits image_progress each frame and image url at 100% (skipping moderated)', () => {
		const progress = parseFrameEvents({
			result: {
				response: {
					cardAttachment: { jsonData: JSON.stringify({ image_chunk: { progress: 40 } }) },
				},
			},
		});
		assert.deepEqual(progress, [{ kind: 'image_progress', progress: 40 }]);

		const done = parseFrameEvents({
			result: {
				response: {
					cardAttachment: {
						jsonData: JSON.stringify({
							image_chunk: { progress: 100, moderated: false, imageUrl: 'users/1/img.png' },
						}),
					},
				},
			},
		});
		// 源语义：progress 帧先发 image_progress，100% 再发 image。
		assert.deepEqual(done, [
			{ kind: 'image_progress', progress: 100 },
			{ kind: 'image', url: 'https://assets.grok.com/users/1/img.png' },
		]);

		const moderated = parseFrameEvents({
			result: {
				response: {
					cardAttachment: {
						jsonData: JSON.stringify({
							image_chunk: { progress: 100, moderated: true, imageUrl: 'users/1/img.png' },
						}),
					},
				},
			},
		});
		assert.deepEqual(moderated, [{ kind: 'image_progress', progress: 100 }]);

		// 损坏的 jsonData 字符串静默忽略（源 orjson.loads 异常 → return []）。
		assert.deepEqual(
			parseFrameEvents({ result: { response: { cardAttachment: { jsonData: '{bad' } } } }),
			[]
		);
	});

	it('emits soft_stop on isSoftStop or finalMetadata', () => {
		assert.deepEqual(
			parseFrameEvents({ result: { response: { isSoftStop: true } } }),
			[{ kind: 'soft_stop' }]
		);
		assert.deepEqual(
			parseFrameEvents({ result: { response: { finalMetadata: { a: 1 } } } }),
			[{ kind: 'soft_stop' }]
		);
	});

	it('accumulates web/x search sources into a search_sources event', () => {
		const events = parseFrameEvents({
			result: {
				response: {
					webSearchResults: { results: [{ url: 'https://a.com', title: 'A' }] },
					xSearchResults: {
						results: [{ username: 'user1', postId: '123' }, { url: searchSourceUrl('u', '1') }],
					},
				},
			},
		});
		const ev = events.find((e) => e.kind === 'search_sources');
		assert.ok(ev);
		assert.equal(ev.sources?.some((s) => s.url === 'https://a.com'), true);
		assert.equal(searchSourceUrl('user1', '123'), 'https://x.com/user1/status/123');
	});
});

describe('grok-reverse ChatStreamAdapter', () => {
	it('accumulates text, dedupes sources and stops after soft_stop', () => {
		const adapter = new ChatStreamAdapter();
		adapter.feed(
			JSON.stringify({
				result: {
					response: {
						token: 'he',
						messageTag: 'final',
						webSearchResults: { results: [{ url: 'https://a.com' }] },
					},
				},
			})
		);
		adapter.feed(
			JSON.stringify({
				result: {
					response: {
						token: 'llo',
						messageTag: 'final',
						webSearchResults: { results: [{ url: 'https://a.com' }, { url: 'https://b.com' }] },
					},
				},
			})
		);
		assert.equal(adapter.text, 'hello');
		assert.equal(adapter.searchSources.length, 2);

		adapter.feed(JSON.stringify({ result: { response: { isSoftStop: true } } }));
		// done 之后 feed 不再产出。
		assert.deepEqual(adapter.feed(JSON.stringify({ result: { response: { token: 'x' } } })), []);
		assert.equal(adapter.text, 'hello');
	});

	it('surfaces in-band errors as error events', () => {
		const adapter = new ChatStreamAdapter();
		const events = adapter.feed(JSON.stringify({ error: { code: 8, message: 'slow down' } }));
		assert.equal(events[0].kind, 'error');
		assert.equal(events[0].error?.status, 429);
	});
});

describe('grok-reverse ReasoningAggregator', () => {
	it('collapses blank lines into a summary', () => {
		const agg = new ReasoningAggregator();
		agg.feed('line1\n\n');
		agg.feed('  line2  \nline3');
		assert.equal(agg.summary, 'line1\nline2\nline3');
	});
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	xSearchResultToSource,
	searchSourceUrl,
	referencesSuffix,
	stripSourcesSuffix,
	SOURCES_MARKER,
	parseFrameEvents,
} from './chat-payload';

describe('grok-reverse X search sources (R1-03)', () => {
	it('builds x.com/status url and 𝕏/@username title from postId+username', () => {
		const src = xSearchResultToSource({ postId: '123', username: 'xai', text: 'hello world' });
		assert.equal(src?.url, 'https://x.com/xai/status/123');
		assert.equal(src?.title, '𝕏/@xai: hello world');
		assert.equal(src?.type, 'x_post');
	});

	it('normalizes whitespace and truncates text over 50 chars with ellipsis', () => {
		const src = xSearchResultToSource({
			postId: '1',
			username: 'u',
			text: '  lots   of\n\twhitespace  '.padEnd(80, ' x'),
		});
		assert.ok(src?.title?.startsWith('𝕏/@u: '));
		const body = src!.title!.slice('𝕏/@u: '.length);
		assert.equal(body.length, 53); // 50 chars + '...'
		assert.ok(body.endsWith('...'));
		assert.ok(!body.includes('\n'));
	});

	it('falls back to bare 𝕏/@username when text is empty/missing', () => {
		assert.equal(xSearchResultToSource({ postId: '1', username: 'u' })?.title, '𝕏/@u');
		assert.equal(xSearchResultToSource({ postId: '1', username: 'u', text: '   ' })?.title, '𝕏/@u');
	});

	it('skips items missing postId or username', () => {
		assert.equal(xSearchResultToSource({ username: 'u' }), null);
		assert.equal(xSearchResultToSource({ postId: '1' }), null);
		assert.equal(xSearchResultToSource({}), null);
	});

	it('searchSourceUrl matches source construction', () => {
		assert.equal(searchSourceUrl('elonmusk', '99'), 'https://x.com/elonmusk/status/99');
	});

	it('parseFrameEvents routes xSearchResults through the X builder', () => {
		const events = parseFrameEvents({
			result: {
				response: {
					xSearchResults: {
						results: [
							{ postId: '7', username: 'grok', text: 'news' },
							{ username: 'missing-post' },
						],
					},
					webSearchResults: { results: [{ url: 'https://a.com', title: 'A' }] },
				},
			},
		});
		const ev = events.find((e) => e.kind === 'search_sources');
		assert.ok(ev);
		assert.deepEqual(ev.sources, [
			{ url: 'https://a.com', title: 'A', type: 'web' },
			{ url: 'https://x.com/grok/status/7', title: '𝕏/@grok: news', type: 'x_post' },
		]);
	});
});

describe('grok-reverse Sources suffix (R1-04)', () => {
	it('referencesSuffix emits marker anchor and escaped titles', () => {
		const out = referencesSuffix([
			{ url: 'https://a.com', title: 'A [beta]\\c', type: 'web' },
			{ url: 'https://b.com', type: 'web' },
		]);
		assert.ok(out.startsWith('\n\n## Sources\n'));
		assert.ok(out.includes(SOURCES_MARKER));
		// 标题转义：[ ] \ 均被反斜杠保护；无标题退回 URL。
		assert.ok(out.includes('- [A \\[beta\\]\\\\c](https://a.com)'));
		assert.ok(out.includes('- [https://b.com](https://b.com)'));
		assert.ok(out.endsWith('\n'));
	});

	it('referencesSuffix returns empty string for no sources', () => {
		assert.equal(referencesSuffix([]), '');
	});

	it('stripSourcesSuffix removes an injected Sources block (source regex equivalent)', () => {
		const injected =
			'answer text\n\n## Sources\n[grok2api-sources]: #\n- [A](https://a.com)\n- [B](https://b.com)\n';
		assert.equal(stripSourcesSuffix(injected), 'answer text');

		// 行首形态（无前导空行）。
		assert.equal(
			stripSourcesSuffix('## Sources\n[grok2api-sources]: #\n- [A](https://a.com)\n'),
			''
		);

		// 无标记行 / 普通文本不受影响。
		const plain = 'no sources here\n\n## Sources heading without marker\n- x';
		assert.equal(stripSourcesSuffix(plain), plain);
		assert.equal(stripSourcesSuffix(''), '');
	});

	it('round-trips: suffix then strip restores original text', () => {
		const original = 'the answer';
		const sources = [{ url: 'https://a.com', title: 'A' }];
		const withSources = original + referencesSuffix(sources);
		assert.equal(stripSourcesSuffix(withSources), original);
	});
});

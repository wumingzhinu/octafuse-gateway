import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	Capability,
	ModeId,
	Tier,
	poolCandidates,
	poolName,
	poolId,
	isChat,
	isImage,
	isImageEdit,
	isVideo,
	isVoice,
	isConsoleChat,
	modeIdToApiStr,
	type ModelSpec,
} from './model-spec';
import { buildPlan } from './planner';
import { CHAT, WS_IMAGINE, MEDIA_POST } from './endpoint-table';

function spec(partial: Partial<ModelSpec>): ModelSpec {
	return {
		modelName: 'grok-test',
		modeId: ModeId.AUTO,
		tier: Tier.BASIC,
		capability: Capability.CHAT,
		enabled: true,
		publicName: 'Grok Test',
		...partial,
	};
}

describe('grok-reverse model-spec', () => {
	it('modeIdToApiStr maps modes with the grok-4.3 override', () => {
		assert.equal(modeIdToApiStr(ModeId.AUTO), 'auto');
		assert.equal(modeIdToApiStr(ModeId.FAST), 'fast');
		assert.equal(modeIdToApiStr(ModeId.EXPERT), 'expert');
		assert.equal(modeIdToApiStr(ModeId.HEAVY), 'heavy');
		assert.equal(modeIdToApiStr(ModeId.GROK_4_3), 'grok-420-computer-use-sa');
	});

	it('poolCandidates default order (preferBest=false)', () => {
		assert.deepEqual(poolCandidates(spec({ tier: Tier.BASIC })), [0, 1, 2]);
		assert.deepEqual(poolCandidates(spec({ tier: Tier.SUPER })), [1, 2]);
		assert.deepEqual(poolCandidates(spec({ tier: Tier.HEAVY })), [2]);
	});

	it('poolCandidates reversed under preferBest (hard priority)', () => {
		assert.deepEqual(poolCandidates(spec({ tier: Tier.BASIC, preferBest: true })), [2, 1, 0]);
		assert.deepEqual(poolCandidates(spec({ tier: Tier.SUPER, preferBest: true })), [2, 1]);
		assert.deepEqual(poolCandidates(spec({ tier: Tier.HEAVY, preferBest: true })), [2]);
	});

	it('capability predicates use bitmask', () => {
		assert.equal(isChat(spec({ capability: Capability.CHAT })), true);
		assert.equal(isChat(spec({ capability: Capability.IMAGE })), false);
		assert.equal(isImage(spec({ capability: Capability.IMAGE })), true);
		assert.equal(isImageEdit(spec({ capability: Capability.IMAGE_EDIT })), true);
		assert.equal(isVideo(spec({ capability: Capability.VIDEO })), true);
		assert.equal(isVoice(spec({ capability: Capability.VOICE })), true);
		assert.equal(isConsoleChat(spec({ capability: Capability.CONSOLE_CHAT })), true);
		// 多能力位共存。
		assert.equal(isChat(spec({ capability: Capability.CHAT | Capability.ASSET })), true);
	});

	it('poolName / poolId', () => {
		assert.equal(poolName(spec({ tier: Tier.BASIC })), 'basic');
		assert.equal(poolName(spec({ tier: Tier.SUPER })), 'super');
		assert.equal(poolName(spec({ tier: Tier.HEAVY })), 'heavy');
		assert.equal(poolId(spec({ tier: Tier.SUPER })), 1);
	});
});

describe('grok-reverse planner', () => {
	it('chat capability → CHAT endpoint over http_sse with 120s timeout', () => {
		const plan = buildPlan(spec({ capability: Capability.CHAT }));
		assert.equal(plan.endpoint, CHAT);
		assert.equal(plan.transportKind, 'http_sse');
		assert.equal(plan.timeoutS, 120);
		assert.equal(plan.contentType, 'application/json');
		assert.deepEqual(plan.poolCandidates, [0, 1, 2]);
		assert.equal(plan.modeId, ModeId.AUTO);
		assert.equal(plan.origin, 'https://grok.com');
		assert.equal(plan.referer, 'https://grok.com/');
	});

	it('image capability → WS_IMAGINE over websocket with 300s timeout', () => {
		const plan = buildPlan(spec({ capability: Capability.IMAGE }));
		assert.equal(plan.endpoint, WS_IMAGINE);
		assert.equal(plan.transportKind, 'websocket');
		assert.equal(plan.timeoutS, 300);
	});

	it('image_edit → CHAT endpoint over http_sse', () => {
		const plan = buildPlan(spec({ capability: Capability.IMAGE_EDIT }));
		assert.equal(plan.endpoint, CHAT);
		assert.equal(plan.transportKind, 'http_sse');
	});

	it('video capability → MEDIA_POST over http_json with 30s timeout', () => {
		const plan = buildPlan(spec({ capability: Capability.VIDEO }));
		assert.equal(plan.endpoint, MEDIA_POST);
		assert.equal(plan.transportKind, 'http_json');
		assert.equal(plan.timeoutS, 30);
	});

	it('falls back to chat for unknown capability', () => {
		const plan = buildPlan(spec({ capability: 0 }));
		assert.equal(plan.endpoint, CHAT);
		assert.equal(plan.transportKind, 'http_sse');
	});

	it('carries modeId and reversed pool candidates through', () => {
		const plan = buildPlan(
			spec({ modeId: ModeId.GROK_4_3, tier: Tier.SUPER, preferBest: true })
		);
		assert.equal(plan.modeId, ModeId.GROK_4_3);
		assert.deepEqual(plan.poolCandidates, [2, 1]);
	});
});

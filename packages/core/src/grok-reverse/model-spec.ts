/**
 * ModelSpec / ModeId / Tier / Capability
 * —— 移植自 grok2api app/control/model/{spec.py,enums.py}。
 */

/** 上游 modeId 参数值（源：ModeId IntEnum，整数值稳定，用作数组下标）。 */
export const ModeId = {
	AUTO: 0,
	FAST: 1,
	EXPERT: 2,
	HEAVY: 3,
	GROK_4_3: 4,
	CONSOLE: 5,
} as const;
export type ModeIdValue = (typeof ModeId)[keyof typeof ModeId];

/** modeId → 上游 API 字符串（源：ModeId.to_api_str）。 */
export function modeIdToApiStr(modeId: number): string {
	if (modeId === ModeId.GROK_4_3) return 'grok-420-computer-use-sa';
	switch (modeId) {
		case ModeId.AUTO:
			return 'auto';
		case ModeId.FAST:
			return 'fast';
		case ModeId.EXPERT:
			return 'expert';
		case ModeId.HEAVY:
			return 'heavy';
		case ModeId.CONSOLE:
			return 'console';
		default:
			return 'auto';
	}
}

/** 账号池档位（源：Tier IntEnum）。 */
export const Tier = {
	BASIC: 0,
	SUPER: 1,
	HEAVY: 2,
} as const;
export type TierValue = (typeof Tier)[keyof typeof Tier];

export const POOL_ID_TO_STR: Record<number, string> = {
	[Tier.BASIC]: 'basic',
	[Tier.SUPER]: 'super',
	[Tier.HEAVY]: 'heavy',
};

/** 能力位掩码（源：Capability IntFlag）。 */
export const Capability = {
	CHAT: 1,
	IMAGE: 2,
	IMAGE_EDIT: 4,
	VIDEO: 8,
	VOICE: 16,
	ASSET: 32,
	CONSOLE_CHAT: 64,
} as const;
export type CapabilityFlags = number;

/** 单个模型变体的不可变描述（源：ModelSpec frozen dataclass）。 */
export interface ModelSpec {
	/** API 请求里的公开模型名。 */
	modelName: string;
	modeId: ModeIdValue;
	tier: TierValue;
	capability: CapabilityFlags;
	enabled: boolean;
	publicName: string;
	/** true 时反序池优先级（高池先试，硬优先）。 */
	preferBest?: boolean;
}

export function hasCapability(spec: ModelSpec, flag: number): boolean {
	return (spec.capability & flag) !== 0;
}

export function isChat(spec: ModelSpec): boolean {
	return hasCapability(spec, Capability.CHAT);
}
export function isImage(spec: ModelSpec): boolean {
	return hasCapability(spec, Capability.IMAGE);
}
export function isImageEdit(spec: ModelSpec): boolean {
	return hasCapability(spec, Capability.IMAGE_EDIT);
}
export function isVideo(spec: ModelSpec): boolean {
	return hasCapability(spec, Capability.VIDEO);
}
export function isVoice(spec: ModelSpec): boolean {
	return hasCapability(spec, Capability.VOICE);
}
export function isConsoleChat(spec: ModelSpec): boolean {
	return hasCapability(spec, Capability.CONSOLE_CHAT);
}

/** 规范池名（源：ModelSpec.pool_name）。 */
export function poolName(spec: ModelSpec): string {
	if (spec.tier === Tier.SUPER) return 'super';
	if (spec.tier === Tier.HEAVY) return 'heavy';
	return 'basic';
}

/** 数据面账号表的整数池 ID（源：ModelSpec.pool_id）。 */
export function poolId(spec: ModelSpec): number {
	return spec.tier;
}

/**
 * 按优先级排序的候选池 ID（源：ModelSpec.pool_candidates）。
 *
 * preferBest=false（默认）：
 *   BASIC → [basic, super, heavy]；SUPER → [super, heavy]；HEAVY → [heavy]
 * preferBest=true（硬优先反序）：
 *   BASIC → [heavy, super, basic]；SUPER → [heavy, super]；HEAVY → [heavy]
 */
export function poolCandidates(spec: ModelSpec): number[] {
	if (spec.preferBest) {
		if (spec.tier === Tier.HEAVY) return [Tier.HEAVY];
		if (spec.tier === Tier.SUPER) return [Tier.HEAVY, Tier.SUPER];
		return [Tier.HEAVY, Tier.SUPER, Tier.BASIC];
	}
	if (spec.tier === Tier.BASIC) return [Tier.BASIC, Tier.SUPER, Tier.HEAVY];
	if (spec.tier === Tier.SUPER) return [Tier.SUPER, Tier.HEAVY];
	return [Tier.HEAVY];
}

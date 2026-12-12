/**
 * 账号运行时表 + 目录（quota / random 双策略）
 * —— 移植自 grok2api：
 *   app/dataplane/account/{table.py, selector.py, feedback.py, __init__.py(目录)}
 *
 * 内存版（对齐规格 §5.2 第一版决策）：进程内目录 + 管理端灌注；
 * 时间通过 nowS 参数显式注入，便于单测。
 */

import type { FeedbackKind } from './types';
import { POOL_ID_TO_STR } from './model-spec';

/** 数据面状态（源：shared/enums.py StatusId IntEnum）。 */
export const StatusId = {
	ACTIVE: 0,
	COOLING: 1,
	EXPIRED: 2,
	DISABLED: 3,
	DELETED: 4,
} as const;

/** 全部 mode 下标（源：ALL_MODE_IDS = 0..5）。 */
export const ALL_MODE_IDS = [0, 1, 2, 3, 4, 5] as const;

/** 选择策略（源：selector.set_strategy）。 */
export type SelectionStrategy = 'quota' | 'random';

/** 账号租约（源：account/lease.py AccountLease）。 */
export interface AccountLease {
	leaseId: number;
	idx: number;
	token: string;
	poolId: number;
	modeId: number;
	selectedAt: number;
}

/** 灌入账号目录的原始记录。 */
export interface AccountSeed {
	token: string;
	poolId: number;
	/** 各 mode 初始配额（缺省 0）。 */
	quota?: Partial<Record<number, number>>;
	total?: Partial<Record<number, number>>;
	windowSeconds?: Partial<Record<number, number>>;
	status?: number;
	tags?: string[];
}

// Health 调整常数（源：dataplane/account/feedback.py）。
const SUCCESS_STEP = 0.12;
const AUTH_FACTOR = 0.55;
const FORBIDDEN_FACTOR = 0.25;
const RATE_LIMIT_FACTOR = 0.45;
const SERVER_ERROR_FACTOR = 0.75;
const MIN_HEALTH = 0.05;
const MAX_HEALTH = 1.0;

// 评分权重（源：selector.py）。
const W_HEALTH = 100.0;
const W_QUOTA = 25.0;
const W_RECENT = 15.0;
const W_INFLIGHT = 20.0;
const W_FAIL = 4.0;
const RECENT_WINDOW_S = 60;
const QUOTA_MAX_INFLIGHT = 12;
const RANDOM_MAX_FAILS = 5;

/** Console 模式 (mode_id=5) 独立冷却 4 小时（源：_CONSOLE_COOLING_SEC）。 */
const CONSOLE_COOLING_SEC = 14_400;
const POOL_INTERVAL_CONFIG: Record<string, [number, number]> = {
	basic: [86_400, 86_400],
	super: [7_200, 7_200],
	heavy: [7_200, 7_200],
};

/** random 策略 429 冷却秒数（源：_pool_cooling_sec）。 */
export function poolCoolingSec(poolId: number, modeId = -1, nowOverrides?: Record<string, number>): number {
	if (modeId === 5) return CONSOLE_COOLING_SEC;
	const poolStr = POOL_ID_TO_STR[poolId] ?? 'basic';
	const [, defaultInterval] = POOL_INTERVAL_CONFIG[poolStr] ?? POOL_INTERVAL_CONFIG.basic;
	return Math.max(0, nowOverrides?.[poolStr] ?? defaultInterval);
}

/** 列式内存账号表（源：AccountRuntimeTable，dict-of-columns 简化版）。 */
export class AccountRuntimeTable {
	readonly tokenByIdx: string[] = [];
	readonly idxByToken = new Map<string, number>();
	readonly poolByIdx: number[] = [];
	readonly statusByIdx: number[] = [];
	readonly healthByIdx: number[] = [];
	readonly inflightByIdx: number[] = [];
	readonly failCountByIdx: number[] = [];
	readonly lastUseAtByIdx: number[] = [];
	readonly lastFailAtByIdx: number[] = [];
	readonly coolingUntilSByIdx: number[] = [];
	/** quota[mode][idx]。 */
	readonly quota: Array<number[]> = [];
	/** reset[mode][idx]（epoch 秒；0 = 未初始化）。 */
	readonly reset: Array<number[]> = [];
	/** total[mode][idx]。 */
	readonly total: Array<number[]> = [];
	/** window[mode][idx]（秒；0 = 未知）。 */
	readonly window: Array<number[]> = [];
	/** (poolId, modeId) → 可用 idx 集合（源：mode_available）。 */
	readonly modeAvailable = new Map<string, Set<number>>();
	/** tag → idx 集合（源：tag_idx）。 */
	readonly tagIdx = new Map<string, Set<number>>();

	private nextLeaseId = 1;

	constructor(modeCount = 6) {
		for (let m = 0; m < modeCount; m++) {
			this.quota.push([]);
			this.reset.push([]);
			this.total.push([]);
			this.window.push([]);
		}
	}

	nextId(): number {
		return this.nextLeaseId++;
	}

	/** 灌入一个账号槽位；返回槽位 idx。 */
	addAccount(seed: AccountSeed): number {
		const idx = this.tokenByIdx.length;
		this.tokenByIdx.push(seed.token);
		this.idxByToken.set(seed.token, idx);
		this.poolByIdx.push(seed.poolId);
		this.statusByIdx.push(seed.status ?? StatusId.ACTIVE);
		this.healthByIdx.push(1.0);
		this.inflightByIdx.push(0);
		this.failCountByIdx.push(0);
		this.lastUseAtByIdx.push(0);
		this.lastFailAtByIdx.push(0);
		this.coolingUntilSByIdx.push(0);
		for (let m = 0; m < this.quota.length; m++) {
			this.quota[m].push(seed.quota?.[m] ?? 0);
			this.reset[m].push(0);
			this.total[m].push(seed.total?.[m] ?? 0);
			this.window[m].push(seed.windowSeconds?.[m] ?? 0);
		}
		for (const tag of seed.tags ?? []) {
			if (!this.tagIdx.has(tag)) this.tagIdx.set(tag, new Set());
			this.tagIdx.get(tag)!.add(idx);
		}
		return idx;
	}

	get size(): number {
		return this.tokenByIdx.length;
	}

	poolBucketKey(poolId: number, modeId: number): string {
		return `${poolId}:${modeId}`;
	}

	bucketAdd(poolId: number, modeId: number, idx: number): void {
		const key = this.poolBucketKey(poolId, modeId);
		if (!this.modeAvailable.has(key)) this.modeAvailable.set(key, new Set());
		this.modeAvailable.get(key)!.add(idx);
	}

	bucketRemove(poolId: number, modeId: number, idx: number): void {
		this.modeAvailable.get(this.poolBucketKey(poolId, modeId))?.delete(idx);
	}

	/** 池内全部 mode 桶的并集（源：_pool_union）。 */
	poolUnion(poolId: number): Set<number> {
		const out = new Set<number>();
		for (const [key, set] of this.modeAvailable) {
			if (key.startsWith(`${poolId}:`)) for (const idx of set) out.add(idx);
		}
		return out;
	}
}

// ---------------------------------------------------------------------------
// 选择策略（源：selector.py，逐函数对齐）
// ---------------------------------------------------------------------------

interface SelectOptions {
	excludeIdxs?: ReadonlySet<number>;
	preferTagIdxs?: ReadonlySet<number>;
	nowS: number;
}

/** quota 策略：就地重置过期窗口，再评分选择（源：_quota_select）。 */
export function quotaSelect(
	table: AccountRuntimeTable,
	poolId: number,
	modeId: number,
	options: SelectOptions
): number | null {
	const candidates = table.modeAvailable.get(table.poolBucketKey(poolId, modeId));
	if (!candidates || candidates.size === 0) return null;

	// _maybe_reset_windows：窗口过期就地重置，无需上游调用。
	for (const idx of candidates) {
		const r = table.reset[modeId][idx];
		if (r === 0 || options.nowS < r) continue;
		if (table.poolByIdx[idx] !== poolId) continue;
		const newTotal = table.total[modeId][idx];
		const windowS = table.window[modeId][idx];
		if (newTotal <= 0 || windowS <= 0) continue;
		table.quota[modeId][idx] = newTotal;
		table.reset[modeId][idx] = options.nowS + windowS;
	}

	const working = new Set<number>();
	for (const idx of candidates) {
		if (options.excludeIdxs?.has(idx)) continue;
		// B3：inflight 硬上限过滤，避免单账号堆积引发上游风控。
		if (table.quota[modeId][idx] > 0 && table.inflightByIdx[idx] < QUOTA_MAX_INFLIGHT) {
			working.add(idx);
		}
	}
	if (working.size === 0) return null;

	return bestScore(table, working, options.nowS, true, modeId);
}

/** random 策略：池内均匀随机 + cooling/inflight/fails 过滤（源：_random_select）。 */
export function randomSelect(
	table: AccountRuntimeTable,
	poolId: number,
	options: SelectOptions & { maxInflight?: number; rnd?: () => number }
): number | null {
	const candidates = table.poolUnion(poolId);
	if (candidates.size === 0) return null;

	const maxInflight = options.maxInflight ?? 8;
	const working = new Set<number>();
	for (const idx of candidates) {
		if (options.excludeIdxs?.has(idx)) continue;
		// D2：累计失败 >= 5 的账号暂时排除。
		if (
			table.coolingUntilSByIdx[idx] <= options.nowS &&
			table.inflightByIdx[idx] < maxInflight &&
			table.failCountByIdx[idx] < RANDOM_MAX_FAILS
		) {
			working.add(idx);
		}
	}
	if (working.size === 0) return null;

	let chosen: number[];
	if (options.preferTagIdxs) {
		const preferred = [...working].filter((idx) => options.preferTagIdxs!.has(idx));
		chosen = preferred.length > 0 ? preferred : [...working];
	} else {
		chosen = [...working];
	}
	const rnd = options.rnd ?? Math.random;
	return chosen[Math.floor(rnd() * chosen.length)];
}

/**
 * 评分选择（源：_best；withQuota=false 对应 _best_no_quota——不含配额项）。
 * score = health*100 + quota*25 - inflight*20 - min(fails,10)*4
 *         - 60s 内刚使用的线性扣分（15 权重）。
 */
export function scoreCandidate(
	table: AccountRuntimeTable,
	idx: number,
	nowS: number,
	quota: number | null
): number {
	const health = table.healthByIdx[idx];
	const inflight = table.inflightByIdx[idx];
	const fails = Math.min(table.failCountByIdx[idx], 10);
	const lastUse = table.lastUseAtByIdx[idx];

	let score =
		health * W_HEALTH - inflight * W_INFLIGHT - fails * W_FAIL;
	if (quota != null) score += quota * W_QUOTA;
	if (lastUse > 0) {
		const ageS = nowS - lastUse;
		if (ageS < RECENT_WINDOW_S) {
			score -= (1.0 - ageS / RECENT_WINDOW_S) * W_RECENT;
		}
	}
	return score;
}

function bestScore(
	table: AccountRuntimeTable,
	working: Set<number>,
	nowS: number,
	withQuota: boolean,
	modeId = 0
): number | null {
	let bestIdx = -1;
	let bestValue = -1e18;
	for (const idx of working) {
		if (withQuota && table.quota[modeId][idx] <= 0) continue;
		const quota = withQuota ? table.quota[modeId][idx] : null;
		const score = scoreCandidate(table, idx, nowS, quota);
		if (score > bestValue) {
			bestValue = score;
			bestIdx = idx;
		}
	}
	return bestIdx >= 0 ? bestIdx : null;
}

// ---------------------------------------------------------------------------
// 目录（源：AccountDirectory）
// ---------------------------------------------------------------------------

export interface AccountDirectoryOptions {
	strategy?: SelectionStrategy;
	/** 可注入时钟（epoch 秒）；缺省 Math.floor(Date.now()/1000)。 */
	nowS?: () => number;
	maxInflight?: number;
	rnd?: () => number;
}

export class GrokAccountDirectory {
	/** 列式运行时表；公开供单测/诊断读取（外部写入请走目录方法）。 */
	readonly table: AccountRuntimeTable;
	private strategy: SelectionStrategy;
	private readonly nowS: () => number;
	private readonly maxInflight: number;
	private readonly rnd: () => number;

	constructor(options: AccountDirectoryOptions = {}) {
		this.table = new AccountRuntimeTable();
		this.strategy = options.strategy ?? 'random';
		this.nowS = options.nowS ?? (() => Math.floor(Date.now() / 1000));
		this.maxInflight = options.maxInflight ?? 8;
		this.rnd = options.rnd ?? Math.random;
	}

	get size(): number {
		return this.table.size;
	}

	get strategyName(): SelectionStrategy {
		return this.strategy;
	}

	setStrategy(strategy: SelectionStrategy): void {
		if (strategy !== 'quota' && strategy !== 'random') {
			throw new Error(`unknown selection strategy: ${strategy}`);
		}
		this.strategy = strategy;
	}

	/** 灌入账号；active 账号自动按各 mode 配额登记 mode_available 桶。 */
	addAccount(seed: AccountSeed): number {
		const idx = this.table.addAccount(seed);
		const poolId = seed.poolId;
		if ((seed.status ?? StatusId.ACTIVE) === StatusId.ACTIVE) {
			for (const m of ALL_MODE_IDS) {
				if ((seed.quota?.[m] ?? 0) > 0) this.table.bucketAdd(poolId, m, idx);
			}
		}
		return idx;
	}

	/**
	 * random 策略灌入（源语义：random 忽略配额，账号进池即可用）：
	 * 登记全部 mode 桶，使池并集与冷却/并发过滤生效。quota 策略仍按配额入桶。
	 */
	addRandomAccount(token: string, poolId: number): number {
		const idx = this.table.addAccount({ token, poolId });
		if ((this.table.statusByIdx[idx] ?? StatusId.ACTIVE) === StatusId.ACTIVE) {
			for (const m of ALL_MODE_IDS) this.table.bucketAdd(poolId, m, idx);
		}
		return idx;
	}

	/**
	 * 选择并预留最优账号槽位（源：reserve）。
	 * poolCandidates 按序尝试，第一个有空闲账号的池获胜；无号返回 null。
	 */
	reserve(
		poolCandidates: number[] | number,
		modeId: number,
		options: { excludeTokens?: string[]; preferTags?: string[]; nowSOverride?: number } = {}
	): AccountLease | null {
		const pools = typeof poolCandidates === 'number' ? [poolCandidates] : poolCandidates;
		const ts = options.nowSOverride ?? this.nowS();

		const excludeIdxs = new Set<number>();
		for (const token of options.excludeTokens ?? []) {
			const idx = this.table.idxByToken.get(token);
			if (idx !== undefined) excludeIdxs.add(idx);
		}

		let preferTagIdxs: Set<number> | undefined;
		if (options.preferTags && options.preferTags.length > 0) {
			preferTagIdxs = new Set<number>();
			for (const tag of options.preferTags) {
				for (const idx of this.table.tagIdx.get(tag) ?? []) preferTagIdxs.add(idx);
			}
			if (preferTagIdxs.size === 0) preferTagIdxs = undefined;
		}

		let idx: number | null = null;
		for (const poolId of pools) {
			idx =
				this.strategy === 'random'
					? randomSelect(this.table, poolId, { excludeIdxs, preferTagIdxs, nowS: ts, maxInflight: this.maxInflight, rnd: this.rnd })
					: quotaSelect(this.table, poolId, modeId, { excludeIdxs, preferTagIdxs, nowS: ts });
			if (idx !== null) break;
		}
		if (idx === null) return null;

		// 预留：inflight+1 并记录 last_use。
		this.table.inflightByIdx[idx] = Math.min(this.table.inflightByIdx[idx] + 1, 65535);
		this.table.lastUseAtByIdx[idx] = ts;

		return {
			leaseId: this.table.nextId(),
			idx,
			token: this.table.tokenByIdx[idx],
			poolId: this.table.poolByIdx[idx],
			modeId,
			selectedAt: ts,
		};
	}

	/** 释放：inflight-1（源：release）。 */
	release(lease: AccountLease): void {
		const idx = lease.idx;
		if (idx < 0 || idx >= this.table.size) return;
		this.table.inflightByIdx[idx] = Math.max(0, this.table.inflightByIdx[idx] - 1);
	}

	/**
	 * 上游响应反馈（源：AccountDirectory.feedback）。
	 *
	 * SUCCESS → 健康提升（quota 策略同时扣该 mode 配额）
	 * RATE_LIMITED → quota 策略清零该 mode 配额 / random 策略设冷却
	 * UNAUTHORIZED → 健康 *0.55 + EXPIRED 出池
	 * FORBIDDEN → 健康 *0.25
	 * SERVER_ERROR → 健康 *0.75
	 */
	feedback(
		token: string,
		kind: FeedbackKind,
		modeId: number,
		options: { remaining?: number; resetAtMs?: number; nowSValue?: number } = {}
	): void {
		const idx = this.table.idxByToken.get(token);
		if (idx === undefined) return;

		const ts = options.nowSValue ?? this.nowS();
		const table = this.table;

		if (kind === 'success') {
			if (this.strategy === 'random') {
				bumpHealth(table, idx);
			} else {
				table.quota[modeId][idx] = Math.max(0, table.quota[modeId][idx] - 1);
				bumpHealth(table, idx);
			}
		} else if (kind === 'rate_limited') {
			if (this.strategy === 'random') {
				const poolId = table.poolByIdx[idx];
				const coolingSec = poolCoolingSec(poolId, modeId);
				const until = ts + Math.max(0, coolingSec);
				table.coolingUntilSByIdx[idx] = Math.max(table.coolingUntilSByIdx[idx], until);
				adjustHealth(table, idx, RATE_LIMIT_FACTOR);
			} else {
				table.quota[modeId][idx] = 0;
				adjustHealth(table, idx, RATE_LIMIT_FACTOR);
			}
			updateLastFail(table, idx, ts);
		} else if (kind === 'unauthorized') {
			adjustHealth(table, idx, AUTH_FACTOR);
			updateLastFail(table, idx, ts);
			applyStatusChange(table, idx, StatusId.EXPIRED);
		} else if (kind === 'forbidden') {
			adjustHealth(table, idx, FORBIDDEN_FACTOR);
			updateLastFail(table, idx, ts);
		} else if (kind === 'server_error') {
			adjustHealth(table, idx, SERVER_ERROR_FACTOR);
			updateLastFail(table, idx, ts);
		}

		// quota 策略可接管上游权威配额数据；random 策略完全忽略。
		if (this.strategy === 'quota' && options.remaining != null && options.resetAtMs != null) {
			applyQuotaUpdate(table, idx, modeId, options.remaining, Math.floor(options.resetAtMs / 1000));
		}
	}

	/** 标记账号无效凭证（源：mark_account_invalid_credentials）→ EXPIRED 出池。 */
	markInvalidCredentials(token: string): void {
		const idx = this.table.idxByToken.get(token);
		if (idx === undefined) return;
		applyStatusChange(this.table, idx, StatusId.EXPIRED);
	}

	/** 诊断视图（供测试/管理端）。 */
	diagnose(idx: number): {
		token: string;
		poolId: number;
		status: number;
		health: number;
		inflight: number;
		failCount: number;
		coolingUntilS: number;
	} {
		return {
			token: this.table.tokenByIdx[idx],
			poolId: this.table.poolByIdx[idx],
			status: this.table.statusByIdx[idx],
			health: this.table.healthByIdx[idx],
			inflight: this.table.inflightByIdx[idx],
			failCount: this.table.failCountByIdx[idx],
			coolingUntilS: this.table.coolingUntilSByIdx[idx],
		};
	}
}

// ---------------------------------------------------------------------------
// 内部反馈助手（源：feedback.py）
// ---------------------------------------------------------------------------

function bumpHealth(table: AccountRuntimeTable, idx: number): void {
	table.healthByIdx[idx] = Math.min(MAX_HEALTH, table.healthByIdx[idx] + SUCCESS_STEP);
}

function adjustHealth(table: AccountRuntimeTable, idx: number, factor: number): void {
	table.healthByIdx[idx] = Math.max(MIN_HEALTH, table.healthByIdx[idx] * factor);
}

function updateLastFail(table: AccountRuntimeTable, idx: number, nowSec: number): void {
	table.lastFailAtByIdx[idx] = nowSec;
	table.failCountByIdx[idx] = Math.min(table.failCountByIdx[idx] + 1, 65535);
}

/** 状态变更并刷新可用性索引（源：apply_status_change）。 */
function applyStatusChange(table: AccountRuntimeTable, idx: number, newStatus: number): void {
	const poolId = table.poolByIdx[idx];
	const oldStatus = table.statusByIdx[idx];
	if (oldStatus === newStatus) return;
	table.statusByIdx[idx] = newStatus;

	if (newStatus !== StatusId.ACTIVE) {
		for (const modeId of ALL_MODE_IDS) {
			table.bucketRemove(poolId, modeId, idx);
		}
	} else {
		for (const modeId of ALL_MODE_IDS) {
			if (table.quota[modeId][idx] > 0) table.bucketAdd(poolId, modeId, idx);
		}
	}
}

/** 上游权威配额更新（源：apply_quota_update，仅 quota 策略使用）。 */
function applyQuotaUpdate(
	table: AccountRuntimeTable,
	idx: number,
	modeId: number,
	remaining: number,
	resetS: number
): void {
	table.quota[modeId][idx] = Math.max(0, Math.min(remaining, 32_767));
	table.reset[modeId][idx] = resetS;
	const poolId = table.poolByIdx[idx];
	if (table.statusByIdx[idx] === StatusId.ACTIVE && table.window[modeId][idx] > 0) {
		table.bucketAdd(poolId, modeId, idx);
	}
}

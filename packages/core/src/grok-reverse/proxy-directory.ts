/**
 * 出口代理租约目录（direct / single_proxy / proxy_pool + clearance bundle）
 * —— 移植自 grok2api：
 *   app/control/proxy/__init__.py（ProxyDirectory：游标粘滞 + 反馈轮转 + bundle 失效）
 *   app/dataplane/proxy/selector.py（三出口模式选择）
 *
 * 规格 §7 风险 3：源工程游标粘滞（control）与 inflight 最小（dataplane）两套
 * 并存，移植只保留游标粘滞一套，避免语义分叉。
 * clearance 的 FlareSolverr 单飞刷新为可选注入；纯逻辑层只保留 bundle 缓存、
 * 失效与单飞去重结构。
 */

import type {
	ClearanceMode,
	EgressMode,
	EgressNode,
	ProxyFeedback,
	ProxyLease,
} from './types';

/** clearance bundle 键：(affinity_key=proxy_url|direct, host)（源：_bundles key）。 */
export function bundleKey(proxyUrl: string | null, host: string): string {
	return `${proxyUrl ?? 'direct'}|${host}`;
}

export interface ClearanceBundle {
	bundleId: string;
	cfCookies: string;
	userAgent: string;
	/** 源：ClearanceBundleState —— 0 VALID / 1 STALE / 2 INVALID。 */
	state: 0 | 1 | 2;
	affinityKey: string;
	clearanceHost: string;
	lastRefreshAtMs?: number | null;
}

export interface ProxyDirectoryOptions {
	egressMode: EgressMode;
	nodes?: EgressNode[];
	/** clearance 刷新模式（缺省 none）。 */
	clearanceMode?: ClearanceMode;
	clearanceHost?: string;
	/** FlareSolverr/manual 刷新器注入：按 bundle 键产出新 bundle；抛错视为失败。 */
	clearanceResolver?: (key: string, host: string) => Promise<ClearanceBundle>;
	nowMs?: () => number;
}

export class GrokProxyDirectory {
	private nodes: EgressNode[];
	private cursor = 0;
	private leaseSeq = 1;
	private readonly bundles = new Map<string, ClearanceBundle>();
	/** 单飞：同 key 并发刷新共享一个 Promise（源：单飞 Event 防并发重复解算）。 */
	private readonly inflightRefresh = new Map<string, Promise<ClearanceBundle>>();

	private readonly egressMode: EgressMode;
	private readonly clearanceMode: ClearanceMode;
	private readonly clearanceHost: string;
	private readonly clearanceResolver?: (key: string, host: string) => Promise<ClearanceBundle>;
	private readonly nowMs: () => number;

	constructor(options: ProxyDirectoryOptions) {
		this.egressMode = options.egressMode;
		this.nodes = options.nodes ?? [];
		this.clearanceMode = options.clearanceMode ?? 'none';
		this.clearanceHost = options.clearanceHost ?? 'grok.com';
		this.clearanceResolver = options.clearanceResolver;
		this.nowMs = options.nowMs ?? (() => Date.now());
	}

	get currentEgressMode(): EgressMode {
		return this.egressMode;
	}

	/** 出口 URL 选择（源：_pick_proxy_url，仅保留游标粘滞一套）。 */
	pickProxyUrl(): string | null {
		if (this.egressMode === 'direct') return null;
		if (this.nodes.length === 0) return null;
		if (this.egressMode === 'single_proxy') return this.nodes[0].proxyUrl ?? null;
		// proxy_pool：粘滞游标，失败时 feedback 轮转。
		const idx = this.cursor % this.nodes.length;
		return this.nodes[idx].proxyUrl ?? null;
	}

	/** 获取租约（源：acquire 的纯逻辑部分；bundle 由调用方经 getBundle 注入）。 */
	acquire(): ProxyLease {
		return {
			leaseId: `pl${this.leaseSeq++}`,
			proxyUrl: this.pickProxyUrl(),
			cfCookies: '',
			userAgent: '',
			clearanceHost: this.clearanceHost,
			acquiredAt: this.nowMs(),
		};
	}

	/** 租约携带 clearance bundle 的 cf_cookies / UA（对齐租约字段语义）。 */
	attachBundle(lease: ProxyLease, bundle: ClearanceBundle | null): ProxyLease {
		if (!bundle || bundle.state === 2) return lease;
		return {
			...lease,
			cfCookies: bundle.cfCookies,
			userAgent: bundle.userAgent,
		};
	}

	/**
	 * 反馈（源：ProxyDirectory.feedback）。
	 *
	 * CHALLENGE/UNAUTHORIZED → 作废 (proxy_url, host) 的 bundle；
	 * PROXY_POOL 且 CHALLENGE/UNAUTHORIZED/FORBIDDEN/TRANSPORT_ERROR → 游标 +1
	 * 轮转下一出口。
	 */
	feedback(lease: ProxyLease, result: ProxyFeedback): void {
		if (result.kind === 'challenge' || result.kind === 'unauthorized') {
			const key = bundleKey(lease.proxyUrl, lease.clearanceHost);
			const bundle = this.bundles.get(key);
			if (bundle) this.bundles.set(key, { ...bundle, state: 2 });
		}

		if (
			this.egressMode === 'proxy_pool' &&
			lease.proxyUrl &&
			(result.kind === 'challenge' ||
				result.kind === 'unauthorized' ||
				result.kind === 'forbidden' ||
				result.kind === 'transport_error')
		) {
			this.cursor += 1;
		}
	}

	getBundle(lease: ProxyLease): ClearanceBundle | null {
		return this.bundles.get(bundleKey(lease.proxyUrl, lease.clearanceHost)) ?? null;
	}

	/**
	 * 取得（或并发单飞刷新）bundle（源：refresh_clearance_safe 单飞语义）。
	 * 无 resolver 时只返回现有 bundle（可能为 null）。
	 */
	async ensureBundle(lease: ProxyLease): Promise<ClearanceBundle | null> {
		const key = bundleKey(lease.proxyUrl, lease.clearanceHost);
		const existing = this.bundles.get(key);
		if (existing && existing.state !== 2) return existing;

		if (!this.clearanceResolver) return existing ?? null;

		const running = this.inflightRefresh.get(key);
		if (running) return running;

		const task = this.clearanceResolver(key, lease.clearanceHost)
			.then((bundle) => {
				this.bundles.set(key, { ...bundle, state: 0, lastRefreshAtMs: this.nowMs() });
				return this.bundles.get(key)!;
			})
			.finally(() => {
				this.inflightRefresh.delete(key);
			});
		this.inflightRefresh.set(key, task);
		return task;
	}

	/** 外部刷新器直接写入 bundle（ClearanceMode.MANUAL 语义）。 */
	putBundle(bundle: ClearanceBundle): void {
		this.bundles.set(bundleKey(bundle.affinityKey === 'direct' ? null : bundle.affinityKey, bundle.clearanceHost), {
			...bundle,
			state: 0,
		});
	}

	get cursorValue(): number {
		return this.cursor;
	}
}

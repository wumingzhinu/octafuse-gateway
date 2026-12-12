/**
 * grok 反代核心类型 — 移植自 grok2api app/dataplane/reverse/types.py
 * 与 app/control/proxy/models.py。
 *
 * Python IntEnum/StrEnum 在 TS 侧统一为字符串联合类型；数值语义（mode_id /
 * pool_id / status_id）保持整数与源工程一致，便于账号池列式表对齐。
 */

/** 上游响应结果分类（源：ResultCategory IntEnum）。 */
export type ResultCategory =
	| 'success'
	| 'rate_limited'
	| 'auth_failure'
	| 'forbidden'
	| 'not_found'
	| 'upstream_5xx'
	| 'transport_err'
	| 'unknown';

/** ResultCategory 枚举常量（保持源工程 IntEnum 数值，用于跨层传参）。 */
export const RESULT_CATEGORY = {
	SUCCESS: 0,
	RATE_LIMITED: 1,
	AUTH_FAILURE: 2,
	FORBIDDEN: 3,
	NOT_FOUND: 4,
	UPSTREAM_5XX: 5,
	TRANSPORT_ERR: 6,
	UNKNOWN: 7,
} as const;

/** 传输类型提示（源：TransportKind IntEnum）。 */
export type TransportKind = 'http_sse' | 'http_json' | 'websocket' | 'grpc_web';

export const TRANSPORT_KIND = {
	HTTP_SSE: 0,
	HTTP_JSON: 1,
	WEBSOCKET: 2,
	GRPC_WEB: 3,
} as const;

/** 账号反馈类别（源：control/account/enums.py FeedbackKind StrEnum）。 */
export type FeedbackKind =
	| 'success'
	| 'unauthorized'
	| 'forbidden'
	| 'rate_limited'
	| 'server_error'
	| 'disable'
	| 'delete'
	| 'restore';

/** 出口代理反馈类别（源：control/proxy/models.py ProxyFeedbackKind StrEnum）。 */
export type ProxyFeedbackKind =
	| 'success'
	| 'challenge'
	| 'unauthorized'
	| 'forbidden'
	| 'rate_limited'
	| 'upstream_5xx'
	| 'transport_error';

/** 出口模式（源：EgressMode StrEnum）。 */
export type EgressMode = 'direct' | 'single_proxy' | 'proxy_pool';

/** Clearance 刷新模式（源：ClearanceMode StrEnum）。 */
export type ClearanceMode = 'none' | 'manual' | 'flaresolverr';

/** 出口代理租约（源：ProxyLease BaseModel）。 */
export interface ProxyLease {
	leaseId: string;
	/** null → 直连。 */
	proxyUrl: string | null;
	cfCookies: string;
	userAgent: string;
	clearanceHost: string;
	acquiredAt: number;
}

/** 出口代理反馈（源：ProxyFeedback BaseModel）。 */
export interface ProxyFeedback {
	kind: ProxyFeedbackKind;
	statusCode?: number | null;
	reason?: string;
	retryAfterMs?: number | null;
}

/** 单次上游调用的执行计划（源：ReversePlan dataclass）。 */
export interface ReversePlan {
	endpoint: string;
	transportKind: TransportKind;
	/** 有序候选池 ID（如 [0,1,2]）。 */
	poolCandidates: number[];
	/** 0=auto 1=fast 2=expert 3=heavy 4=grok_4_3 5=console。 */
	modeId: number;
	timeoutS: number;
	contentType: string;
	origin: string;
	referer: string;
	extra?: Record<string, unknown>;
}

/** 账号 + 代理租约合集（源：ReverseLeaseSet dataclass）。 */
export interface ReverseLeaseSet {
	accountIdx: number;
	accountToken: string;
	proxyLease?: ProxyLease | null;
}

/** 单次上游请求的结果（源：ReverseResult dataclass）。 */
export interface ReverseResult {
	category: ResultCategory;
	statusCode: number;
	body: string;
	payload?: unknown;
	error: string;
	latencyMs: number;
}

/** 出口节点（源：EgressNode BaseModel）。 */
export interface EgressNode {
	nodeId: string;
	/** null → 直连。 */
	proxyUrl: string | null;
	healthy: boolean;
	inflight: number;
	lastUsedMs?: number | null;
}

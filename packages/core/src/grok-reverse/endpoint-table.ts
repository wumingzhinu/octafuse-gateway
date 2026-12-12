/**
 * grok.com / x.ai 上游端点静态表
 * —— 移植自 grok2api app/dataplane/reverse/runtime/endpoint_table.py。
 */

export const GROK_BASE = 'https://grok.com';
export const ASSETS_CDN = 'https://assets.grok.com';
export const CONSOLE_BASE = 'https://console.x.ai';

// ── App-chat（SSE 流式，新会话）──────────────────────────────────────
export const CHAT = `${GROK_BASE}/rest/app-chat/conversations/new`;

// ── 资产管理 ─────────────────────────────────────────────────────────
/** POST（base64 上传）。 */
export const ASSETS_UPLOAD = `${GROK_BASE}/rest/app-chat/upload-file`;
/** GET。 */
export const ASSETS_LIST = `${GROK_BASE}/rest/assets`;
/** DELETE /{asset_id}。 */
export const ASSETS_DELETE = `${GROK_BASE}/rest/assets-metadata`;
/** GET /{path}。 */
export const ASSETS_DOWNLOAD = ASSETS_CDN;

// ── 配额（rate-limits / quota 同步）──────────────────────────────────
/** POST。 */
export const RATE_LIMITS = `${GROK_BASE}/rest/rate-limits`;

// ── gRPC-Web（账号生命周期，非请求热路径）────────────────────────────
export const ACCEPT_TOS =
	'https://accounts.x.ai/auth_mgmt.AuthManagement/SetTosAcceptedVersion';
export const NSFW_MGMT = `${GROK_BASE}/auth_mgmt.AuthManagement/UpdateUserFeatureControls`;

// ── Auth REST ────────────────────────────────────────────────────────
export const SET_BIRTH = `${GROK_BASE}/rest/auth/set-birth-date`;

// ── Media（视频）─────────────────────────────────────────────────────
export const MEDIA_POST = `${GROK_BASE}/rest/media/post/create`;
export const MEDIA_POST_LINK = `${GROK_BASE}/rest/media/post/create-link`;
export const VIDEO_UPSCALE = `${GROK_BASE}/rest/media/video/upscale`;

// ── WebSocket ────────────────────────────────────────────────────────
export const WS_IMAGINE = 'wss://grok.com/ws/imagine/listen';
export const WS_LIVEKIT = 'wss://livekit.grok.com';

// ── LiveKit ──────────────────────────────────────────────────────────
export const LIVEKIT_TOKENS = `${GROK_BASE}/rest/livekit/tokens`;

// ── Console API（console.x.ai，Bearer anonymous + SSO cookie）────────
export const CONSOLE_RESPONSES = `${CONSOLE_BASE}/v1/responses`;
export const CONSOLE_CHAT = `${CONSOLE_BASE}/v1/chat/completions`;

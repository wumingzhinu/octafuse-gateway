/**
 * grok 反代 driver 内部共享类型。
 */

import type { AccountLease, ClearanceMode, SelectionStrategy } from '@octafuse/core/grok-reverse';

export type { AccountLease };
export type EgressMode = 'direct' | 'single_proxy' | 'proxy_pool';
export type { ClearanceMode };

/** driver 注入的账号选择策略别名（core 的 SelectionStrategy）。 */
export type SelectionStrategyLike = SelectionStrategy;

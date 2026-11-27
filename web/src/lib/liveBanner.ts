/**
 * 时间线里**不随 token 变**的那些 live 状态（W-c 第一刀，`07-spec-web-batch2` §2）。
 *
 * 为什么要单独一层：`live` 事件每个 token 都推一份完整的 `LiveStateView`，`partial` / `partialThinking` /
 * `tools` / `queue` 全换新对象。`ChatMessageList` 以前整份 `liveState` 当 prop，`React.memo` 的浅比较
 * 每个 token 都失败，于是**整张时间线跟着重画**（每条历史消息的 markdown 重新解析）。现在列表只拿这里
 * 窄化出来的三样：`running` 布尔、正在跑的压缩、最近一次压缩失败——它们只在真正变化时换 identity。
 *
 * 两件事分开：
 * 1. {@link chatLiveBannerKey} 是「这几样东西的内容指纹」，给 `useMemo` 当依赖用（纯字符串，比对象好比）；
 * 2. {@link narrowChatLiveBanner} 用指纹命中时复用**同一个对象**，这样列表的浅比较能过。
 *
 * 纯函数、不碰 React：`test/web-render-isolation.test.ts` 直接跑（先例：`lib/compactionHint.ts`）。
 */
import type { LiveStateView } from '../types';

/** `ChatMessageList` 需要的 live 状态：只有不随 token 变的那几项。 */
export interface ChatLiveBanner {
  /** 这一轮是否在跑。空状态、流式气泡之外的「回复中」判断都看它。 */
  running: boolean;
  /** 正在跑的压缩（`pickCompactionHint` 的输入）。 */
  compactions: NonNullable<LiveStateView['compactions']>;
  /** 最近一次失败的压缩（成功一次后清除）。 */
  compactionFailure: LiveStateView['compactionFailure'];
}

/** 指纹里的一项压缩：与提示条、失败文案有关的字段，一个不漏。 */
function compactionKey(item: NonNullable<LiveStateView['compactions']>[number]): string {
  return [
    item.id ?? '',
    item.trigger ?? '',
    item.blocking === true ? '1' : '0',
    item.attempt ?? 0,
    item.retryAt ?? 0,
    item.error ?? '',
  ].join('\u0000');
}

/**
 * live 状态里与列表有关的内容指纹。
 *
 * **刻意不含** `partial` / `partialThinking` / `tools` / `queue` / `turns` / `contextTokens`：前三个是流式气泡
 * 自己的输入（W-c 第一刀把它搬成了列表的兄弟），后几个只出现在状态栏 / 输入框上方，列表都不读。
 * 指纹相同 ⇒ 列表的渲染结果相同 ⇒ 可以复用上一份窄化对象，跳过整表重画。
 */
export function chatLiveBannerKey(live: LiveStateView | null | undefined): string {
  if (!live) return '';
  const failure = live.compactionFailure;
  return [
    live.running === true && !live.waitingForUser ? 'run' : 'idle',
    (live.compactions ?? []).map(compactionKey).join('\u0001'),
    failure ? [failure.id ?? '', failure.trigger ?? '', failure.error ?? ''].join('\u0000') : '',
  ].join('\u0002');
}

/**
 * 窄化：只留列表要读的字段。
 *
 * 空数组 / 空失败都归一成同一形状（`compactions: []`、`compactionFailure: null`），免得 `undefined` 与
 * `null` 在比较里来回跳。**调用方必须按 {@link chatLiveBannerKey} 做 memo**，否则每次调用都是新对象。
 */
export function narrowChatLiveBanner(live: LiveStateView | null | undefined): ChatLiveBanner | null {
  if (!live) return null;
  return {
    running: live.running === true && !live.waitingForUser,
    compactions: live.compactions ?? [],
    compactionFailure: live.compactionFailure ?? null,
  };
}

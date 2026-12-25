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

/**
 * 控制面 vs 流式（T4）：`ChatArea` 只该为**控制面**变化重画。
 *
 * `live` 事件每个 token 都推一份完整的 `LiveStateView`：`partial` / `partialThinking` / `tools` /
 * `nestedTools` 每帧都是新字符串 / 新数组，而 `ChatArea`（1081 行、36 个依赖）真正读的
 * `running` / `queue` / `todos` / `contextTokens` / `compactions` 这些字段常常一个字都没变。
 * 在此之前整份 `live` 当订阅切片，于是每个 token 都把 `ChatArea` 连同 `useChatScrollFollow` /
 * `useChatAreaController` / `useDecisionAnswers` / `ChatHeaderBar` / `ChatInputBar` / `QueuedMessagesPanel`
 * 全部重画一遍。
 *
 * {@link liveControlEqual} 就是这个判据，当 `useSlice` 的比较函数用：
 *
 * ```ts
 * const liveState = useSlice((state) => state.threads.live, liveControlEqual);
 * ```
 *
 * token 帧到来时 `useSyncExternalStore` 拿到的还是上一次那个对象（`store/useStore.ts` 的缓存命中），
 * `ChatArea` 连渲染函数都不进；控制面真变了才换新对象。流式那四个字段由 `LiveStreamBubble` 自己订阅
 * （那里用 `store/useStore.ts` 的 `shallowEqual`），高频更新锁在那一个叶子节点里 —— 这是 W-c 第一刀
 * （气泡搬出列表）的下一步：当时气泡只是列表的兄弟，现在它连「父组件要跟着 token 重画」都不再需要。
 *
 * 为什么是「比较函数」而不是「窄化成新对象」：`ChatArea` 自己还要读 `queue` / `todos` /
 * `followUps` / `contextTokens` 这些控制面字段，窄化清单一旦漏一项就是静默的过期值。比较函数保持对象**完整**，
 * 只是不让 token 级字段触发父组件渲染。
 *
 * 这份缓存对象不能再当 `RuntimeSection` 的数据源（#676）：判等时 `useSlice` 交回的是上一帧引用，
 * `live.partial` 等流式字段停在旧值，扩展的 `ui.runtimeMetrics`（`lib/extExpr` 里 `live.*` 可以读任意字段）就一直画旧的。
 * 运行指标改由 `RuntimeSection` 自己订阅 `threads.live`（不带这个比较函数），token 只重画那一块。`RightTaskPanel` 里的
 * `running` / `followUps` 仍用这里的缓存 —— 它们是控制面，变了会判不等。
 *
 * 两个方向不对称，代码只往安全的一边倒：**判等**最多多画一次（内容其实相同），**判不等**会漏更新。
 * 所以字段用**排除法** —— 除了流式四件套，其余字段（含以后新加的）一律算控制面；新字段万一真是 token 级，
 * 代价是多画一帧，而不是状态停在旧值上。实测（40 个 chunk 的脚本化模型）每帧真正变的只有 `partial`：
 * `contextTokens` / `turns` / `ttftMs` / `tokensPerSecond` / `cacheHitRatio` / `running` / `waitingForUser`
 * 各只变一次（开局与收尾），都在控制面里。
 *
 * 纯函数、不碰 React：`test/web-render-isolation.test.ts` 直接跑。
 */

/** token 级字段：只属于流式气泡，`ChatArea` 的渲染结果与它们无关。 */
const LIVE_STREAM_FIELDS: ReadonlySet<string> = new Set(['partial', 'partialThinking', 'statusHint', 'tools', 'nestedTools']);

/**
 * 两个字段值是否等价。
 *
 * 服务端每帧都是 `JSON.parse` 出来的新对象 / 新数组，引用相等几乎永远不成立（`todos`、`queue`、
 * `compactions`、`model` 都是），所以内容一样时必须靠序列化判等 —— 否则这条比较函数等于没写。
 * 这些值都很小（排队项、待办、在跑的压缩），每帧序列化一次远比一次整片 `ChatArea` 重画便宜。
 */
function sameLiveValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * 控制面是否等价：除 {@link LIVE_STREAM_FIELDS} 之外每个字段都比一遍（字段名取两份对象键的并集，
 * 一边缺字段而另一边有也算变化）。判断方向见文件头：判等 ⇒ 渲染结果相同。
 */
export function liveControlEqual(
  left: LiveStateView | null | undefined,
  right: LiveStateView | null | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const a = left as unknown as Record<string, unknown>;
  const b = right as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (LIVE_STREAM_FIELDS.has(key)) continue;
    if (!sameLiveValue(a[key], b[key])) return false;
  }
  return true;
}

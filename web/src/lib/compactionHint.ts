import { t } from './i18n';
/**
 * 聊天区压缩提示的规则：**选哪一条**、**说什么话**。
 *
 * 只有压缩提示自己在用的两条规则，全部是纯函数（`running` / `compactions` 都从外面传进来），
 * 不碰 React、不碰 DOM、也不 import 服务端 `src/runtime/live-view.ts` 的类型，所以根测试能直接
 * import 本文件（先例：`web/src/lib/updateBadge.ts` + `test/update-badge.test.ts`）。
 *
 * 背景（D128 / QA 根因报告 §2）：用户发消息的那一刻，后台阈值压缩还在 summarize，`liveState.compactions`
 * 里**一直**有这条非阻塞压缩，摘要最后也正常落地 —— 压缩没被打断，只是旧规则在 `running` 期间把它藏了。
 */

/** 压缩条目里与提示有关的字段。结构上兼容 `LiveStateView['compactions'][number]`，多出来的字段不影响。 */
export interface CompactionHintItem {
  /** 为什么压：`threshold` / `overflow` / `manual`（其它值按通用文案处理）。 */
  trigger: string;
  /** `true` = 这一轮回复正等着它（阻塞压缩）；缺省 / `false` = 后台压缩，不挡回复。 */
  blocking?: boolean;
}

/** 选取只看这些：run 有没有在跑、有没有正在跑的压缩。 */
export interface CompactionLiveView<T extends CompactionHintItem = CompactionHintItem> {
  running?: boolean;
  compactions?: readonly T[] | null;
}

export interface CompactionHintFlags {
  /** 最近一次压缩失败、正在重试；失败文案优先于一切（沿用既有行为）。 */
  failed?: boolean;
  /** run 是否正在生成回复。 */
  running?: boolean;
}

/**
 * 提示条该显示哪一条压缩。
 *
 * - 有阻塞压缩 → 显示它（这一轮回复在等压缩，必须让用户看到）。
 * - 否则**即使 `running` 也显示 `compactions[0]`**：D128 的修复点。旧规则是
 *   `find(blocking) ?? (running ? undefined : compactions[0])`，running 期间把正在后台跑的压缩藏掉，
 *   用户看到的就是「一发消息压缩提示就没了」（其实压缩还在跑）。后台压缩不挡回复，没有理由隐藏。
 * - 没有压缩 / 没有 liveState → `undefined`（不渲染提示条）。
 */
export function pickCompactionHint<T extends CompactionHintItem>(
  live: CompactionLiveView<T> | null | undefined,
): T | undefined {
  const compactions = live?.compactions ?? [];
  return compactions.find((item) => item.blocking === true) ?? compactions[0];
}

/**
 * 提示条文案。
 *
 * 顺序即优先级：
 * 1. 失败重试 → `压缩失败，正在重试…`（沿用现有文案，失败路径不变）；
 * 2. 非阻塞 + running → `后台正在压缩上下文（不影响本轮回复）…`：**本次唯一新增的一句**，说清「还在压」且
 *    「不打断这轮」，否则用户会把这条提示误会成回复被卡住；
 * 3. 其余（含非阻塞 + idle）一律按 trigger 说原因（`threshold` / `overflow` / 其它）—— 与 `origin/master`
 *    逐字一致：后台 threshold 压缩的 idle 提示是长会话里**最常见**的一条，本 bug 只要求「running 期间不隐藏」，
 *    顺带改文案属于超范围。
 */
export function compactionHintText(
  hint: CompactionHintItem | null | undefined,
  flags: CompactionHintFlags = {},
): string {
  if (!hint) return '';
  if (flags.failed) return t('chat.compaction.failedRetrying');
  if (hint.blocking !== true && flags.running) return t('chat.compaction.background');
  if (hint.trigger === 'threshold') return t('chat.compaction.threshold');
  if (hint.trigger === 'overflow') return t('chat.compaction.overflow');
  return t('chat.compaction.generic');
}

import type { Topic } from '../types';

/**
 * 解析当前查看话题紧邻的下一段（时间上**更新**那一段）的段首 entry id。
 *
 * 历史话题列表已改成「新→旧」排序（`#10, #9, #8...`），不能再用数组下标 `+ 1` 取下一段（那会拿到更老的话题，
 * 导致 `TopicHistoryDialog` 往新扫时永远撞不到边界）。优先使用服务端返回的 `nextTopicId`，缺失时按 `index + 1` 查找。
 */
export function resolveNextTopicId(
  openTopic: Topic | null,
  topics: readonly Topic[] | undefined,
): string | null {
  if (!openTopic) return null;
  if (openTopic.nextTopicId !== undefined) return openTopic.nextTopicId;
  return topics?.find((item) => item.index === openTopic.index + 1)?.id ?? null;
}

/**
 * 在正序（旧→新）历史条目流中截断到当前话题的末尾：
 * 1. 命中 `nextTopicId` 立即截断；
 * 2. 防御性兜底：若已出现过非 `pi.reset` 内容，后续再次遇到 `pi.reset` 说明已跨入下一话题（D27：段首连续空 reset
 *    并入同一段，因此 `alreadyHasContent` 之前出现的 `pi.reset` 不触发截断）。
 */
export function cutTopicEntries<T extends { id: string; kind?: string }>(
  list: readonly T[],
  nextTopicId: string | null | undefined,
  alreadyHasContent: boolean,
): { entries: T[]; stopped: boolean } {
  let seenContent = alreadyHasContent;
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i]!;
    if (nextTopicId && entry.id === nextTopicId) {
      return { entries: list.slice(0, i), stopped: true };
    }
    if (entry.kind === 'pi.reset') {
      if (seenContent) {
        return { entries: list.slice(0, i), stopped: true };
      }
    } else {
      seenContent = true;
    }
  }
  return { entries: [...list], stopped: false };
}

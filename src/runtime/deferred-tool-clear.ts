/**
 * 压缩成功后清「压缩开始前已载入的延迟工具」的跨钩子状态（纯内存，无 IO）。
 *
 * 三个钩子节点各做一小步，任何一步单独看都不是「清名单」：
 * 1. `beforeCompact`（tool-search 扩展）只记快照：压缩开始那一刻 `modelTools` 里已载入的名字，
 *    外加这条压缩的 `firstKept`。此时一个字都不动文档——后面的拒绝（decline）、失败、切不出
 *    摘要都不会误清。
 * 2. 提交观察器看到 `pi.compaction` 条目落地、且 `head === firstKept` 对得上时，把快照转成
 *    「待清」。观察器只写这张内存表，不碰 Session（`observeCommits` 的约定），且按 SDK 的
 *    发布顺序，它在生成任务被唤醒之前跑完。
 * 3. 下一次发请求前的 `beforeRequest`（tool-search 扩展）消费「待清」：先把这些工具从这一轮
 *    请求的工具表里摘掉（追加一条只带 `toolsRemoved` 的 system 消息，请求内重放即生效），
 *    再用一次文档提交把 `modelTools.add` 里对应的名字删掉。文档提交失败就留着「待清」，
 *    下一轮请求重试——最坏情况只是这一轮的工具表先被摘掉。
 *
 * 快照语义是关键：只清压缩开始前就已载入的名字。压缩进行期间（后台压缩摘要那段时间）新
 * `tool_search` 载入的工具不在快照里，留着。反过来，快照里的工具即使在压缩期间被「重新搜索」
 * 也会被清——但它在搜索时本来就已经在工具表里，`tool_search` 不会为它再产生一次载入，
 * 所以不存在被同轮 `endToolRound` 的 `addTools` 写回的问题。
 *
 * 没有快照、或落地的 `head` 和快照的 `firstKept` 对不上（进程重启丢了内存表、`beforeCompact`
 * 读快照失败、两次压缩重叠各记一份快照）时，**什么都不清**：名单保持不动，等下一次压缩自己的
 * 快照去清。这里绝不能退化成「按当前名单全清」——压缩期间新 `tool_search` 进来的工具会被连坐。
 */

/** 待清的就是一份名字清单：快照对得上时才产生，没有「全清」这种形态。 */
export type PendingToolClear = readonly string[];

interface CompactionSnapshot {
  readonly firstKept: number;
  readonly names: readonly string[];
}

const snapshots = new Map<string, CompactionSnapshot>();
const pendingClears = new Map<string, PendingToolClear>();

/** 从 `AgentDoc.modelTools` 的任意形状里读出已载入的延迟工具名（数组形态整体就是名单）。 */
export function loadedDeferredNames(modelTools: unknown): string[] {
  if (Array.isArray(modelTools)) {
    return modelTools.filter((name): name is string => typeof name === 'string');
  }
  if (modelTools && typeof modelTools === 'object') {
    const add = (modelTools as { add?: unknown }).add;
    if (Array.isArray(add)) {
      return add.filter((name): name is string => typeof name === 'string');
    }
  }
  return [];
}

/** 压缩开始时记快照（`beforeCompact`）。同会话新的开始会覆盖上一次没落地的快照。 */
export function recordCompactionToolSnapshot(
  conversationKey: string,
  firstKept: number,
  names: readonly string[],
): void {
  snapshots.set(conversationKey, { firstKept, names: [...new Set(names)] });
}

/**
 * 压缩条目落地时转「待清」（提交观察器在 `pi.compaction` 条目上调用）。
 * 对上快照 → 只清快照里的名字；没有快照或对不上 → 不动名单，也不待清（等下一次压缩）。
 * 对不上时不动快照本身：两次压缩重叠时，手里这份可能是后一次（还没落地）的快照。
 */
export function noteCompactionPlaced(conversationKey: string, head: number): void {
  const snapshot = snapshots.get(conversationKey);
  if (!snapshot || snapshot.firstKept !== head) return;
  snapshots.delete(conversationKey);
  if (snapshot.names.length > 0) pendingClears.set(conversationKey, snapshot.names);
}

/** 读「待清」：`undefined` = 没有待清；数组 = 只清这些名字。 */
export function peekPendingToolClear(conversationKey: string): PendingToolClear | undefined {
  return pendingClears.get(conversationKey);
}

/** 文档已清完时销掉「待清」。 */
export function completePendingToolClear(conversationKey: string): void {
  pendingClears.delete(conversationKey);
}

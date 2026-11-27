/**
 * 待发附件（还没发出去的那个文件/图片）按 Bot 分开存。
 *
 * 为什么按 Bot：`ChatInputBar` 在切换 Bot 时不会卸载，所以任何「组件内单份状态」都会让在 A 里拖进来的附件
 * 跟着跑到 B 的输入框上。给每个 Bot 一个桶，切回来时自己的附件还在。
 *
 * **只在内存里，不写 `localStorage`**：附件是 `File` 对象，不可序列化、也不该被另一台设备/另一个浏览器
 * 看到（跟草稿不同，草稿只是文字）。刷新以后丢是正确行为 —— 文件选择框的授权本来就只在本次页面生命周期内有效。
 *
 * 这里只做纯数据（`Map<key, items>` 的增删查），不碰 React、不碰 `URL.createObjectURL`：
 * Object URL 的创建与回收留在组件里（谁创建谁回收），规则因此能脱离 DOM 测试。
 */

/** 一个 Bot 的附件列表。组件里是 `PendingAttachment`，这里不关心元素形状，只要数组。 */
export type AttachmentBuckets<T> = Map<string, T[]>;

/**
 * 没有 `activeBot` 时的兜底桶。用 NUL 前缀是因为真实 botId 不可能含 NUL，
 * 所以不会和某个真 Bot 的桶撞在一起；这样「无 Bot 时加的附件」也有地方放，不会崩。
 */
export const NO_BOT_BUCKET = '\u0000no-bot';

/** 空列表共用一份（冻结），让「这个 Bot 没有附件」在引用上稳定，不会每次渲染都变新数组。 */
export const EMPTY_ATTACHMENTS: readonly never[] = Object.freeze([]);

/** botId → 桶 key。`undefined` / `null` / 纯空白都落到兜底桶。 */
export function attachmentBucketKey(botId?: string | null): string {
  if (typeof botId !== 'string') return NO_BOT_BUCKET;
  const id = botId.trim();
  return id ? id : NO_BOT_BUCKET;
}

/**
 * 某个 Bot 的附件列表。没存过就是空列表（共享常量）。
 * 返回的是桶里的数组本身，调用方只读不改 —— 所有修改都走下面返回新 Map 的函数。
 */
export function readAttachments<T>(buckets: AttachmentBuckets<T>, botId?: string | null): readonly T[] {
  return buckets.get(attachmentBucketKey(botId)) ?? EMPTY_ATTACHMENTS;
}

/**
 * 写入某个 Bot 的附件列表，返回**新的** Map（React 靠引用变化判脏，所以不原地改）。
 * 列表为空时把 key 删掉：不留下空数组（否则切来切去会攒下一堆 `botId → []` 的垃圾 key）。
 */
export function writeAttachments<T>(
  buckets: AttachmentBuckets<T>,
  botId: string | null | undefined,
  items: readonly T[],
): AttachmentBuckets<T> {
  const key = attachmentBucketKey(botId);
  const next = new Map(buckets);
  if (items.length === 0) next.delete(key);
  else next.set(key, items as T[]);
  return next;
}

/**
 * 取走并清空某个 Bot 的附件（发送按下时用）：先把当前列表从桶里摘出来，再决定成功时回收、
 * 失败时原样放回。返回的 `taken` 是摘出来的数组本身（可能为空）。
 */
export function takeAttachments<T>(
  buckets: AttachmentBuckets<T>,
  botId?: string | null,
): { buckets: AttachmentBuckets<T>; taken: T[] } {
  const key = attachmentBucketKey(botId);
  const taken = buckets.get(key);
  if (!taken) return { buckets, taken: [] };
  const next = new Map(buckets);
  next.delete(key);
  return { buckets: next, taken };
}

/**
 * 从某个 Bot 的列表里移除一个附件。命中时同时把它交还给调用方 —— 组件要用它
 * `URL.revokeObjectURL(previewUrl)`。**不碰别的 Bot 的桶**。
 */
export function removeAttachment<T extends { id: string }>(
  buckets: AttachmentBuckets<T>,
  botId: string | null | undefined,
  id: string,
): { buckets: AttachmentBuckets<T>; removed: T | null; items: readonly T[] } {
  const key = attachmentBucketKey(botId);
  const current = buckets.get(key);
  if (!current) return { buckets, removed: null, items: EMPTY_ATTACHMENTS };
  const index = current.findIndex((item) => item.id === id);
  if (index < 0) return { buckets, removed: null, items: current };
  const removed = current[index];
  const rest = current.filter((item) => item.id !== id);
  return { buckets: writeAttachments(buckets, botId, rest), removed, items: rest };
}

/**
 * 浏览器触发 `pagehide` 且页面被放进往返缓存（bfcache，如移动 Safari 切后台/前进后退）时，
 * DOM 和已暂存的附件状态都会保留，此时不能删除服务端 `.staging/` 文件，否则恢复后发送会报过期。
 */
export function shouldCleanupStagedOnPageHide(event: Pick<PageTransitionEvent, 'persisted'>): boolean {
  return !event.persisted;
}

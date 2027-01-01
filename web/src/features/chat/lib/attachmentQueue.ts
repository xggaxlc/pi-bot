import { t } from '../../../lib/i18n';
/**
 * 待发附件「先入列、后处理」的状态机。
 *
 * 为什么要有这一层：`prepareAttachments` 对一张手机照片要做「整份读入 → 解码整张原图 →
 * 最多 6 轮重编码」，12MP 的照片在手机上要 3–10 秒。老实现是「全部准备完再一次性入列」，
 * 这段时间输入框里**什么都没有**（没有缩略图、没有转圈、没有红字），用户看到的就是「没反应」。
 *
 * 现在的两段式：
 * 1. {@link stageIncomingFiles}：选完文件**立刻**入列（`preparing: true` + Object URL 缩略图），
 *    id 与 `previewUrl` 在这里定死；
 * 2. {@link applyPreparedAttachments}：`prepareAttachments` 回来后按**原始文件**（`PreparedAttachmentItem.source`）
 *    把结果回填到同一 id 上（换 `file` / `kind` / `shrunk`，清掉 `preparing`），id 与缩略图不变，
 *    所以界面不会闪一下再重载。被拒绝的项摘掉，用户中途删掉的项不复活。
 *
 * 这里只做纯数据（`Map` 进、`Map` 出），Object URL 的创建/回收由调用方注入 —— 与
 * `pendingAttachments.ts` 同一条纪律：「谁创建谁回收」，规则因此能在 Node 里直接测。
 */
import {
  canBrowserPreviewImage,
  classifyFile,
  isSyncRejectedAttachment,
  MAX_ATTACHMENTS,
  type AttachmentKind,
} from '../../../lib/attachments';
import type { ThreadAttachment } from '../../../types';
import { readAttachments, writeAttachments, type AttachmentBuckets } from './pendingAttachments';
import type { PreparedAttachmentItem } from './prepareAttachments';

/** 待发附件条目。`preparing` 为真表示还卡在 `prepareAttachments` 里（压缩/校验），此时不许发送。 */
export interface PendingAttachment {
  id: string;
  /** 用户选中的文件；准备完成后换成压缩后的内存 `File`。 */
  file: File;
  kind: AttachmentKind;
  previewUrl?: string;
  shrunk?: boolean;
  /** 正在准备（解码/压缩/校验）。期间缩略图可见但带「处理中」遮罩，发送被拦住。 */
  preparing?: boolean;
  uploadStatus: 'uploading' | 'ready' | 'error';
  progress: number;
  stageId?: string;
  uploadError?: string;
  /** 已落盘的既有附件（来自排队消息撤回编辑）：不走本地上传、移除时不删磁盘，发送时作为 existingAttachment 传回后端。 */
  existingAttachment?: ThreadAttachment;
}

export function isBlobPreviewUrl(url?: string): boolean {
  return Boolean(url && url.startsWith('blob:'));
}

export function pendingFromExistingAttachment(
  att: ThreadAttachment,
  index: number,
  now: () => number = Date.now,
  random: () => number = Math.random,
): PendingAttachment {
  const kind: AttachmentKind =
    att.kind === 'image' ? 'image' : att.kind === 'text' ? 'text' : 'file';
  return {
    id: `existing-${now()}-${index}-${random().toString(36).slice(2, 7)}`,
    file: typeof File !== 'undefined' ? new File([], att.name) : ({ name: att.name, size: 0, type: '' } as unknown as File),
    kind,
    previewUrl: kind === 'image' && att.url ? att.url : undefined,
    uploadStatus: 'ready',
    progress: 100,
    existingAttachment: att,
  };
}

/** 发送闸门文案：与老实现逐字一致（`uploading` / `error` 两条），另加一条「处理中」。 */
export const PREPARING_SEND_ERROR = '图片还在处理，请稍候再发送。';
export const UPLOADING_SEND_ERROR = '附件仍在上传中，请稍候再发送。';
export const UPLOAD_FAILED_SEND_ERROR = '有附件上传失败，请重试或移除后再发送。';
/** 准备阶段的「处理中」角标文案（缩略图遮罩旁、文件名后都用它）。 */
export const PREPARING_LABEL = '处理中';

/**
 * 为什么不能发。顺序有意义：`preparing` 的条目 `uploadStatus` 也是 `uploading`（占位），
 * 先判准备中，用户看到的才是「还在处理」而不是「还在上传」。
 */
export function pendingAttachmentSendError(
  items: readonly Pick<PendingAttachment, 'preparing' | 'uploadStatus'>[],
): string | null {
  if (items.some((item) => item.preparing)) return t('chat.attach.preparingSendError');
  if (items.some((item) => item.uploadStatus === 'uploading')) return t('chat.attach.uploadingSendError');
  if (items.some((item) => item.uploadStatus === 'error')) return t('chat.attach.failedSendError');
  return null;
}

/** 生成一个条目 id：`时间戳-桶内序号-随机`，与老实现同形（桶内序号让同一批里也不会撞）。 */
function makeId(index: number, now: () => number, random: () => number): string {
  return `${now()}-${index}-${random().toString(36).slice(2, 7)}`;
}

export interface StageIncomingOptions {
  /** 单批上限（默认 `MAX_ATTACHMENTS` = 8），含桶里已有的条目。 */
  maxAttachments?: number;
  /** 立刻出缩略图用的 Object URL 工厂；默认 `URL.createObjectURL`。入参是原文件，回填阶段换成小图 Blob。 */
  createPreviewUrl?: (source: Blob) => string;
  now?: () => number;
  random?: () => number;
}

export interface StagedBatch {
  buckets: AttachmentBuckets<PendingAttachment>;
  /** 这一批**已经入列**的条目（顺序 = 用户选择的顺序，全部带 `preparing: true`）。 */
  entries: PendingAttachment[];
  /**
   * 因为待发列表已满而没有入列的尾部队列（仍要交给 `prepareAttachments`，好让它给出「一次最多 8 个文件」提示）。
   * 只含**合法**文件：同步就能断定会被拒的（见 `isSyncRejectedAttachment`）既不占名额，也不进这里。
   */
  skipped: File[];
}

/**
 * 第一段：把选中的文件**同步**放进这个 Bot 的桶里。
 *
 * - `kind` 用同步的 `classifyFile` 兜底（判不出来先按 `'file'`，等准备完再修正）；
 * - 能预览的图片立刻 `createObjectURL`，缩略图不用等解码；
 * - 名额只算**合法**文件：同步就能断定会被拒的（空壳 / 图片超 20MB / 明确二进制扩展名，
 *   见 `isSyncRejectedAttachment`）不入列、不占名额——它们照旧交给 `prepareAttachments`
 *   出提示，但不会把第 9 个合法文件挤掉（老实现「通过校验的才算一个名额」的行为）；
 * - 超过数量上限的尾部合法文件不入列（`skipped`），避免界面先冒出 12 个再被删回 8 个。
 *
 * `botId` 必须由调用方在**选文件那一刻**取好：准备工作是异步的，期间用户可能已经切走。
 */
export function stageIncomingFiles(
  buckets: AttachmentBuckets<PendingAttachment>,
  botId: string | undefined,
  files: readonly File[],
  options: StageIncomingOptions = {},
): StagedBatch {
  const {
    maxAttachments = MAX_ATTACHMENTS,
    createPreviewUrl = (source: Blob) => URL.createObjectURL(source),
    now = Date.now,
    random = Math.random,
  } = options;

  const existing = readAttachments(buckets, botId);
  const slots = Math.max(0, maxAttachments - existing.length);
  const accepted: File[] = [];
  const skipped: File[] = [];
  for (const file of files) {
    // 先判「会不会被拒」再判「有没有空位」：一个 21MB 的图不应该占住第 8 格（它就是被拒的那一个）。
    if (isSyncRejectedAttachment(file)) continue;
    if (accepted.length >= slots) skipped.push(file);
    else accepted.push(file);
  }
  if (accepted.length === 0) return { buckets, entries: [], skipped };

  const entries: PendingAttachment[] = accepted.map((file, offset) => {
    const kind = classifyFile(file) ?? 'file';
    return {
      id: makeId(existing.length + offset, now, random),
      file,
      kind,
      previewUrl: kind === 'image' && canBrowserPreviewImage(file) ? createPreviewUrl(file) : undefined,
      preparing: true,
      // 用 `uploading` + 0% 占位：发送闸门与老实现共用同一条判据，界面上这段时间显示的是「处理中」。
      uploadStatus: 'uploading',
      progress: 0,
    };
  });

  return {
    buckets: writeAttachments(buckets, botId, [...existing, ...entries]),
    entries,
    skipped,
  };
}

export interface ApplyPreparedOptions {
  /** 回收 Object URL；默认 `URL.revokeObjectURL`。 */
  revokePreviewUrl?: (url: string) => void;
  /** 用小预览 Blob 生成新的缩略图 URL；默认 `URL.createObjectURL`。 */
  createPreviewUrl?: (source: Blob) => string;
}

export interface ApplyPreparedResult {
  buckets: AttachmentBuckets<PendingAttachment>;
  /** 这个 Bot 桶里的最新列表（UI 直接 `setPendingFiles` 用）。 */
  items: readonly PendingAttachment[];
  /** 被摘掉的条目 id（准备阶段拒绝 + 用户中途删除）。 */
  dropped: string[];
  /** 这一批里成功回填、可以起上传的条目。 */
  accepted: PendingAttachment[];
}

/** 把「原始文件 → 已准备结果」建成 FIFO 队列：同一个 `File` 被选两次也能一一对上。 */
function groupBySource(prepared: readonly PreparedAttachmentItem[]): Map<File, PreparedAttachmentItem[]> {
  const queue = new Map<File, PreparedAttachmentItem[]>();
  for (const item of prepared) {
    const list = queue.get(item.source);
    if (list) list.push(item);
    else queue.set(item.source, [item]);
  }
  return queue;
}

/**
 * 第二段：把准备结果回填到**发起时那个 Bot** 的桶里。
 *
 * - 命中：换 `file` / `kind` / `shrunk`；有 `preview` 小图时把 `previewUrl` 换成它的 URL 并**立刻回收**
 *   原图 URL —— 否则那张全分辨率位图会在卡片存活期一直驻留（8 张 3000×2000 ≈ 190MB，见 #548 review A1）。
 *   没有小图时 `id` 与 `previewUrl` 原样保留（缩略图不闪、不重载）；
 * - 没有对应结果的入列项（不支持 / 超大 / 读不出来）：从列表摘掉，交回 id 并回收它的 Object URL；
 * - 用户准备期间点了删除：桶里找不到这个 id，结果直接丢弃（不复活），URL 一并回收（重复回收是幂等的空操作）；
 * - 已经切走的 Bot：`botId` 是闭包里定死的，不会被写到当前 Bot 头上。
 */
export function applyPreparedAttachments(
  buckets: AttachmentBuckets<PendingAttachment>,
  botId: string | undefined,
  staged: readonly PendingAttachment[],
  prepared: readonly PreparedAttachmentItem[],
  options: ApplyPreparedOptions = {},
): ApplyPreparedResult {
  const {
    revokePreviewUrl = (url: string) => URL.revokeObjectURL(url),
    createPreviewUrl = (source: Blob) => URL.createObjectURL(source),
  } = options;
  if (staged.length === 0) return { buckets, items: readAttachments(buckets, botId), dropped: [], accepted: [] };

  const bySource = groupBySource(prepared);
  const stagedById = new Map(staged.map((item) => [item.id, item]));
  const current = readAttachments(buckets, botId);
  const dropped: string[] = [];
  const accepted: PendingAttachment[] = [];
  /** 摘掉一项并回收它的缩略图。同一个 id 只记一次（拒绝与「已被用户删除」两条路会重叠）。 */
  const drop = (item: PendingAttachment) => {
    if (dropped.includes(item.id)) return;
    dropped.push(item.id);
    if (item.previewUrl) revokePreviewUrl(item.previewUrl);
  };

  const next: PendingAttachment[] = [];
  for (const item of current) {
    const original = stagedById.get(item.id);
    if (!original) {
      next.push(item);
      continue;
    }
    const match = bySource.get(original.file)?.shift();
    if (!match) {
      // 准备阶段拒绝了它（或它超出了数量上限）：摘掉，错误文案由调用方统一显示。
      drop(item);
      continue;
    }
    const patched: PendingAttachment = {
      ...item,
      file: match.file,
      kind: match.kind,
      shrunk: match.shrunk,
      preparing: false,
    };
    if (match.preview) {
      // 先建新 URL 再回收旧的：中途失败还能退回原图 URL，不会出现「卡片没图了」。
      try {
        const swapped = createPreviewUrl(match.preview);
        if (swapped && swapped !== item.previewUrl) {
          patched.previewUrl = swapped;
          if (item.previewUrl) revokePreviewUrl(item.previewUrl);
        }
      } catch {
        // 换不了就保留原 URL：缩略图好看与否，重要性远低于「能发出去」。
      }
    }
    next.push(patched);
    accepted.push(patched);
  }

  // 用户在处理中途删掉的项：桶里已经没有它，别让结果把它带回来。
  // （它的 URL 在 `removePending` 里已经回收过；`revokeObjectURL` 重复调用是幂等的空操作。）
  const present = new Set(next.map((item) => item.id));
  for (const item of staged) {
    if (!present.has(item.id)) drop(item);
  }

  return {
    buckets: writeAttachments(buckets, botId, next),
    items: next,
    dropped,
    accepted,
  };
}

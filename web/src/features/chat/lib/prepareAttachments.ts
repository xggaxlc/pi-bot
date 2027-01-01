import { t } from '../../../lib/i18n';
import {
  AttachmentKind,
  DECODE_TIMEOUT_NOTE,
  getDecodeTimeoutNote,
  MAX_ATTACHMENTS,
  MAX_IMAGE_INPUT_BYTES,
  MAX_MATERIALIZE_BYTES,
  MAX_TOTAL_ATTACHMENTS_BYTES,
  attachmentError,
  classifyAttachmentWithReadCheck,
  classifyFile,
  directoryDropError,
  emptyFileError,
  isSyncRejectedAttachment,
  materializeReadableFile,
  probeFileReadable,
  totalAttachmentBytesError,
} from '../../../lib/attachments';

export interface PreparedAttachmentItem {
  /**
   * 用户选中的原始文件（压缩/快照之前那个对象）。
   * 「立刻入列、异步准备」的回填靠它把结果对回同一张卡片：`file` 可能已经被压缩成新的
   * `File`（甚至改了扩展名），只有 `source` 还和入列时的那一条是同一个引用。
   */
  source: File;
  file: File;
  kind: AttachmentKind;
  shrunk: boolean;
  /**
   * 卡片缩略图用的小图（见 `imageShrink` 的 `PREVIEW_EDGE`）。有它就说明可以换掉原图 Object URL，
   * 让全分辨率位图不再驻留（#548 review A1）。
   */
  preview?: Blob;
}

/**
 * 「解码超时」的文件：这一轮没进 `prepared`（所以卡片会被摘掉、发送闸门自动放开），
 * 但文件本身没问题 —— 调用方留着它就能**原地重试**，不必让用户删掉重选、或者再去相册里找一遍。
 */
export interface RetryableAttachment {
  /** 用户选中的原始文件（重试要的是它，不是压缩产物）。 */
  file: File;
  name: string;
  note: string;
}

export interface PrepareAttachmentsOptions {
  /** 现有待发文件列表（用于累计待发总量与数量上限） */
  existingFiles?: readonly File[];
  /** 拖拽传入的目录名列表（若有则产生目录不支持提示） */
  directories?: readonly string[];
  /** 最大允许附件数量，默认 MAX_ATTACHMENTS (8) */
  maxAttachments?: number;
  /** 待发附件总量上限（字节），默认 MAX_TOTAL_ATTACHMENTS_BYTES (1GB) */
  maxTotalBytes?: number;
  /** 快照全量读取上限阈值（字节），默认 MAX_MATERIALIZE_BYTES (8MB) */
  maxMaterializeBytes?: number;
  /** 图片压缩函数，可选注入，便于测试或解耦动态 import */
  shrinkImage?: (file: File) => Promise<{
    file: File;
    shrunk: boolean;
    note?: string;
    blocked?: boolean;
    decodeTimeout?: boolean;
    preview?: Blob;
  }>;
}

export interface PrepareAttachmentsResult {
  prepared: PreparedAttachmentItem[];
  notices: string[];
  errorMessage: string;
  /** 解码超时（不是坏图、不是超限）的文件：可以原地重试，见 {@link RetryableAttachment}。 */
  retryable: RetryableAttachment[];
}

/**
 * 逐文件准备待发附件（纯逻辑）：
 * 1. 过滤空壳文件 / 微信沙盒不可读文件，产出可操作报错并拦截；
 * 2. 格式校验与大小限制校验，超限/不支持即刻跳过；
 * 3. 内存快照优化：小文件全量读入脱离磁盘句柄，大文件走切片探测；
 * 4. 待发总量限制（1GB）与数量限制（8个）阻断保护；
 * 5. 产生可直接供 UI 使用的 prepared 入列列表与提示文案。
 */
export async function prepareAttachments(
  files: readonly File[],
  options: PrepareAttachmentsOptions = {},
): Promise<PrepareAttachmentsResult> {
  const {
    existingFiles = [],
    directories = [],
    maxAttachments = MAX_ATTACHMENTS,
    maxTotalBytes = MAX_TOTAL_ATTACHMENTS_BYTES,
    maxMaterializeBytes = MAX_MATERIALIZE_BYTES,
  } = options;

  const notices: string[] = directories.map((name) => directoryDropError(name));
  const prepared: PreparedAttachmentItem[] = [];
  const retryable: RetryableAttachment[] = [];

  let currentTotalBytes = existingFiles.reduce((acc, f) => acc + (f?.size || 0), 0);
  let totalCount = existingFiles.length;

  let shrink = options.shrinkImage;

  // 并行预先把候选文件读入内存快照：macOS 拖拽来源的 File 句柄可能在首个图片 await 压缩期间失效，
  // 提前并发读取可避免后续图片（含 8MB-20MB）或无扩展名文本在排队等待前一张压缩完时变成 NotReadableError。
  const MAX_PREFETCH_TOTAL_BYTES = 64 * 1024 * 1024;
  const remainingSlots = Math.max(0, maxAttachments - existingFiles.length);
  const prefetchedMaterialized = new Map<number, Awaited<ReturnType<typeof materializeReadableFile>>>();
  const prefetchTasks: Array<Promise<void>> = [];
  let candidateSlots = 0;
  let prefetchedBytes = 0;
  for (let i = 0; i < files.length && candidateSlots < remainingSlots; i += 1) {
    const f = files[i];
    if (!f || isSyncRejectedAttachment(f)) continue;
    const syncKind = classifyFile(f);
    const limit = syncKind === 'image' ? Math.max(maxMaterializeBytes, MAX_IMAGE_INPUT_BYTES) : maxMaterializeBytes;
    if (f.size <= limit && prefetchedBytes + f.size <= MAX_PREFETCH_TOTAL_BYTES) {
      const idx = i;
      prefetchedBytes += f.size;
      prefetchTasks.push(
        materializeReadableFile(f, limit).then((res) => {
          prefetchedMaterialized.set(idx, res);
        }),
      );
    }
    candidateSlots += 1;
  }
  if (prefetchTasks.length > 0) {
    await Promise.all(prefetchTasks);
  }

  for (let fileIdx = 0; fileIdx < files.length; fileIdx += 1) {
    const original = files[fileIdx]!;
    const prefetched = prefetchedMaterialized.get(fileIdx);
    if (prefetched !== undefined) prefetchedMaterialized.delete(fileIdx);
    // 数量上限检查：若待发列表已满，后续文件直接拒绝
    if (totalCount >= maxAttachments) {
      notices.push(t('chat.attach.maxCount', { max: maxAttachments }));
      break;
    }

    // P1: 空壳文件（size <= 0）优先拦截并给出可操作报错
    if (!original || original.size <= 0) {
      notices.push(emptyFileError(original?.name));
      continue;
    }
    if (prefetched && !prefetched.ok) {
      notices.push(prefetched.error);
      continue;
    }
    const readableOriginal = prefetched?.ok ? prefetched.file : original;

    const classified = await classifyAttachmentWithReadCheck(readableOriginal);
    if (classified.readError) {
      notices.push(classified.readError);
      continue;
    }

    const kind = classified.kind;
    if (!kind) {
      notices.push(attachmentError(original, null) ?? t('chat.attach.unsupportedType', { name: original.name || t('chat.attach.unnamedFile') }));
      continue;
    }

    let file = readableOriginal;
    let shrunk = false;
    let note: string | undefined;
    /** 这一项的小预览（见 `imageShrink` 的 `PREVIEW_EDGE`）：回填时用它换掉原图 Object URL。 */
    let preview: Blob | undefined;

    if (kind === 'image') {
      if (original.size > MAX_IMAGE_INPUT_BYTES) {
        const mb = Math.round((MAX_IMAGE_INPUT_BYTES / (1024 * 1024)) * 10) / 10;
        notices.push(t('chat.attach.imageTooLargeMb', { name: original.name, mb }));
        continue;
      }
      if (prefetched?.ok) {
        file = prefetched.file;
      } else if (original.size <= maxMaterializeBytes) {
        const mat = await materializeReadableFile(original, maxMaterializeBytes);
        if (!mat.ok) {
          notices.push(mat.error);
          continue;
        }
        file = mat.file;
      } else {
        const probeErr = await probeFileReadable(original);
        if (probeErr) {
          notices.push(probeErr);
          continue;
        }
      }

      if (!shrink) {
        shrink = (await import('./imageShrink')).shrinkImage;
      }
      const result = await shrink(file);
      if (result.decodeTimeout === true) {
        // 解码超时 = 「这台设备/这张图这次没解开」，既不是「图太大」也不是「图坏了」：
        // 给专属文案 + 记进 retryable（调用方提供原地重试），并且**不入列** —— 卡片摘掉、发送闸门随之放开
        // （#548 review A2/A3：一张坏图不该把「发一句话」锁满 9 秒）。
        const timeoutNote = result.note === DECODE_TIMEOUT_NOTE ? getDecodeTimeoutNote() : (result.note ?? getDecodeTimeoutNote());
        notices.push(`「${original.name}」${timeoutNote}`);
        retryable.push({ file: original, name: original.name, note: timeoutNote });
        continue;
      }
      file = result.file;
      shrunk = result.shrunk;
      note = result.note;
      preview = result.preview;
      if (result.blocked === true) {
        notices.push(note ? t('chat.attach.skippedWithNote', { name: original.name, note }) : t('chat.attach.cannotSendSkipped', { name: original.name }));
        continue;
      }
      const problem = attachmentError(file, kind);
      if (problem) {
        notices.push(note ? `${problem} ${note}`.trim() : problem);
        continue;
      }
    } else {
      const sizeProblem = attachmentError(original, kind);
      if (sizeProblem) {
        notices.push(sizeProblem);
        continue;
      }
      if (classified.materialized) {
        file = classified.materialized;
      } else if (prefetched?.ok) {
        file = prefetched.file;
      } else {
        const mat = await materializeReadableFile(original, maxMaterializeBytes);
        if (!mat.ok) {
          notices.push(mat.error);
          continue;
        }
        file = mat.file;
      }
      const problem = attachmentError(file, kind);
      if (problem) {
        notices.push(problem);
        continue;
      }
    }

    if (note) notices.push(`「${original.name}」${note}`);

    // P3: 待发附件总量上限校验
    if (currentTotalBytes + file.size > maxTotalBytes) {
      notices.push(totalAttachmentBytesError(original.name, maxTotalBytes));
      continue;
    }

    currentTotalBytes += file.size;
    totalCount += 1;
    prepared.push({ source: original, file, kind, shrunk, preview });
  }

  const errorMessage = notices.join(' ');
  return { prepared, notices, errorMessage, retryable };
}

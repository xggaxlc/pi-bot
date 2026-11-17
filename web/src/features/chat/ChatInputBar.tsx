import React, { useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { BotConfig, ModelInfo, SendMode, ThreadAttachment } from '../../types';
import { Composer } from './Composer';
import { ModelSelector } from '../../components/ModelSelector';
import { Hint } from '../../components/Tooltip';
import { FileText, Image as ImageIcon, X } from 'lucide-react';
import {
  attachmentError,
  canBrowserPreviewImage,
  classifyAttachmentWithReadCheck,
  directoryDropError,
  materializeReadableFile,
  MAX_ATTACHMENTS,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_EDGE,
  probeFileReadable,
  type AttachmentKind,
} from '../../lib/attachments';
import { sendErrorMessage } from '../../lib/sendError';
import {
  EMPTY_ATTACHMENTS,
  readAttachments,
  removeAttachment,
  takeAttachments,
  writeAttachments,
  type AttachmentBuckets,
} from '../../lib/pendingAttachments';

interface PendingAttachment {
  id: string;
  file: File;
  kind: AttachmentKind;
  previewUrl?: string;
  shrunk?: boolean;
}

export interface ChatInputBarProps {
  activeBot: BotConfig | null;
  availableModels: ModelInfo[];
  onUpdateBot: (botId: string, patch: Partial<BotConfig>) => Promise<void>;
  onSendMessage: (text: string, mode?: SendMode, files?: File[]) => Promise<void>;
  running?: boolean;
  onAbort?: () => Promise<void> | void;
  onOpenLightbox?: (images: ThreadAttachment[], index: number) => void;
  onBeforeSend?: () => void;
  /** 打开设置的「模型厂商」页：没配模型时引导卡上的按钮用它（G-14）。 */
  onOpenProviders?: () => void;
  /** 斜杠快捷命令回调 */
  onSlashNewTopic?: () => void;
  onSlashStopAll?: () => void;
  onSlashSchedule?: () => void;
  onSlashSettings?: () => void;
}

export const ChatInputBar: React.FC<ChatInputBarProps> = React.memo(({
  activeBot,
  availableModels,
  onUpdateBot,
  onSendMessage,
  running = false,
  onAbort,
  onOpenLightbox,
  onBeforeSend,
  onOpenProviders,
  onSlashNewTopic,
  onSlashStopAll,
  onSlashSchedule,
  onSlashSettings,
}) => {
  /**
   * 待发附件按 Bot 分开存（`Map<botId, 附件[]>`），见 `lib/pendingAttachments.ts`。
   * `ChatInputBar` 切换 Bot 时不会卸载，所以放组件单份 `useState` 会让 A 里拖进来的文件跑到 B 上。
   * 只存内存、不写 `localStorage`：`File` 不可序列化，刷新后丢是正确行为。
   * 桶是唯一真相，`pendingFiles` 只是「当前 Bot 那个桶」的视图。
   */
  const bucketsRef = useRef<AttachmentBuckets<PendingAttachment>>(new Map());
  const [pendingFiles, setPendingFiles] = useState<readonly PendingAttachment[]>(EMPTY_ATTACHMENTS);
  /** 当前 `pendingFiles` 是谁的。切换时靠它判断要不要换手。 */
  const currentBotIdRef = useRef<string | undefined>(activeBot?.id);
  const [attachError, setAttachError] = useState('');
  const [sending, setSending] = useState(false);
  const [brokenPreviews, setBrokenPreviews] = useState<Record<string, true>>({});

  // 换了 Bot：当前那份列表在每次改动时就已经写回它自己的 key 了，这里只负责载入新 Bot 的列表。
  // layout effect 在绘制前跑，界面上不会先闪一下上一个 Bot 的附件（与 Composer 的草稿换手一致）。
  useLayoutEffect(() => {
    const previous = currentBotIdRef.current;
    if (previous === activeBot?.id) return;
    currentBotIdRef.current = activeBot?.id;
    setAttachError('');
    setPendingFiles(readAttachments(bucketsRef.current, activeBot?.id));
  }, [activeBot?.id]);

  // 卸载才回收：切走时**不能** revoke（切回来预览还得能用），但组件都没了就没处显示，
  // 留着只会泄漏 blob。老实现完全没有这一步，等于每次切会话/退出都漏一批 Object URL。
  useEffect(() => () => {
    for (const items of bucketsRef.current.values()) {
      for (const item of items) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    }
    bucketsRef.current.clear();
  }, []);

  const addFiles = useCallback(async (list: File[], directories: string[] = []) => {
    if (list.length === 0 && directories.length === 0) return;
    // 附件记在「拖进来那一刻」正在看的 Bot 名下：下面要 await 读文件/压缩图片，期间用户可能已经切走，
    // 不能让别的 Bot 的输入框长出这批附件来。
    const botId = activeBot?.id;
    const isCurrent = () => currentBotIdRef.current === botId;
    setAttachError('');
    const notices: string[] = directories.map((name) => directoryDropError(name));
    const prepared: Array<{ file: File; kind: AttachmentKind; shrunk: boolean }> = [];
    // 图片压缩（解码 + canvas 重编码，`lib/imageShrink.ts` 约 7 KiB 源码）只在**真的选了图片**时用得上，
    // 所以从首屏闭包搬到异步 chunk（perf/web-headroom，`docs/archive/refactor/07-spec-web-batch2.md` §4.4）。
    // 下载完就缓存，一批里多张图只解析一次；`await` 期间界面照旧（附件列表本来就等压缩完才出现）。
    let shrink: typeof import('../../lib/imageShrink').shrinkImage | null = null;
    for (const original of list) {
      const classified = await classifyAttachmentWithReadCheck(original);
      if (classified.readError) {
        notices.push(classified.readError);
        continue;
      }
      const kind = classified.kind;
      if (!kind) {
        notices.push(attachmentError(original, null) ?? `不支持「${original.name}」。`);
        continue;
      }
      if (original.size === 0) {
        notices.push(attachmentError(original, kind)!);
        continue;
      }

      let file = original;
      let shrunk = false;
      let note: string | undefined;
      if (kind === 'image') {
        if (original.size <= MAX_DOCUMENT_BYTES) {
          const mat = await materializeReadableFile(original);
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
        shrink ??= (await import('../../lib/imageShrink')).shrinkImage;
        const result = await shrink(file);
        file = result.file;
        shrunk = result.shrunk;
        note = result.note;
        if (result.blocked === true) {
          notices.push(note ? `「${original.name}」${note}` : `「${original.name}」无法发送，已跳过。`);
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
        } else {
          const mat = await materializeReadableFile(original);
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
      prepared.push({ file, kind, shrunk });
    }
    if (prepared.length === 0) {
      if (isCurrent()) setAttachError(notices.join(' '));
      return;
    }
    // 上限按**该 Bot 自己的**列表算；两个 Bot 各带 8 个互不影响。
    const next = [...readAttachments(bucketsRef.current, botId)];
    for (const item of prepared) {
      if (next.length >= MAX_ATTACHMENTS) {
        if (isCurrent()) setAttachError(`一次最多 ${MAX_ATTACHMENTS} 个文件。`);
        break;
      }
      next.push({
        id: `${Date.now()}-${next.length}-${item.file.name}`,
        file: item.file,
        kind: item.kind,
        shrunk: item.shrunk,
        previewUrl: item.kind === 'image' && canBrowserPreviewImage(item.file) ? URL.createObjectURL(item.file) : undefined,
      });
    }
    bucketsRef.current = writeAttachments(bucketsRef.current, botId, next);
    if (isCurrent()) setPendingFiles(next);
    if (notices.length > 0 && isCurrent()) setAttachError(notices.join(' '));
  }, [activeBot?.id]);

  const removePending = useCallback((id: string) => {
    const botId = currentBotIdRef.current;
    const { buckets, removed, items } = removeAttachment(bucketsRef.current, botId, id);
    bucketsRef.current = buckets;
    // 只有这里（用户显式移除）和「发送成功」「组件卸载」回收 Object URL。去重：从桶里摘掉后
    // 它就再也不会被 revoke 第二次，别在这里之外再对同一份 previewUrl 调 revoke。
    if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
    if (currentBotIdRef.current === botId) setPendingFiles(items);
  }, []);

  const handleSendText = useCallback(async (text: string, forcedMode?: SendMode) => {
    // 发送目标在按下 Enter 那一刻定死：await 期间用户可能已经切到别的 Bot。
    const botId = activeBot?.id;
    const files = pendingFiles.map((item) => item.file);
    if ((!text && files.length === 0) || sending || !activeBot) return;

    onBeforeSend?.();

    // 先把这个 Bot 的列表从桶里摘出来：成功就回收，失败原样放回**这个** Bot（不落到别人头上）。
    const taken = takeAttachments(bucketsRef.current, botId);
    bucketsRef.current = taken.buckets;
    const snapshot = taken.taken;
    if (currentBotIdRef.current === botId) setPendingFiles([]);
    setAttachError('');

    setSending(true);
    try {
      await onSendMessage(text, forcedMode, files);
      for (const item of snapshot) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    } catch (error) {
      bucketsRef.current = writeAttachments(bucketsRef.current, botId, snapshot);
      if (currentBotIdRef.current === botId) {
        setPendingFiles(snapshot);
        // 发送失败的原因就近显示在输入框下方（与附件校验共用那条 `role="alert"` 提示），不弹浏览器原生弹窗。
        setAttachError(sendErrorMessage(error));
      }
      throw error;
    } finally {
      setSending(false);
    }
  }, [pendingFiles, sending, activeBot, onBeforeSend, onSendMessage]);

  const imagePendingFiles = useMemo(
    () => pendingFiles.filter((f) => f.kind === 'image' && f.previewUrl && !brokenPreviews[f.id]),
    [pendingFiles, brokenPreviews]
  );

  const attachmentsNode = useMemo(() => {
    if (pendingFiles.length === 0) return null;

    return (
      <ul className="flex flex-wrap gap-1.5 px-1 pb-2">
        {pendingFiles.map((item) => {
          const hasPreview = Boolean(item.previewUrl && !brokenPreviews[item.id]);
          const imageIndex = item.kind === 'image' && hasPreview
            ? imagePendingFiles.findIndex((f) => f.id === item.id)
            : -1;

          return (
            <li
              key={item.id}
              className="flex items-center gap-1.5 max-w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] pl-1 pr-1.5 py-1"
            >
              {hasPreview ? (
                <Hint label="点击查看大图">
                  <button
                    type="button"
                    onClick={() => {
                      if (imageIndex >= 0 && onOpenLightbox) {
                        const images: ThreadAttachment[] = imagePendingFiles.map((f) => ({
                          name: f.file.name,
                          kind: 'image' as const,
                          url: f.previewUrl!,
                        }));
                        onOpenLightbox(images, imageIndex);
                      }
                    }}
                    className="cursor-zoom-in block flex-shrink-0"
                    aria-label={`查看图片 ${item.file.name}`}
                  >
                    <img
                      src={item.previewUrl}
                      alt=""
                      onError={() => setBrokenPreviews((prev) => (prev[item.id] ? prev : { ...prev, [item.id]: true }))}
                      className="w-8 h-8 rounded-lg object-cover hover:opacity-90 transition-opacity"
                    />
                  </button>
                </Hint>
              ) : (
                <span className="w-8 h-8 rounded-lg bg-[var(--bg-hover)] text-[var(--text-secondary)] flex items-center justify-center">
                  {item.kind === 'image' ? <ImageIcon className="w-3.5 h-3.5" /> : <FileText className="w-3.5 h-3.5" />}
                </span>
              )}
              <span className="truncate max-w-[160px] text-[11px] text-[var(--text-primary)]">{item.file.name}</span>
              {item.shrunk && (
                <Hint label={`已自动等比压缩到 ${MAX_IMAGE_EDGE}px 以内`}>
                  <span className="shrink-0 rounded-full bg-emerald-500/12 px-1.5 text-[10px] leading-4 text-emerald-700 dark:text-emerald-300">
                    已压缩
                  </span>
                </Hint>
              )}
              <button
                type="button"
                onClick={() => removePending(item.id)}
                className="w-5 h-5 rounded-full flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                aria-label={`移除 ${item.file.name}`}
              >
                <X className="w-3 h-3" />
              </button>
            </li>
          );
        })}
      </ul>
    );
  }, [pendingFiles, brokenPreviews, imagePendingFiles, onOpenLightbox, removePending]);

  const placeholder = running
    ? `给 ${activeBot?.name || '智能体'} 发消息（生成中）...`
    : `给 ${activeBot?.name || '智能体'} 发消息...`;

  return (
    <div>
      <Composer
        disabled={!activeBot}
        draftKey={activeBot?.id}
        sending={sending}
        pendingCount={pendingFiles.length}
        running={running}
        onAbort={onAbort}
        attachError={attachError}
        placeholder={placeholder}
        onSend={handleSendText}
        onFiles={(files, directories) => void addFiles(files, directories)}
        onDropRejected={(message) => setAttachError(message)}
        attachments={attachmentsNode}
        modelsAvailable={availableModels.length > 0}
        onOpenProviders={onOpenProviders}
        onSlashNewTopic={onSlashNewTopic}
        onSlashStopAll={onSlashStopAll}
        onSlashSchedule={onSlashSchedule}
        onSlashSettings={onSlashSettings}
        modelSelector={
          <ModelSelector
            activeBot={activeBot}
            availableModels={availableModels}
            onUpdateBot={onUpdateBot}
          />
        }
      />

      <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)] px-2 sm:px-3 pt-1.5 select-none">
        <span className="hidden sm:inline font-mono opacity-80">
          输入 / 查看快捷指令
        </span>
        <span className="ml-auto">
          <span className="hidden sm:inline">
            {running
              ? 'Enter 排队，Shift+Enter 换行'
              : 'Enter 发送，Shift+Enter 换行'}
            <span className="mx-1.5">·</span>
          </span>
          <span>长文本粘贴会存成文件</span>
        </span>
      </div>
    </div>
  );
});

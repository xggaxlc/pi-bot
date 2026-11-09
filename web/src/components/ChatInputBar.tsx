import React, { useState, useCallback, useMemo } from 'react';
import { BotConfig, ModelInfo, SendMode, ThreadAttachment } from '../types';
import { Composer } from './Composer';
import { ModelSelector } from './ModelSelector';
import { Hint } from './Tooltip';
import { FileText, X } from 'lucide-react';
import { attachmentError, classifyFile, MAX_ATTACHMENTS, type AttachmentKind } from '../lib/attachments';
import { MAX_IMAGE_EDGE, shrinkImage } from '../lib/imageShrink';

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
}) => {
  const [pendingFiles, setPendingFiles] = useState<PendingAttachment[]>([]);
  const [attachError, setAttachError] = useState('');
  const [sending, setSending] = useState(false);

  const addFiles = useCallback(async (list: File[]) => {
    if (list.length === 0) return;
    setAttachError('');
    const notices: string[] = [];
    const prepared: Array<{ file: File; kind: AttachmentKind; shrunk: boolean }> = [];
    for (const original of list) {
      const kind = classifyFile(original);
      let file = original;
      let shrunk = false;
      let note: string | undefined;
      if (kind === 'image') {
        const result = await shrinkImage(original);
        file = result.file;
        shrunk = result.shrunk;
        note = result.note;
        if (result.blocked === true) {
          notices.push(note ? `「${original.name}」${note}` : `「${original.name}」无法发送，已跳过。`);
          continue;
        }
      }
      const problem = attachmentError(file, kind);
      if (problem || !kind) {
        notices.push(note ? `${problem ?? ''} ${note}`.trim() : problem ?? `不支持「${original.name}」。`);
        continue;
      }
      if (note) notices.push(`「${original.name}」${note}`);
      prepared.push({ file, kind, shrunk });
    }
    if (prepared.length === 0) {
      setAttachError(notices.join(' '));
      return;
    }
    setPendingFiles((current) => {
      const next = [...current];
      for (const item of prepared) {
        if (next.length >= MAX_ATTACHMENTS) {
          setAttachError(`一次最多 ${MAX_ATTACHMENTS} 个文件。`);
          break;
        }
        next.push({
          id: `${Date.now()}-${next.length}-${item.file.name}`,
          file: item.file,
          kind: item.kind,
          shrunk: item.shrunk,
          previewUrl: item.kind === 'image' ? URL.createObjectURL(item.file) : undefined,
        });
      }
      return next;
    });
    if (notices.length > 0) setAttachError(notices.join(' '));
  }, []);

  const removePending = useCallback((id: string) => {
    setPendingFiles((current) => {
      const found = current.find((item) => item.id === id);
      if (found?.previewUrl) URL.revokeObjectURL(found.previewUrl);
      return current.filter((item) => item.id !== id);
    });
  }, []);

  const handleSendText = useCallback(async (text: string, forcedMode?: SendMode) => {
    const files = pendingFiles.map((item) => item.file);
    if ((!text && files.length === 0) || sending || !activeBot) return;

    onBeforeSend?.();

    const snapshot = pendingFiles;
    setPendingFiles([]);
    setAttachError('');

    setSending(true);
    try {
      await onSendMessage(text, forcedMode, files);
      for (const item of snapshot) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    } catch (error) {
      setPendingFiles(snapshot);
      throw error;
    } finally {
      setSending(false);
    }
  }, [pendingFiles, sending, activeBot, onBeforeSend, onSendMessage]);

  const imagePendingFiles = useMemo(
    () => pendingFiles.filter((f) => f.kind === 'image' && f.previewUrl),
    [pendingFiles]
  );

  const attachmentsNode = useMemo(() => {
    if (pendingFiles.length === 0) return null;

    return (
      <ul className="flex flex-wrap gap-1.5 px-1 pb-2">
        {pendingFiles.map((item) => {
          const imageIndex = item.kind === 'image' && item.previewUrl
            ? imagePendingFiles.findIndex((f) => f.id === item.id)
            : -1;

          return (
            <li
              key={item.id}
              className="flex items-center gap-1.5 max-w-full rounded-xl border border-zinc-200 bg-zinc-50 pl-1 pr-1 py-1"
            >
              {item.previewUrl ? (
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
                      className="w-8 h-8 rounded-lg object-cover hover:opacity-90 transition-opacity"
                    />
                  </button>
                </Hint>
              ) : (
                <span className="w-8 h-8 rounded-lg bg-zinc-200 text-zinc-500 flex items-center justify-center">
                  <FileText className="w-3.5 h-3.5" />
                </span>
              )}
              <span className="truncate max-w-[160px] text-[11px] text-zinc-700">{item.file.name}</span>
              {item.shrunk && (
                <Hint label={`已自动等比压缩到 ${MAX_IMAGE_EDGE}px 以内`}>
                  <span className="shrink-0 rounded-full bg-emerald-50 px-1 text-[10px] leading-4 text-emerald-700">
                    已压缩
                  </span>
                </Hint>
              )}
              <button
                type="button"
                onClick={() => removePending(item.id)}
                className="w-5 h-5 rounded-full flex items-center justify-center text-zinc-400 hover:text-zinc-700 hover:bg-zinc-200"
                aria-label={`移除 ${item.file.name}`}
              >
                <X className="w-3 h-3" />
              </button>
            </li>
          );
        })}
      </ul>
    );
  }, [pendingFiles, imagePendingFiles, onOpenLightbox, removePending]);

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
        onFiles={(files) => void addFiles(files)}
        attachments={attachmentsNode}
        modelSelector={
          <ModelSelector
            activeBot={activeBot}
            availableModels={availableModels}
            onUpdateBot={onUpdateBot}
          />
        }
      />

      <div className="flex items-center justify-end text-[10.5px] text-zinc-400 px-2 sm:px-4 pt-1.5 select-none">
        <span>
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

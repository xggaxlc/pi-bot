import React, { useState } from 'react';
import type { BotConfig, QueuedSubmission, ThreadAttachment } from '../../types';
import { Bot, Clock, Pencil, Sparkles, X, Zap } from 'lucide-react';
import { stripStoredUserSlashCommand } from '../../../../src/contracts/thread.js';
import { Hint } from '../../components/Tooltip';
import { queuedRowLead } from '../../lib/botMessageKind';

export interface QueuedMessageRowProps {
  item: QueuedSubmission;
  allBots: BotConfig[];
  onSteerQueue?: (submissionId: string) => Promise<void> | void;
  onInterruptQueue?: (submissionId: string) => Promise<void> | void;
  onCancelQueue?: (submissionId: string) => Promise<void> | void;
  onStartEdit?: (submissionId: string) => Promise<void> | void;
  editDisabled?: boolean;
  onSaveEdit?: (
    submissionId: string,
    text: string,
    options?: { keepImageUrls?: string[]; removeImageUrls?: string[]; removeImageNames?: string[] },
  ) => Promise<void>;
  onPreviewFullText?: (item: QueuedSubmission) => void;
  onOpenLightbox?: (images: ThreadAttachment[], index: number) => void;
  /** 任务执行控制台中：bot 来源的追加指示也允许操作（干预 / 打断 / 取消）。默认 false 保持主聊天框只读。 */
  allowBotQueueActions?: boolean;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 独立排队消息项（性能隔离）：
 * isEditing、editDraft、待删图片状态收敛在组件内部。
 * 打字、点击编辑只在该组件内部重渲，绝不触发整个 ChatArea 1400 行全量重跑。
 */
export const QueuedMessageRow: React.FC<QueuedMessageRowProps> = React.memo(({
  item,
  allBots,
  onSteerQueue,
  onInterruptQueue,
  onCancelQueue,
  onStartEdit,
  editDisabled = false,
  onSaveEdit,
  onPreviewFullText,
  onOpenLightbox,
  allowBotQueueActions = false,
}) => {
  const [isEditing, setIsEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(item.text);
  const [draftImages, setDraftImages] = useState<ThreadAttachment[]>([]);
  const [saving, setSaving] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  /** 编辑 / 干预 / 打断 / 取消失败的原因，显示在这条排队消息下面（`role="alert"`），不弹浏览器原生弹窗。 */
  const [actionError, setActionError] = useState('');

  React.useEffect(() => {
    if (!isEditing) {
      setEditDraft(item.text);
      setDraftImages((item.attachments ?? []).filter((a) => a.kind === 'image' && Boolean(a.url)));
    }
  }, [item.text, item.attachments, isEditing]);

  const handleStartEdit = () => {
    setEditDraft(item.text);
    setDraftImages((item.attachments ?? []).filter((a) => a.kind === 'image' && Boolean(a.url)));
    setIsEditing(true);
  };

  const handleCancelEdit = () => {
    setActionError('');
    setIsEditing(false);
    setEditDraft(item.text);
    setDraftImages((item.attachments ?? []).filter((a) => a.kind === 'image' && Boolean(a.url)));
  };

  const handleRemoveDraftImage = (url: string) => {
    setDraftImages((prev) => prev.filter((img) => img.url !== url));
  };

  const handleSave = async () => {
    const trimmed = editDraft.trim();
    if (!trimmed || !onSaveEdit || saving) return;
    setSaving(true);
    setActionError('');
    try {
      const keepImageUrls = draftImages.map((img) => img.url);
      const removedUrls = (item.attachments ?? [])
        .filter((a) => a.kind === 'image' && a.url && !keepImageUrls.includes(a.url))
        .map((a) => a.url);
      await onSaveEdit(item.id, trimmed, {
        keepImageUrls,
        removeImageUrls: removedUrls.length > 0 ? removedUrls : undefined,
      });
      setIsEditing(false);
    } catch (err) {
      // 失败保留编辑态供重试
      setActionError(`修改排队消息失败: ${errorText(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const runRowAction = async (label: string, fn?: (id: string) => Promise<void> | void) => {
    if (!fn || busyAction) return;
    setBusyAction(true);
    setActionError('');
    try {
      await fn(item.id);
    } catch (err) {
      setActionError(`${label}失败: ${errorText(err)}`);
    } finally {
      setBusyAction(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    e.preventDefault();
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    void handleSave();
  };

  if (isEditing) {
    return (
      <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-2 shadow-xs space-y-1.5">
        {draftImages.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {draftImages.map((image, index) => (
              <div key={image.url} className="relative group/thumb flex-shrink-0">
                <Hint label="点击查看大图">
                  <button
                    type="button"
                    onClick={() => onOpenLightbox?.(draftImages, index)}
                    className="cursor-zoom-in block"
                    aria-label={`放大预览 ${image.name}`}
                  >
                    <img
                      src={image.url}
                      alt={image.name}
                      loading="lazy"
                      className="w-7 h-7 rounded-[var(--radius-xs)] object-cover border border-[var(--border-subtle)] hover:opacity-90 transition-opacity"
                    />
                  </button>
                </Hint>
                <Hint label={`移除图片 ${image.name}`}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleRemoveDraftImage(image.url);
                    }}
                    className="absolute -top-1.5 -right-1.5 w-4 h-4 bg-stone-700 hover:bg-stone-900 text-white rounded-full flex items-center justify-center shadow-xs transition-colors"
                    aria-label={`移除图片 ${image.name}`}
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </Hint>
              </div>
            ))}
            <span className="text-[11px] text-[var(--text-muted)]">点击查看大图，右上角可移除</span>
          </div>
        )}
        <label htmlFor={`queue-edit-${item.id}`} className="sr-only">编辑排队消息</label>
        <textarea
          id={`queue-edit-${item.id}`}
          value={editDraft}
          onChange={(e) => setEditDraft(e.target.value)}
          onKeyDown={handleKeyDown}
          rows={2}
          className="w-full bg-[var(--bg-surface)] border border-[var(--border-strong)] rounded-[var(--radius-sm)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none resize-y focus:border-[var(--accent-brand)]"
        />
        {actionError && (
          <p role="alert" className="px-0.5 text-[11px] text-rose-600 dark:text-rose-400 break-words">{actionError}</p>
        )}
        <div className="flex justify-end gap-1.5">
          <button
            type="button"
            onClick={handleCancelEdit}
            disabled={saving}
            className="px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] rounded-full whitespace-nowrap shrink-0 cursor-pointer"
          >
            取消编辑
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={!editDraft.trim() || saving}
            className="px-2.5 py-0.5 text-[11px] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] rounded-full disabled:bg-[var(--bg-surface-2)] disabled:text-[var(--text-muted)] whitespace-nowrap shrink-0 cursor-pointer"
          >
            {saving ? '保存中...' : '保存'}
          </button>
        </div>
      </div>
    );
  }

  const pending = item.id.startsWith('temp-queue-');
  const isSteerMode = item.mode === 'steer';
  const origin = item.origin ?? 'user';
  const readOnly = origin === 'system' || (origin === 'bot' && !allowBotQueueActions);
  const fromName =
    origin === 'bot'
      ? item.from
        ? allBots.find((bot) => bot.id === item.from)?.name ?? item.from
        : '未知发送方'
      : '';
  const queueImages = (item.attachments ?? []).filter(
    (attachment) => attachment.kind === 'image' && attachment.url,
  );
  const shownImages = queueImages.slice(0, 3);
  const extraImageCount = queueImages.length - shownImages.length;
  // 抬头与落地行同一套判据（D123 / D222）：带 `notice` 的就是平台自己的通知（分身回执 / 后台回合结束 / 合并回执），
  // 自投递（`from === to`）也是。两者都不许画成「收到 <这只 Bot> 的消息」——那读起来是它在给自己发消息。
  const queueLead = queuedRowLead(item, fromName);

  const row = (
    <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 shadow-xs flex items-center gap-2 text-xs">
      {shownImages.length > 0 && (
        <div className="flex items-center gap-1 flex-shrink-0">
          {shownImages.map((image, imageIndex) => (
            <Hint key={image.url} label="查看大图">
              <button
                type="button"
                onClick={() => onOpenLightbox?.(queueImages, imageIndex)}
                aria-label={`查看图片 ${image.name}`}
                className="cursor-zoom-in hover:opacity-90 transition-opacity flex-shrink-0"
              >
                <img
                  src={image.url}
                  alt={image.name}
                  loading="lazy"
                  className="w-6 h-6 rounded-[var(--radius-xs)] object-cover"
                />
              </button>
            </Hint>
          ))}
          {extraImageCount > 0 && (
            <Hint label="查看全部图片">
              <button
                type="button"
                onClick={() => onOpenLightbox?.(queueImages, shownImages.length)}
                aria-label={`查看其余 ${extraImageCount} 张图片`}
                className="w-6 h-6 rounded-[var(--radius-xs)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] text-[10px] flex items-center justify-center flex-shrink-0 cursor-zoom-in hover:bg-[var(--bg-active)] transition-colors"
              >
                +{extraImageCount}
              </button>
            </Hint>
          )}
        </div>
      )}

      {origin === 'bot' && (
        <span className="shrink-0 text-[11px] text-[var(--text-muted)] whitespace-nowrap">
          {queueLead}{isSteerMode || allowBotQueueActions ? '' : '（排队中）'}
        </span>
      )}

      {origin === 'system' ? (
        <div className="flex-1 min-w-0 px-1 py-0.5 text-xs text-[var(--text-primary)] leading-relaxed truncate">
          {item.text}
        </div>
      ) : (
        <Hint label="查看完整内容">
          <button
            aria-label="查看完整内容"
            type="button"
            onClick={() => onPreviewFullText?.(item)}
            className="flex-1 min-w-0 -mx-1 px-1 py-0.5 rounded-[var(--radius-xs)] text-left text-xs text-[var(--text-primary)] leading-relaxed truncate cursor-pointer hover:bg-[var(--bg-hover)] transition-colors flex items-center gap-1.5"
          >
            {(() => {
              const slashCommand = item.slashCommand;
              const stripped = slashCommand ? stripStoredUserSlashCommand(item.text, slashCommand) : null;
              if (!slashCommand || !stripped) {
                return <span className="truncate">{item.text}</span>;
              }
              return (
                <>
                  <span
                    data-queued-slash-command={slashCommand.kind}
                    className="inline-flex items-center gap-1 shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]"
                  >
                    {slashCommand.kind === 'acp' ? (
                      <Bot className="w-3 h-3 shrink-0 text-[var(--accent-brand)]" aria-hidden="true" />
                    ) : (
                      <Sparkles className="w-3 h-3 shrink-0 text-[var(--accent-brand)]" aria-hidden="true" />
                    )}
                    <span>{slashCommand.label || slashCommand.name}</span>
                  </span>
                  {stripped.body ? <span className="truncate">{stripped.body}</span> : null}
                </>
              );
            })()}
          </button>
        </Hint>
      )}

      <div className="flex items-center gap-1 shrink-0">
        {readOnly ? (
          isSteerMode ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/25 rounded-full text-[11px] whitespace-nowrap shrink-0">
              <Zap className="w-3 h-3 shrink-0" />
              <span>干预中</span>
            </span>
          ) : origin === 'system' ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-[var(--bg-surface-2)] text-[var(--text-secondary)] rounded-full text-[11px] whitespace-nowrap shrink-0">
              <Clock className="w-3 h-3 shrink-0" />
              <span>排队中</span>
            </span>
          ) : null
        ) : (
          <>
            {isSteerMode ? (
              <span
                title="steer：当前工具轮结束后处理"
                className="inline-flex items-center gap-1 px-2 py-0.5 bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/25 rounded-full text-[11px] whitespace-nowrap shrink-0"
              >
                <Zap className="w-3 h-3 shrink-0" />
                <span>干预中</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-[var(--bg-surface-2)] text-[var(--text-secondary)] rounded-full text-[11px] whitespace-nowrap shrink-0">
                <Clock className="w-3 h-3 shrink-0" />
                <span>排队中</span>
              </span>
            )}

            {Boolean(onStartEdit || onSaveEdit) && (
              <Hint
                label={
                  pending
                    ? '同步后可编辑'
                    : editDisabled
                      ? '请先保存或取消当前正在编辑的排队消息'
                      : '回填到输入框编辑（可传图/增删文件）'
                }
              >
                <button
                  type="button"
                  disabled={pending || busyAction || editDisabled || (!onStartEdit && !onSaveEdit)}
                  onClick={() => {
                    if (onStartEdit) {
                      void runRowAction('编辑排队消息', onStartEdit);
                    } else {
                      handleStartEdit();
                    }
                  }}
                  className="inline-flex items-center gap-0.5 px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] rounded-full disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Pencil className="w-3 h-3 shrink-0" />
                  <span>编辑</span>
                </button>
              </Hint>
            )}

            {!isSteerMode && onSteerQueue && (
              <Hint label="当前轮工具调用结束后立即处理这条消息">
                <button
                  type="button"
                  disabled={pending || busyAction}
                  onClick={() => void runRowAction('切换干预', onSteerQueue)}
                  className="px-2 py-0.5 text-[11px] text-amber-700 dark:text-amber-300 hover:bg-amber-500/10 rounded-full disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  干预
                </button>
              </Hint>
            )}

            {onInterruptQueue && (
              <Hint label="停掉当前回复，马上执行这条排队消息">
                <button
                  type="button"
                  disabled={pending || busyAction}
                  onClick={() => void runRowAction('打断排队消息', onInterruptQueue)}
                  className="px-2 py-0.5 text-[11px] text-amber-800 dark:text-amber-200 hover:bg-amber-500/10 rounded-full disabled:opacity-40 font-medium whitespace-nowrap shrink-0 cursor-pointer"
                >
                  打断
                </button>
              </Hint>
            )}

            {onCancelQueue && (
              <Hint label="取消这条消息">
                <button
                  type="button"
                  disabled={pending || busyAction}
                  onClick={() => void runRowAction('取消排队消息', onCancelQueue)}
                  className="inline-flex items-center px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] rounded-full disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <X className="w-3 h-3 shrink-0" />
                  <span className="sr-only">取消</span>
                </button>
              </Hint>
            )}
          </>
        )}
      </div>
    </div>
  );

  if (!actionError) return row;
  return (
    <div className="space-y-1">
      {row}
      <p role="alert" className="px-2.5 text-[11px] text-rose-600 dark:text-rose-400 break-words">{actionError}</p>
    </div>
  );
});

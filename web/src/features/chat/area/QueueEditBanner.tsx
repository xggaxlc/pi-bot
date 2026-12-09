import React from 'react';
import { Info, Pencil, X } from 'lucide-react';
import { useI18n } from '../../../lib/i18n';

export interface QueueEditBannerProps {
  mode: 'steer' | 'followUp';
  busy: boolean;
  waitingForUser?: boolean;
  cancelling?: boolean;
  error?: string | null;
  /** 一次性提示（例：从服务端留底恢复的「上次编辑未保存，已恢复」）。 */
  notice?: string | null;
  onCancel: () => void;
  onDismissError?: () => void;
  onDismissNotice?: () => void;
}

/**
 * 输入框上方「正在编辑原排队消息」提示条：
 * - Bot 仍在忙（或卡片 hold 等待中）：提示保存后将放回原队列位置；
 * - Bot 已变空闲：实时切换文案提示「发送将直接开始处理」，绝不替用户自动发出半成品。
 */
export const QueueEditBanner: React.FC<QueueEditBannerProps> = ({
  mode,
  busy,
  waitingForUser = false,
  cancelling = false,
  error = null,
  notice = null,
  onCancel,
  onDismissError,
  onDismissNotice,
}) => {
  const { t } = useI18n();
  const modeLabel = mode === 'steer' ? t('chat.queue.modeSteer') : t('chat.queue.modeQueued');
  return (
    <div className="mb-1.5 space-y-1">
      <div
        className={`flex items-center justify-between gap-2 rounded-md border px-3 py-1.5 text-xs ${
          busy
            ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200'
            : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200'
        }`}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <Pencil className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">
            {busy
              ? t('chat.queue.editingPrefix', { mode: modeLabel, tail: waitingForUser ? t('chat.queue.editWaiting') : t('chat.queue.editBusyReturn') })
              : t('chat.queue.editingIdle')}
          </span>
        </div>
        <button
          type="button"
          disabled={cancelling}
          onClick={onCancel}
          className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer whitespace-nowrap"
        >
          {cancelling ? t('chat.queue.restoring') : t('chat.queue.cancelEdit')}
        </button>
      </div>
      {notice && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-md border border-sky-500/30 bg-sky-500/10 px-3 py-1 text-[11px] text-sky-800 dark:text-sky-200"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Info className="h-3 w-3 shrink-0" />
            <span className="min-w-0 break-words">{notice}</span>
          </span>
          {onDismissNotice && (
            <button
              type="button"
              aria-label={t('chat.queue.closeNoticeAria')}
              onClick={onDismissNotice}
              className="shrink-0 rounded p-0.5 hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-1 text-[11px] text-rose-700 dark:text-rose-300"
        >
          <span className="min-w-0 break-words">{error}</span>
          {onDismissError && (
            <button
              type="button"
              aria-label={t('chat.queue.closeErrorAria')}
              onClick={onDismissError}
              className="shrink-0 rounded p-0.5 hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      )}
    </div>
  );
};

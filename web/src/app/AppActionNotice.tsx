import React from 'react';
import { X } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import { TOAST_EXIT_MS, usePresenceValue } from '../lib/usePresence';
import { clearActionNotice, useActionNotice } from './actionNoticeStore';

/**
 * Bottom toast for user-triggered action failures (reuses the same visual language
 * as the VS Code open notice in App.tsx without altering existing notice markup).
 */
export const AppActionNotice: React.FC<{ stacked?: boolean }> = ({ stacked = false }) => {
  const { t } = useI18n();
  const noticeState = useActionNotice();
  const presence = usePresenceValue(noticeState, TOAST_EXIT_MS);
  const notice = presence.value;
  if (!notice) return null;

  return (
    <div
      role="alert"
      data-ui="action-error-notice"
      data-tone={notice.tone}
      className={`fixed left-1/2 z-40 flex max-w-[min(92vw,30rem)] -translate-x-1/2 items-center gap-2 rounded-[var(--radius-md)] border border-rose-500/30 bg-[var(--bg-elevated)] px-3 py-2 text-xs text-rose-700 shadow-[var(--shadow-lg)] dark:text-rose-300 ${
        stacked
          ? 'bottom-[calc(4rem+env(safe-area-inset-bottom,0px))]'
          : 'bottom-[calc(1rem+env(safe-area-inset-bottom,0px))]'
      } ${presence.visible ? 'animate-toast-in' : 'animate-toast-out pointer-events-none'}`}
    >
      <span className="min-w-0 flex-1 break-words">{notice.text}</span>
      <button
        type="button"
        aria-label={t('app.notice.close')}
        onClick={clearActionNotice}
        className="shrink-0 rounded p-0.5 hover:bg-[var(--bg-hover)] cursor-pointer"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
};

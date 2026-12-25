import React from 'react';
import { AlertCircle, CheckCircle2, Loader2, Send, Square } from 'lucide-react';
import { useI18n } from '../../../lib/i18n';
import { isTouchDevice } from '../composer/inputPolicy';

interface HandoffInstructionBarProps {
  subagent: boolean;
  isActive: boolean;
  canAppend?: boolean;
  sending: boolean;
  cancelling: boolean;
  instructionText: string;
  actionError: string | null;
  parentBotName?: string;
  onBackToParent?: () => void;
  textareaRef: React.RefObject<HTMLTextAreaElement>;
  onInstructionChange: (text: string) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onSend: () => void;
  onCancel: () => void;
}

/** 底部控制栏：运行中提供中止与人工插话输入；终态后收口为明确的只读提示条，不再留禁用输入框。 */
export const HandoffInstructionBar: React.FC<HandoffInstructionBarProps> = ({
  subagent,
  isActive,
  canAppend = isActive,
  sending,
  cancelling,
  instructionText,
  actionError,
  parentBotName,
  onBackToParent,
  textareaRef,
  onInstructionChange,
  onKeyDown,
  onSend,
  onCancel,
}) => {
  const { t } = useI18n();
  if (!isActive) {
    const owner = parentBotName?.trim() || (subagent ? t('chat.handoff.originalBot') : t('chat.handoff.delegatorDefault'));
    return (
      <div
        data-handoff-terminal-footer=""
        className="border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface)_95%,transparent)] backdrop-blur-xs px-4 py-3 max-sm:pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] select-none"
      >
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] min-w-0">
            <CheckCircle2 className="w-4 h-4 shrink-0 text-[var(--text-muted)]" />
            <span className="min-w-0 break-words">
              {subagent
                ? t('chat.handoff.roundEndedHint', { name: owner })
                : t('chat.handoff.taskEndedHint', { name: owner })}
            </span>
          </div>
          {onBackToParent && (
            <button
              type="button"
              onClick={onBackToParent}
              className="text-xs font-medium text-[var(--accent-brand)] hover:underline transition-colors cursor-pointer shrink-0"
            >
              {t('chat.handoff.backToMain')}
            </button>
          )}
        </div>
        {actionError && (
          <p className="mt-1.5 text-[11px] text-rose-600 dark:text-rose-400 flex items-center gap-1">
            <AlertCircle className="w-3 h-3 shrink-0" />
            <span>{actionError}</span>
          </p>
        )}
      </div>
    );
  }

  const appendAllowed = isActive && canAppend;
  const placeholder = appendAllowed
    ? isTouchDevice()
      ? t('chat.handoff.instrPlaceholderActiveTouch')
      : t('chat.handoff.instrPlaceholderActive')
    : t('chat.handoff.instrPlaceholderQueued');
  return (
    <div className="border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface)_95%,transparent)] backdrop-blur-xs p-3 sm:p-4 max-sm:pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] select-none">
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
        {/* 追加输入框：移动端排在上方独占整行，桌面端位于中间 flex-1 */}
        <div className="order-1 sm:order-2 flex-1 relative min-w-0 w-full">
          <textarea
            ref={textareaRef}
            rows={1}
            disabled={!appendAllowed || sending}
            value={instructionText}
            onChange={(e) => onInstructionChange(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={placeholder}
            className="block w-full min-h-10 resize-none rounded-[var(--radius-md)] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3.5 py-2.5 text-xs leading-[18px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-brand)] focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--accent-brand)_25%,transparent)] disabled:bg-[var(--bg-surface-2)] disabled:text-[var(--text-muted)] transition-all max-h-24 overflow-y-auto"
          />
        </div>

        {/* 操作按钮区：移动端排在下方左右两端（justify-between），桌面端展平为单行（sm:contents） */}
        <div className="order-2 flex items-center justify-between gap-2 w-full sm:contents">
          {/* 立即中止按钮 */}
          <button
            type="button"
            disabled={cancelling}
            onClick={onCancel}
            className="h-10 px-3.5 rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer shrink-0 disabled:opacity-50 sm:order-1"
            title={t('chat.handoff.abortTitle')}
          >
            {cancelling ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Square className="w-3.5 h-3.5 fill-current" />
            )}
            <span>{t('chat.handoff.abortBtn')}</span>
          </button>

          {/* 发送追加按钮 */}
          <button
            type="button"
            disabled={!appendAllowed || sending || !instructionText.trim()}
            onClick={onSend}
            className="h-10 px-4 rounded-[var(--radius-md)] bg-[var(--accent-brand)] hover:brightness-110 text-[var(--accent-brand-fg)] text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer disabled:bg-[var(--bg-surface-2)] disabled:text-[var(--text-muted)] disabled:cursor-not-allowed shrink-0 sm:order-3"
          >
            {sending ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Send className="w-3.5 h-3.5" />
            )}
            <span>{t('chat.handoff.sendAppend')}</span>
          </button>
        </div>
      </div>

      {actionError && (
        <p className="mt-1.5 text-[11px] text-rose-600 dark:text-rose-400 flex items-center gap-1">
          <AlertCircle className="w-3 h-3 shrink-0" />
          <span>{actionError}</span>
        </p>
      )}
    </div>
  );
};

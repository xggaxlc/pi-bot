import React from 'react';
import { AlertCircle, CheckCircle2, Loader2, Send, Square } from 'lucide-react';

interface HandoffInstructionBarProps {
  subagent: boolean;
  isActive: boolean;
  sending: boolean;
  cancelling: boolean;
  instructionText: string;
  actionError: string | null;
  textareaRef: React.RefObject<HTMLTextAreaElement>;
  onInstructionChange: (text: string) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onSend: () => void;
  onCancel: () => void;
}

/** 底部常驻控制与追加输入栏：立即中止按钮、追加指示输入框与发送按钮。 */
export const HandoffInstructionBar: React.FC<HandoffInstructionBarProps> = ({
  subagent,
  isActive,
  sending,
  cancelling,
  instructionText,
  actionError,
  textareaRef,
  onInstructionChange,
  onKeyDown,
  onSend,
  onCancel,
}) => (
  <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 backdrop-blur-xs p-3 sm:p-4 select-none">
    <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
      {/* 追加输入框：移动端排在上方独占整行，桌面端位于中间 flex-1 */}
      {subagent ? (
        <div className="order-1 sm:order-2 flex-1 relative min-w-0 w-full">
          <p className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3.5 py-2.5 text-xs text-[var(--text-secondary)]">
            私有分身不可追加指示。需要改方向就中止它，再开一个新的。
          </p>
        </div>
      ) : (
        <div className="order-1 sm:order-2 flex-1 relative min-w-0 w-full">
          <textarea
            ref={textareaRef}
            rows={1}
            disabled={!isActive || sending}
            value={instructionText}
            onChange={(e) => onInstructionChange(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={
              isActive
                ? '追加补充要求或纠偏指示 (Enter 发送, Shift+Enter 换行)…'
                : '当前任务已完结，不可再追加指示'
            }
            className="block w-full min-h-10 resize-none rounded-[var(--radius-md)] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3.5 py-2.5 text-xs leading-[18px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-brand)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-brand)]/25 disabled:bg-[var(--bg-surface-2)] disabled:text-[var(--text-muted)] transition-all max-h-24 overflow-y-auto"
          />
        </div>
      )}

      {/* 操作按钮区：移动端排在下方左右两端（justify-between），桌面端展平为单行（sm:contents） */}
      <div className="order-2 flex items-center justify-between gap-2 w-full sm:contents">
        {/* 立即中止按钮 */}
        {isActive ? (
          <button
            type="button"
            disabled={cancelling}
            onClick={onCancel}
            className="h-10 px-3.5 rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer shrink-0 disabled:opacity-50 sm:order-1"
            title="立即中止当前任务或分身"
          >
            {cancelling ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Square className="w-3.5 h-3.5 fill-current" />
            )}
            <span>立即中止</span>
          </button>
        ) : (
          <div className="h-10 px-3 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)] text-xs font-medium flex items-center gap-1.5 shrink-0 sm:order-1">
            <CheckCircle2 className="w-3.5 h-3.5" />
            <span>任务已完结</span>
          </div>
        )}

        {/* 发送追加按钮。分身不可寻址，不提供这个入口。 */}
        <button
          type="button"
          disabled={subagent || !isActive || sending || !instructionText.trim()}
          onClick={onSend}
          className="h-10 px-4 rounded-[var(--radius-md)] bg-[var(--accent-brand)] hover:brightness-110 text-[var(--accent-brand-fg)] text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer disabled:bg-[var(--bg-surface-2)] disabled:text-[var(--text-muted)] disabled:cursor-not-allowed shrink-0 sm:order-3"
        >
          {sending ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Send className="w-3.5 h-3.5" />
          )}
          <span>发送追加</span>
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

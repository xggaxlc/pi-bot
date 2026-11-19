import React from 'react';
import { Send, Square } from 'lucide-react';
import { Hint } from '../../../components/Tooltip';

export const NoModelGuideCard: React.FC<{ onOpenProviders?: () => void }> = ({ onOpenProviders }) => (
  <div
    data-testid="no-model-guide"
    className="rounded-2xl border border-amber-300/70 dark:border-amber-700/60 bg-amber-50/80 dark:bg-amber-950/40 px-3.5 py-2.5 text-amber-900 dark:text-amber-100"
  >
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <p className="text-xs font-medium">还没有可用的模型</p>
        <p className="mt-0.5 text-[11px] leading-relaxed text-amber-800 dark:text-amber-200/90">
          先在设置 → 模型厂商里添加一个，再来聊天。
        </p>
      </div>
      {onOpenProviders && (
        <button
          type="button"
          onClick={onOpenProviders}
          className="shrink-0 rounded-lg border border-amber-300 dark:border-amber-700 bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-amber-900 dark:text-amber-100 hover:bg-amber-100/70 dark:hover:bg-amber-900/40 transition-colors cursor-pointer"
        >
          去设置
        </button>
      )}
    </div>
  </div>
);

export const ComposerActionButtons: React.FC<{
  running: boolean;
  hasContent: boolean;
  sending: boolean;
  modelsAvailable: boolean;
  onSubmit: () => void;
  onFollowUp: () => void;
  onAbort?: () => void;
}> = ({ running, hasContent, sending, modelsAvailable, onSubmit, onFollowUp, onAbort }) => (
  <div className="flex items-center gap-1.5 flex-shrink-0">
    {!running ? (
      /* 状态 A：Bot 空闲（!running）：单一发送按钮（有文本时主题强调色高亮，空时灰色不可点） */
      <Hint label="发送">
        <button
          type="button"
          onClick={onSubmit}
          disabled={!hasContent || sending || modelsAvailable === false}
          aria-label="发送"
          className={`w-8 h-8 sm:w-7 sm:h-7 rounded-full flex items-center justify-center transition-all ${
            hasContent && !sending && modelsAvailable !== false
              ? 'bg-[var(--accent-brand)] hover:opacity-90 active:opacity-80 text-[var(--accent-brand-fg)] shadow-xs cursor-pointer'
              : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]/60 cursor-not-allowed'
          }`}
        >
          <Send className="w-3.5 h-3.5" />
          <span className="sr-only">发送</span>
        </button>
      </Hint>
    ) : !hasContent ? (
      /* 状态 B：Bot 运行中且输入框无内容（running && !hasContent）：单一【停止生成】按钮 */
      <Hint label="停止生成">
        <button
          type="button"
          onClick={onAbort}
          aria-label="停止生成"
          className="w-8 h-8 sm:w-7 sm:h-7 rounded-full flex items-center justify-center transition-all bg-[var(--text-primary)] hover:opacity-90 text-[var(--bg-surface)] shadow-xs cursor-pointer"
        >
          <Square className="w-3 h-3 fill-current" />
          <span className="sr-only">停止生成</span>
        </button>
      </Hint>
    ) : (
      /* 状态 C：Bot 运行中且用户输入了内容（running && hasContent）：双按钮并存，权责分明 */
      <>
        <Hint label="停止生成">
          <button
            type="button"
            onClick={onAbort}
            aria-label="停止生成"
            className="w-8 h-8 sm:w-7 sm:h-7 rounded-full flex items-center justify-center transition-all bg-[var(--bg-surface-2)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] border border-[var(--border-subtle)] cursor-pointer"
          >
            <Square className="w-3 h-3 fill-current" />
            <span className="sr-only">停止生成</span>
          </button>
        </Hint>
        <Hint label="加入排队">
          <button
            type="button"
            onClick={onFollowUp}
            disabled={sending || modelsAvailable === false}
            aria-label="加入排队"
            className={`w-8 h-8 sm:w-7 sm:h-7 rounded-full flex items-center justify-center transition-all ${
              sending
                ? 'bg-amber-400/60 text-white cursor-not-allowed'
                : 'bg-amber-500 hover:bg-amber-600 active:bg-amber-700 text-white shadow-xs cursor-pointer'
            }`}
          >
            <Send className="w-3.5 h-3.5" />
            <span className="sr-only">加入排队</span>
          </button>
        </Hint>
      </>
    )}
  </div>
);

import React from 'react';
import { Loader2, Send, Square } from 'lucide-react';
import { Hint } from '../../../components/Tooltip';
import { useI18n } from '../../../lib/i18n';

export const NoModelGuideCard: React.FC<{ onOpenProviders?: () => void }> = ({ onOpenProviders }) => {
  const { t } = useI18n();
  return (
  <div
    data-testid="no-model-guide"
    className="rounded-[var(--radius-lg)] border border-amber-300/70 dark:border-amber-700/60 bg-amber-50/80 dark:bg-amber-950/40 px-3.5 py-2.5 text-amber-900 dark:text-amber-100"
  >
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <p className="text-xs font-medium">{t('chat.composer.noModelTitle')}</p>
        <p className="mt-0.5 text-[11px] leading-relaxed text-amber-800 dark:text-amber-200/90">
          {t('chat.composer.noModelDesc')}
        </p>
      </div>
      {onOpenProviders && (
        <button
          type="button"
          onClick={onOpenProviders}
          className="shrink-0 rounded-[var(--radius-sm)] border border-amber-300 dark:border-amber-700 bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-amber-900 dark:text-amber-100 hover:bg-amber-100/70 dark:hover:bg-amber-900/40 transition-colors cursor-pointer"
        >
          {t('chat.composer.goSettings')}
        </button>
      )}
    </div>
  </div>
);
};

/**
 * 附件还在准备（解码 / 压缩）时**代替**发送按钮的置灰胶囊。
 *
 * 为什么不是「按钮照旧可点、点了再给红字」：手机上一张 12MP 照片要压缩几秒，用户看不出还要等多久，
 * 点一下没反应才知道发不出去 —— 多了一次无效操作。这里直接置灰并把状态写在按钮上（转圈 + 「处理中…」），
 * 用户一眼知道「在忙，等它自己变回发送」。回车路径仍由 `pendingAttachmentSendError()` 兜住（会提示同一件事）。
 */
const PreparingButton: React.FC = () => {
  const { t } = useI18n();
  return (
  <button
    type="button"
    disabled
    data-send-preparing="true"
    aria-label={t('chat.composer.preparingAria')}
    className="h-8 sm:h-7 px-2.5 rounded-full flex items-center justify-center gap-1.5 bg-[var(--bg-surface-2)] text-[color-mix(in_srgb,var(--text-muted)_70%,transparent)] cursor-not-allowed"
  >
    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
    <span className="text-[11px] font-medium whitespace-nowrap">{t('chat.composer.preparingBtn')}</span>
  </button>
);
};

export const ComposerActionButtons: React.FC<{
  running: boolean;
  hasContent: boolean;
  sending: boolean;
  modelsAvailable: boolean;
  /** 有附件还在准备：发送 / 加入排队这两个动作先置灰，显示「处理中…」。 */
  preparing?: boolean;
  /** 正在编辑原排队消息：`busy` 表示会话仍在跑（保存回原队列），`false` 表示已空闲（直接发送）。 */
  queueEditMode?: { busy: boolean; busyAction?: boolean } | null;
  onSubmit: () => void;
  onFollowUp: () => void;
  onAbort?: () => void;
}> = ({ running, hasContent, sending, modelsAvailable, preparing = false, queueEditMode = null, onSubmit, onFollowUp, onAbort }) => {
  const { t } = useI18n();
  return (
  <div className="flex items-center gap-1.5 flex-shrink-0">
    {queueEditMode ? (
      preparing ? (
        <PreparingButton />
      ) : (
        <Hint label={queueEditMode.busy ? t('chat.composer.saveToQueue') : t('chat.composer.send')}>
          <button
            type="button"
            onClick={onSubmit}
            disabled={!hasContent || sending || Boolean(queueEditMode.busyAction) || modelsAvailable === false}
            aria-label={queueEditMode.busy ? t('chat.composer.saveToQueue') : t('chat.composer.send')}
            className={`w-8 h-8 sm:h-7 sm:w-auto sm:px-2.5 rounded-full flex items-center justify-center gap-1 transition-[color,background-color,transform,opacity] duration-150 ${
              hasContent && !sending && !queueEditMode.busyAction && modelsAvailable !== false
                ? queueEditMode.busy
                  ? 'bg-amber-500 hover:bg-amber-600 active:bg-amber-700 active:scale-95 text-white shadow-xs cursor-pointer'
                  : 'bg-[var(--accent-brand-fill,var(--accent-brand))] hover:opacity-90 active:opacity-80 active:scale-95 text-[var(--accent-brand-fg)] shadow-xs cursor-pointer'
                : 'bg-[var(--bg-surface-2)] text-[color-mix(in_srgb,var(--text-muted)_60%,transparent)] cursor-not-allowed'
            }`}
          >
            <Send className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden sm:inline text-[11px] font-medium whitespace-nowrap">
              {queueEditMode.busy ? t('chat.composer.saveQueueShort') : t('chat.composer.send')}
            </span>
            <span className="sr-only">{queueEditMode.busy ? t('chat.composer.saveToQueue') : t('chat.composer.send')}</span>
          </button>
        </Hint>
      )
    ) : !running && preparing ? (
      /* 状态 A'：Bot 空闲、但附件还在准备：置灰胶囊代替发送（见 `PreparingButton`） */
      <PreparingButton />
    ) : !running ? (
      /* 状态 A：Bot 空闲（!running）：单一发送按钮（有文本时主题强调色高亮，空时灰色不可点） */
      <Hint label={t('chat.composer.send')}>
        <button
          type="button"
          onClick={onSubmit}
          disabled={!hasContent || sending || modelsAvailable === false}
          aria-label={t('chat.composer.send')}
          className={`w-8 h-8 sm:w-7 sm:h-7 rounded-full flex items-center justify-center transition-[color,background-color,transform,opacity] duration-150 ${
            hasContent && !sending && modelsAvailable !== false
              ? 'bg-[var(--accent-brand-fill,var(--accent-brand))] hover:opacity-90 active:opacity-80 active:scale-95 text-[var(--accent-brand-fg)] shadow-xs cursor-pointer'
              : 'bg-[var(--bg-surface-2)] text-[color-mix(in_srgb,var(--text-muted)_60%,transparent)] cursor-not-allowed'
          }`}
        >
          <Send className="w-3.5 h-3.5" />
          <span className="sr-only">{t('chat.composer.send')}</span>
        </button>
      </Hint>
    ) : !hasContent ? (
      /* 状态 B：Bot 运行中且输入框无内容（running && !hasContent）：单一【停止生成】按钮 */
      <Hint label={t('chat.composer.stop')}>
        <button
          type="button"
          onClick={onAbort}
          aria-label={t('chat.composer.stop')}
          className="w-8 h-8 sm:w-7 sm:h-7 rounded-full flex items-center justify-center transition-[color,background-color,transform,opacity] duration-150 active:scale-95 bg-[var(--text-primary)] hover:opacity-90 text-[var(--bg-surface)] shadow-xs cursor-pointer"
        >
          <Square className="w-3 h-3 fill-current" />
          <span className="sr-only">{t('chat.composer.stop')}</span>
        </button>
      </Hint>
    ) : (
      /* 状态 C：Bot 运行中且用户输入了内容（running && hasContent）：双按钮并存，权责分明 */
      <>
        <Hint label={t('chat.composer.stop')}>
          <button
            type="button"
            onClick={onAbort}
            aria-label={t('chat.composer.stop')}
            className="w-8 h-8 sm:w-7 sm:h-7 rounded-full flex items-center justify-center transition-[color,background-color,transform,opacity] duration-150 active:scale-95 bg-[var(--bg-surface-2)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] border border-[var(--border-subtle)] cursor-pointer"
          >
            <Square className="w-3 h-3 fill-current" />
            <span className="sr-only">{t('chat.composer.stop')}</span>
          </button>
        </Hint>
        {preparing ? (
          <PreparingButton />
        ) : (
        <Hint label={t('chat.composer.queue')}>
          <button
            type="button"
            onClick={onFollowUp}
            disabled={sending || modelsAvailable === false}
            aria-label={t('chat.composer.queue')}
            className={`w-8 h-8 sm:w-7 sm:h-7 rounded-full flex items-center justify-center transition-[color,background-color,transform,opacity] duration-150 ${
              sending || modelsAvailable === false
                ? 'bg-amber-400/60 text-white cursor-not-allowed'
                : 'bg-amber-500 hover:bg-amber-600 active:bg-amber-700 active:scale-95 text-white shadow-xs cursor-pointer'
            }`}
          >
            <Send className="w-3.5 h-3.5" />
            <span className="sr-only">{t('chat.composer.queue')}</span>
          </button>
        </Hint>
        )}
      </>
    )}
  </div>
);
};

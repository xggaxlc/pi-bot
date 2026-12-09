import React, { useCallback, useState } from 'react';
import { AlertCircle, CheckCircle2, Download, Loader2 } from 'lucide-react';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import type { BotConfig } from '../../types';
import { exportBotsZip } from './api';
import { saveBlob } from './download';
import {
  applyConversationRange,
  getConversationRangeOptions,
  conversationRangeOf,
  exportBarHint,
  exportButtonLabel,
  exportDisabledReason,
  getExportIncludeOptions,
  initialExportState,
  invertSelected,
  selectAllIds,
  selectedCountText,
  toggleSelectedId,
  transferErrorView,
  type TransferIncludeToggleKey,
} from './logic';
import type { ConversationRangePreset, ExportPanelState } from './types';
import { useI18n } from '../../lib/i18n';

/**
 * 导出面板（规格 §5）：Bot 多选（全选 / 反选）+ 记忆 / 技能 / 会话三项 + 导出按钮。
 *
 * 拆成容器 {@link ExportPanel}（发请求、管状态）与纯展示 {@link ExportPanelView}（状态进、HTML 出）：
 * `renderToStaticMarkup` 不跑 effect、点不了按钮，展示层的每条判定都得能从 props 直接喂出来。
 */

export interface ExportPanelViewProps {
  bots: BotConfig[];
  state: ExportPanelState;
  onToggleBot: (id: string) => void;
  onToggleAll: () => void;
  onInvert: () => void;
  onToggleInclude: (key: TransferIncludeToggleKey) => void;
  onChangeConversationRange?: (range: ConversationRangePreset) => void;
  onExport: () => void;
}

export const ExportPanelView: React.FC<ExportPanelViewProps> = ({
  bots,
  state,
  onToggleBot,
  onToggleAll,
  onInvert,
  onToggleInclude,
  onChangeConversationRange,
  onExport,
}) => {
  const botIds = new Set(bots.map((bot) => bot.id));
  const chosen = state.selectedIds.filter((id) => botIds.has(id));
  const { t } = useI18n();
  const selected = new Set(chosen);
  const pending = state.status === 'pending';
  const disabledReason = exportDisabledReason({
    selectedCount: chosen.length,
    botCount: bots.length,
    pending,
  });

  return (
    <section
      data-testid="transfer-export"
      className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-[var(--shadow-xs)]"
    >
      <div className="px-4 pt-4 pb-2">
        <h3 className="text-xs font-semibold text-[var(--text-primary)]">{t('transfer.export.title')}</h3>
        <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
          {t('transfer.export.desc')}
          <span className="text-[var(--text-secondary)]">{t('transfer.export.excludes')}</span>.
        </p>
      </div>

      {bots.length === 0 ? (
        <p data-testid="transfer-export-empty" className="px-4 pb-4 text-[11px] text-[var(--text-muted)]">
          {t('transfer.export.empty')}
        </p>
      ) : (
        <>
          <div className="flex items-center justify-between gap-2 px-4 pb-2">
            <span
              data-testid="transfer-export-selected-count"
              className="text-[11px] tabular-nums text-[var(--text-secondary)]"
            >
              {selectedCountText(chosen.length, bots.length)}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={onToggleAll}
                disabled={pending}
                className="cursor-pointer rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('transfer.export.selectAll')}
              </button>
              <button
                type="button"
                onClick={onInvert}
                disabled={pending}
                className="cursor-pointer rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('transfer.export.invert')}
              </button>
            </div>
          </div>

          <ul
            data-testid="transfer-export-bots"
            className="max-h-[240px] divide-y divide-[var(--border-subtle)] overflow-y-auto overscroll-contain border-y border-[var(--border-subtle)]"
          >
            {bots.map((bot) => (
              <li key={bot.id} className="min-w-0">
                <label className="flex min-w-0 cursor-pointer items-center gap-2.5 px-4 py-2 hover:bg-[var(--bg-hover)]">
                  <input
                    type="checkbox"
                    data-testid="transfer-bot-option"
                    data-bot-id={bot.id}
                    checked={selected.has(bot.id)}
                    disabled={pending}
                    onChange={() => onToggleBot(bot.id)}
                    className="h-3.5 w-3.5 shrink-0 accent-[var(--accent-brand)]"
                  />
                  <BotAvatarIcon avatar={bot.avatar} name={bot.name} size="sm" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12px] text-[var(--text-primary)]">{bot.name}</span>
                    <span className="block truncate text-[10.5px] text-[var(--text-muted)]">{bot.id}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </>
      )}

      <div className="space-y-2 px-4 pt-3 pb-3">
        {getExportIncludeOptions().map((option) => (
          <div key={option.key} className="space-y-1.5">
            <label className="flex cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                data-testid={`transfer-include-${option.key}`}
                checked={state.include[option.key]}
                disabled={pending}
                onChange={() => onToggleInclude(option.key)}
                className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent-brand)]"
              />
              <span className="min-w-0 leading-snug">
                <span className="text-[11.5px] text-[var(--text-primary)]">{option.label}</span>
                <span className="ml-1.5 text-[10.5px] text-[var(--text-muted)]">{option.hint}</span>
              </span>
            </label>
            {option.key === 'conversations' && state.include.conversations && onChangeConversationRange && (
              <div className="ml-5 flex items-center gap-2">
                <span className="text-[10.5px] text-[var(--text-muted)]">{t('transfer.export.rangeLabel')}</span>
                <select
                  data-testid="transfer-conversation-range"
                  aria-label={t('transfer.export.rangeAria')}
                  disabled={pending}
                  value={conversationRangeOf(state.include)}
                  onChange={(e) => onChangeConversationRange(e.target.value as ConversationRangePreset)}
                  className="rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-primary)] focus:border-[var(--accent-brand)] focus:outline-none"
                >
                  {getConversationRangeOptions().map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        ))}
      </div>

      {state.error && (
        <div
          role="alert"
          data-testid="transfer-export-error"
          className="mx-4 mb-3 flex items-start gap-2 rounded-[var(--radius-md)] border border-rose-200 bg-rose-50 p-2.5 text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div className="min-w-0">
            <p className="text-[11.5px] leading-relaxed break-words">{state.error.message}</p>
            <p className="mt-0.5 text-[10.5px] leading-relaxed opacity-90">{state.error.hint}</p>
          </div>
        </div>
      )}

      {state.downloadedAs && !state.error && (
        <p
          data-testid="transfer-export-done"
          role="status"
          className="mx-4 mb-3 flex items-start gap-1.5 rounded-[var(--radius-md)] border border-emerald-200 bg-emerald-50 p-2.5 text-[11px] leading-relaxed text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/35 dark:text-emerald-300"
        >
          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 break-all">
            {t('transfer.export.downloaded', { name: state.downloadedAs })}
          </span>
        </p>
      )}

      {/* 底部操作条：窄屏下吸在滚动区底部，只放一句提示 + 一个主动作。 */}
      <div className="sticky bottom-0 z-10 flex items-center justify-between gap-2 rounded-b-[var(--radius-lg)] border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-elevated)_95%,transparent)] px-4 pt-2.5 pb-[calc(0.625rem_+_env(safe-area-inset-bottom,0px))] backdrop-blur-sm">
        <span className="min-w-0 truncate text-[10.5px] text-[var(--text-muted)]" title={disabledReason ?? undefined}>
          {exportBarHint(disabledReason)}
        </span>
        <button
          type="button"
          data-testid="transfer-export-action"
          onClick={onExport}
          disabled={disabledReason !== null}
          title={disabledReason ?? undefined}
          className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[var(--radius-md)] bg-[var(--accent-brand)] px-3 py-1.5 text-xs font-medium text-[var(--accent-brand-fg)] shadow-[var(--shadow-xs)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
          <span data-testid="transfer-export-action-label">{exportButtonLabel(pending)}</span>
        </button>
      </div>
    </section>
  );
};

/** 连服务的容器：状态全在组件里（规格 §5：不进 store）。 */
export const ExportPanel: React.FC<{ bots: BotConfig[] }> = ({ bots }) => {
  const [state, setState] = useState<ExportPanelState>(initialExportState);

  const toggleBot = useCallback((id: string) => {
    setState((prev) => ({ ...prev, selectedIds: toggleSelectedId(prev.selectedIds, id), error: null }));
  }, []);

  const toggleAll = useCallback(() => {
    // 「全选」就只做全选（要清空用「反选」）：按钮文案与实际行为一致，不做隐藏的双态。
    setState((prev) => ({ ...prev, selectedIds: selectAllIds(bots.map((bot) => bot.id)), error: null }));
  }, [bots]);

  const invert = useCallback(() => {
    setState((prev) => ({ ...prev, selectedIds: invertSelected(prev.selectedIds, bots.map((bot) => bot.id)), error: null }));
  }, [bots]);

  const toggleInclude = useCallback((key: TransferIncludeToggleKey) => {
    setState((prev) => ({ ...prev, include: { ...prev.include, [key]: !prev.include[key] } }));
  }, []);

  const changeConversationRange = useCallback((range: ConversationRangePreset) => {
    setState((prev) => ({ ...prev, include: applyConversationRange(prev.include, range) }));
  }, []);

  const runExport = useCallback(async () => {
    const botIds = new Set(bots.map((bot) => bot.id));
    const selectedIds = state.selectedIds.filter((id) => botIds.has(id));
    const reason = exportDisabledReason({
      selectedCount: selectedIds.length,
      botCount: bots.length,
      pending: state.status === 'pending',
    });
    // 按钮已经按同一个 `reason` 禁用；这里再挡一次连点与键盘回车（一次点击只发一次请求）。
    if (reason !== null) return;
    setState((prev) => ({ ...prev, status: 'pending', error: null }));
    try {
      const { blob, filename } = await exportBotsZip({ ids: selectedIds, include: state.include });
      saveBlob(blob, filename);
      setState((prev) => ({ ...prev, status: 'idle', error: null, downloadedAs: filename }));
    } catch (error) {
      setState((prev) => ({ ...prev, status: 'error', error: transferErrorView(error), downloadedAs: '' }));
    }
  }, [bots, state.include, state.selectedIds, state.status]);

  return (
    <ExportPanelView
      bots={bots}
      state={state}
      onToggleBot={toggleBot}
      onToggleAll={toggleAll}
      onInvert={invert}
      onToggleInclude={toggleInclude}
      onChangeConversationRange={changeConversationRange}
      onExport={() => void runExport()}
    />
  );
};

import React from 'react';
import { Trash2 } from 'lucide-react';
import { formatTokensAsK } from './SettingControl';
import { Hint } from '../../components/Tooltip';
import { useI18n } from '../../lib/i18n';

interface ModelCompactionTableProps {
  /** 模型 key，`<provider>/<modelId>`，已去重排序。 */
  models: string[];
  /** 每行输入框草稿：k 值字符串；空串 = 不覆盖。 */
  drafts: Record<string, string>;
  /** 服务端已有的覆盖（token 数），用来标注“覆盖中”并决定清除是否需要提交。 */
  saved: Record<string, number>;
  /** 全局生效阈值（token 数），作为留空时的 placeholder。 */
  globalTokens: number;
  disabled?: boolean;
  onChange: (modelKey: string, next: string) => void;
}

/**
 * 按模型覆盖压缩阈值。表里只放“有覆盖的模型”+“某个 Bot 正在用的模型”，
 * 留空 = 不覆盖（走全局值）；清除按钮把该行清空，保存时提交 `null`。
 */
export const ModelCompactionTable: React.FC<ModelCompactionTableProps> = ({
  models,
  drafts,
  saved,
  globalTokens,
  disabled,
  onChange,
}) => {
  const { t } = useI18n();
  if (models.length === 0) {
    return (
      <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
        {t('settings.compaction.empty')}
      </p>
    );
  }

  return (
    <div data-testid="model-compaction-table" className="overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-[var(--shadow-xs)]">
      <table className="table-fixed w-full text-[11.5px]">
        <thead className="bg-[var(--bg-surface-2)] text-[var(--text-secondary)] select-none">
          <tr>
            <th className="px-2.5 py-1.5 text-left font-medium">{t('settings.compaction.colModel')}</th>
            <th className="w-[76px] sm:w-28 px-1.5 sm:px-2.5 py-1.5 text-right font-medium">{t('settings.compaction.colThreshold')}</th>
            <th className="w-[72px] sm:w-24 px-1 sm:px-2.5 py-1.5 text-right font-medium">
              <span className="sr-only">{t('settings.compaction.clearBtn')}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {models.map((modelKey) => {
            const draft = drafts[modelKey] ?? '';
            const overridden = saved[modelKey] !== undefined;
            return (
              <tr key={modelKey} className="border-t border-[var(--border-subtle)]">
                <td className="min-w-0 px-2.5 py-1.5">
                  <Hint label={modelKey}>
                    <span aria-label={modelKey} title={modelKey} className="block w-full truncate font-mono text-[11px] text-[var(--text-primary)]">
                      {modelKey}
                    </span>
                  </Hint>
                  {overridden && (
                    <span className="mt-0.5 inline-block rounded bg-[var(--accent-brand-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-brand-fill,var(--accent-brand))]">
                      {t('settings.compaction.overridden')}
                    </span>
                  )}
                </td>
                <td className="px-1.5 sm:px-2.5 py-1.5 text-right">
                  <input
                    type="number"
                    inputMode="numeric"
                    step={1}
                    min={1}
                    disabled={disabled}
                    value={draft}
                    aria-label={`${modelKey} ${t('settings.compaction.colThreshold')}`}
                    placeholder={formatTokensAsK(globalTokens)}
                    onChange={(e) => onChange(modelKey, e.target.value)}
                    className="w-full sm:w-24 h-8 px-1.5 sm:px-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-right text-[11.5px] tabular-nums text-[var(--text-primary)] outline-none transition-colors focus:border-[var(--border-strong)] disabled:opacity-60"
                  />
                </td>
                <td className="px-1 sm:px-2.5 py-1.5 text-right whitespace-nowrap">
                  <Hint label={t('settings.compaction.clearHint')}>
                    <button
                      type="button"
                      data-testid="model-compaction-clear"
                      aria-label={t('settings.compaction.clearHint')}
                      disabled={disabled || (draft === '' && !overridden)}
                      onClick={() => onChange(modelKey, '')}
                      className="inline-flex items-center justify-center gap-1 w-full sm:w-auto min-h-8 min-w-8 rounded-[var(--radius-md)] px-1.5 sm:px-2 py-1 text-[10.5px] text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-not-allowed transition-colors whitespace-nowrap cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                      {t('settings.compaction.clearBtn')}
                    </button>
                  </Hint>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};

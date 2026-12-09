/**
 * ACP 智能体弹窗里的「环境变量」子表单（#702 拆分：`EditAcpModal.tsx` 压回 800 行以下）。
 *
 * 刻意只做展示 + 回调转发：`envRows` / `existingEnvKeys` / `removedEnvKeys` 三个 state 和它们的
 * 4 个 handler 全部留在父组件。这样父组件的 hook 调用顺序、`useEffect` 依赖数组、以及提交时
 * 组出来的 `env` / `unsetEnvKeys` 报文体都不会因为搬 UI 而改变。
 */

import React from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { SecretInput } from '../../../components/SecretInput';
import { useI18n } from '../../../lib/i18n';

export interface EnvDraftRow {
  key: string;
  value: string;
}

export interface EnvRowsEditorProps {
  envRows: EnvDraftRow[];
  existingEnvKeys: string[];
  removedEnvKeys: string[];
  submitting: boolean;
  onAdd: () => void;
  onUpdate: (index: number, patch: Partial<EnvDraftRow>) => void;
  onRemove: (index: number) => void;
  onToggleRemove: (key: string) => void;
}

export const EnvRowsEditor: React.FC<EnvRowsEditorProps> = ({
  envRows,
  existingEnvKeys,
  removedEnvKeys,
  submitting,
  onAdd,
  onUpdate,
  onRemove,
  onToggleRemove,
}) => {
  const { t } = useI18n();
  return (
  <div className="space-y-2 pt-2 border-t border-[var(--border-subtle)]">
    <div className="flex items-center justify-between">
      <span className="text-[11px] font-medium text-[var(--text-secondary)]">
        {t('acp.envTitle')}
      </span>
      <button
        type="button"
        onClick={onAdd}
        disabled={submitting}
        className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
      >
        <Plus className="w-3 h-3" />
        <span>{t('acp.envAdd')}</span>
      </button>
    </div>

    {existingEnvKeys.length > 0 && (
      <div className="flex flex-wrap gap-1.5">
        {existingEnvKeys.map((key) => {
          const markedDelete = removedEnvKeys.includes(key);
          return (
            <button
              key={key}
              type="button"
              onClick={() => onToggleRemove(key)}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-mono cursor-pointer ${
                markedDelete
                  ? 'border-rose-300 bg-rose-50 text-rose-700 line-through dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
              }`}
              title={t(markedDelete ? 'acp.envRestoreTip' : 'acp.envDeleteTip')}
            >
              <span>{key}=••••</span>
              <Trash2 className="w-3 h-3" />
            </button>
          );
        })}
      </div>
    )}

    {envRows.map((row, index) => (
      <div key={index} className="flex items-center gap-2">
        <input
          type="text"
          value={row.key}
          disabled={submitting}
          onChange={(e) => onUpdate(index, { key: e.target.value })}
          placeholder={t('acp.envKeyPh')}
          className="w-2/5 h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
        />
        <SecretInput
          value={row.value}
          disabled={submitting}
          onChange={(val) => onUpdate(index, { value: val })}
          placeholder={t('acp.envValPh')}
          ariaLabel={t('acp.envValAria', { key: row.key || index + 1 })}
          toggleLabel={t('acp.envValToggle')}
          wrapperClassName="relative flex-1 flex items-center min-w-0"
          toggleClassName="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
          className="w-full h-8 pl-2.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
        />
        <button
          type="button"
          onClick={() => onRemove(index)}
          aria-label={t('acp.envDelRowAria')}
          className="p-1.5 rounded-[var(--radius-sm)] text-[var(--text-muted)] hover:text-rose-600 hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>
    ))}
  </div>
  );
};

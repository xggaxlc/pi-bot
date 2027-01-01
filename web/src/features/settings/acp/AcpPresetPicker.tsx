import React from 'react';
import { useI18n } from '../../../lib/i18n';
import type { AcpPreset } from './presets';

export interface AcpPresetPickerProps {
  presets: readonly AcpPreset[];
  configuredIds?: ReadonlySet<string>;
  mode: 'preset' | 'custom';
  selectedId: string;
  submitting: boolean;
  onSelectPreset: (preset: AcpPreset) => void;
  onSwitchToCustom: () => void;
}

/**
 * 新建 ACP 智能体弹窗顶部的预设快捷选择条（预设按钮组 + 自定义切换）。
 */
export const AcpPresetPicker: React.FC<AcpPresetPickerProps> = ({
  presets,
  configuredIds,
  mode,
  selectedId,
  submitting,
  onSelectPreset,
  onSwitchToCustom,
}) => {
  const { t } = useI18n();

  return (
    <div className="space-y-1.5">
      <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
        {t('acp.edit.selectAgent')}
      </span>
      <div className="flex flex-wrap gap-1.5">
        {presets.map((preset) => {
          const alreadyAdded = Boolean(configuredIds?.has(preset.id));
          const active = mode === 'preset' && selectedId === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              disabled={alreadyAdded || submitting}
              onClick={() => onSelectPreset(preset)}
              className={`px-2.5 py-1 rounded-[var(--radius-sm)] border text-[11px] font-medium transition-colors ${
                alreadyAdded
                  ? 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)] opacity-60 cursor-not-allowed'
                  : active
                    ? 'border-[var(--accent-brand)] bg-[color-mix(in_srgb,var(--accent-brand)_10%,transparent)] text-[var(--text-primary)] cursor-pointer'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer'
              }`}
            >
              <span>{preset.name}</span>
              {alreadyAdded && <span className="ml-1 text-[10px]">{t('acp.edit.added')}</span>}
            </button>
          );
        })}
        <button
          type="button"
          disabled={submitting}
          onClick={onSwitchToCustom}
          className={`px-2.5 py-1 rounded-[var(--radius-sm)] border text-[11px] font-medium transition-colors cursor-pointer ${
            mode === 'custom'
              ? 'border-[var(--accent-brand)] bg-[color-mix(in_srgb,var(--accent-brand)_10%,transparent)] text-[var(--text-primary)]'
              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
          }`}
        >
          {t('acp.edit.custom')}
        </button>
      </div>
    </div>
  );
};

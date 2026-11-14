import React from 'react';
import type { SettingSpec, SettingsPayload } from '../../../types';
import { SettingControl, displayValue } from '../SettingControl';

interface LimitsTabProps {
  specs: SettingSpec[];
  drafts: Record<string, string | boolean>;
  sources?: SettingsPayload['sources'];
  disabled: boolean;
  onDraftChange: (key: string, next: string | boolean) => void;
}

export const LimitsTab: React.FC<LimitsTabProps> = ({
  specs,
  drafts,
  sources,
  disabled,
  onDraftChange,
}) => (
  <div className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 shadow-[var(--shadow-xs)] space-y-4">
    <div>
      <h3 className="text-xs font-semibold text-[var(--text-primary)]">运行限制</h3>
      <p className="mt-0.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
        用于保护系统稳定运行的安全上限，避免任务卡死或消耗过多资源。
      </p>
    </div>
    <div className="space-y-4">
      {specs.map((spec) => (
        <SettingControl
          key={spec.key}
          spec={spec}
          draft={drafts[spec.key] ?? displayValue(spec, spec.default)}
          overridden={sources?.[spec.key] === 'global'}
          disabled={disabled}
          onChange={(next) => onDraftChange(spec.key, next)}
        />
      ))}
    </div>
    {specs.length === 0 && (
      <p className="text-[11px] text-[var(--text-muted)]">暂无可用的运行限制设置项。</p>
    )}
  </div>
);

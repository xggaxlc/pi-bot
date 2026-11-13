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
        这些是断路器，不是工作流预算。列表来自服务端 schema，新增设置项会自动出现。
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
      <p className="text-[11px] text-[var(--text-muted)]">服务端没有 `limits` 分组的设置项。</p>
    )}
  </div>
);

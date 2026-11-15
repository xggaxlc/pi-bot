import React from 'react';
import type { SettingSpec, SettingsPayload } from '../../../types';
import { SettingControl, displayValue } from '../SettingControl';

interface LimitsTabProps {
  specs: SettingSpec[];
  drafts: Record<string, string | boolean>;
  sources?: SettingsPayload['sources'];
  disabled: boolean;
  onDraftChange: (key: string, next: string | boolean) => void;
  codemodeScope?: 'global' | 'selected' | 'off';
  pluginsDisabled?: boolean;
  onCodemodeScopeChange?: (scope: 'global' | 'selected' | 'off') => void;
}

export const LimitsTab: React.FC<LimitsTabProps> = ({
  specs,
  drafts,
  sources,
  disabled,
  onDraftChange,
  codemodeScope = 'off',
  pluginsDisabled = false,
  onCodemodeScopeChange,
}) => (
  <div className="space-y-4">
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

    {onCodemodeScopeChange && (
      <div className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 shadow-[var(--shadow-xs)] space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <label htmlFor="settings-codemode-scope" className="text-xs font-semibold text-[var(--text-primary)]">
              代码编排插件（Codemode）
            </label>
            <p className="mt-0.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
              允许 Bot 在轻量沙盒中编写脚本并发或顺序编排工具调用；关闭时也可在单个 Bot 的「模型与运行」设置里单独开启。
            </p>
          </div>
          <select
            id="settings-codemode-scope"
            value={codemodeScope}
            disabled={disabled || pluginsDisabled}
            onChange={(e) => onCodemodeScopeChange(e.target.value as 'global' | 'selected' | 'off')}
            className="sm:w-52 px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] disabled:opacity-50 cursor-pointer"
          >
            <option value="off">全局关闭（默认）</option>
            <option value="global">全局开启</option>
            {codemodeScope === 'selected' && <option value="selected">仅指定 Bot 开启</option>}
          </select>
        </div>
      </div>
    )}
  </div>
);

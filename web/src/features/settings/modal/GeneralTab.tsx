import React from 'react';
import { ChevronDown, FolderGit2, Palette } from 'lucide-react';
import type { SettingSpec, SettingsPayload } from '../../../types';
import { SettingsModelPicker, type SettingsModelOption } from '../../../components/SettingsModelPicker';
import { ThemePresetPicker, ThemeSwitcher } from '../../../ui/ThemeSwitcher';
import { SettingControl, displayValue } from '../SettingControl';
import { NotificationSettingsCard } from './NotificationSettingsCard';

interface GeneralTabProps {
  specs: SettingSpec[];
  drafts: Record<string, string | boolean>;
  sources?: SettingsPayload['sources'];
  models: SettingsModelOption[];
  disabled: boolean;
  onDraftChange: (key: string, next: string | boolean) => void;
}

const FALLBACK_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Asia/Singapore',
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Australia/Sydney',
];

const EDITOR_INPUT_BASE =
  'w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] outline-none transition-colors hover:border-[var(--border-strong)] focus:border-[var(--border-strong)] disabled:opacity-60';

function getTimezoneOptions(): string[] {
  try {
    const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    if (typeof intl.supportedValuesOf === 'function') {
      const all = intl.supportedValuesOf('timeZone');
      if (all.length > 0) return all;
    }
  } catch {
    // ignore and use fallback
  }
  return FALLBACK_TIMEZONES;
}

export const GeneralTab: React.FC<GeneralTabProps> = ({
  specs,
  drafts,
  sources,
  models,
  disabled,
  onDraftChange,
}) => {
  const timezoneOptions = React.useMemo(() => getTimezoneOptions(), []);
  const behaviorSpecs = specs.filter((spec) => !spec.key.startsWith('editor.'));
  const editorSpecs = specs.filter((spec) => spec.key.startsWith('editor.'));

  const renderTimezone = (spec: SettingSpec) => {
    const value = String(drafts[spec.key] ?? '');
    const known = value === '' || timezoneOptions.includes(value);
    return (
      <div key={spec.key} className="space-y-1.5">
        <label htmlFor="setting-locale-timezone" className="text-xs font-medium text-[var(--text-primary)]">
          {spec.label}
        </label>
        <div className="relative">
          <select
            id="setting-locale-timezone"
            value={value}
            disabled={disabled}
            onChange={(e) => onDraftChange(spec.key, e.target.value)}
            className="w-full h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)] cursor-pointer hover:border-[var(--border-strong)] transition-colors disabled:opacity-60"
          >
            <option value="">跟随服务器系统时区</option>
            {timezoneOptions.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
            {value && !known && <option value={value}>{value}</option>}
          </select>
          <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        </div>
        {spec.hint && <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">{spec.hint}</p>}
      </div>
    );
  };

  const renderModelDefault = (spec: SettingSpec) => {
    const value = String(drafts[spec.key] ?? '');
    return (
      <div key={spec.key} className="space-y-1.5">
        <label htmlFor="setting-model-default" className="text-xs font-medium text-[var(--text-primary)]">
          {spec.label}
        </label>
        <SettingsModelPicker id="setting-model-default" label={spec.label} value={value}
          models={models} disabled={disabled} onChange={(next) => onDraftChange(spec.key, next)} />
        {spec.hint && <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">{spec.hint}</p>}
        {sources?.[spec.key] === 'global' && (
          <p className="text-[10.5px] text-[var(--text-muted)]">当前：{value || '自动'}</p>
        )}
      </div>
    );
  };

  const renderEditorField = (spec: SettingSpec) => {
    const id = `setting-${spec.key.replace(/[^\w-]/g, '-')}`;
    const value = String(drafts[spec.key] ?? displayValue(spec, spec.default));
    const overridden = sources?.[spec.key] === 'global';

    if (spec.key !== 'editor.localSshTarget' && spec.key !== 'editor.sshAliases') {
      return (
        <SettingControl
          key={spec.key}
          spec={spec}
          draft={drafts[spec.key] ?? displayValue(spec, spec.default)}
          overridden={overridden}
          disabled={disabled}
          onChange={(next) => onDraftChange(spec.key, next)}
        />
      );
    }

    const isAliases = spec.key === 'editor.sshAliases';
    return (
      <div key={spec.key} className="space-y-1.5">
        <div className="flex items-center gap-1.5 flex-wrap">
          <label htmlFor={id} className="text-xs font-medium text-[var(--text-primary)]">
            {spec.label}
          </label>
          {overridden && (
            <span className="rounded bg-[var(--accent-brand-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent-brand-fill,var(--accent-brand))] font-medium">
              已自定义
            </span>
          )}
        </div>
        {isAliases ? (
          <textarea
            id={id}
            rows={3}
            value={value}
            disabled={disabled}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder={'每行一条「环境ID=别名」，例如：\nbuild-box=my-build\ngpu-node=gpu-dev'}
            onChange={(e) => onDraftChange(spec.key, e.target.value)}
            className={`${EDITOR_INPUT_BASE} min-h-[4.75rem] px-3 py-2 leading-relaxed resize-y`}
          />
        ) : (
          <input
            id={id}
            type="text"
            value={value}
            disabled={disabled}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="留空自动推断，例如 user@192.168.1.10"
            onChange={(e) => onDraftChange(spec.key, e.target.value)}
            className={`${EDITOR_INPUT_BASE} h-9 px-3 py-1.5`}
          />
        )}
        {spec.hint && <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">{spec.hint}</p>}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {/* 外观主题 */}
      <section className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 shadow-[var(--shadow-xs)] space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--accent-brand-soft)] text-[var(--accent-brand-fill,var(--accent-brand))] flex items-center justify-center shrink-0">
              <Palette className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-xs font-semibold text-[var(--text-primary)]">外观主题</h3>
              <p className="mt-0.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
                在浅色、深色之间切换，或跟随当前系统外观自动适配。
              </p>
            </div>
          </div>
          <div className="shrink-0">
            <ThemeSwitcher size="sm" />
          </div>
        </div>

        <div className="pt-3 border-t border-[var(--border-subtle)] space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--text-primary)]">主题风格</span>
            <span className="text-[11px] text-[var(--text-muted)]">点击卡片即时切换浅/深协调配色</span>
          </div>
          <ThemePresetPicker />
        </div>
      </section>

      {/* 浏览器通知 */}
      <NotificationSettingsCard />

      {/* 模型默认配置 */}
      <section className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 shadow-[var(--shadow-xs)] space-y-4">
        <div>
          <h3 className="text-xs font-semibold text-[var(--text-primary)]">模型与默认行为</h3>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
            新对话将使用以下默认配置；你仍可在具体对话窗口中随时切换模型。
          </p>
        </div>
        <div className="space-y-4">
          {behaviorSpecs.map((spec) =>
            spec.key === 'model.default' ? (
              renderModelDefault(spec)
            ) : spec.key === 'locale.timezone' ? (
              renderTimezone(spec)
            ) : (
              <SettingControl
                key={spec.key}
                spec={spec}
                draft={drafts[spec.key] ?? displayValue(spec, spec.default)}
                overridden={sources?.[spec.key] === 'global'}
                disabled={disabled}
                onChange={(next) => onDraftChange(spec.key, next)}
              />
            ),
          )}
        </div>
        {behaviorSpecs.length === 0 && (
          <p className="text-[11px] text-[var(--text-muted)]">暂无可用的通用设置项。</p>
        )}
      </section>

      {/* VS Code Remote-SSH */}
      {editorSpecs.length > 0 && (
        <section
          aria-label="VS Code 远程连接"
          className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 shadow-[var(--shadow-xs)] space-y-4"
        >
          <div className="flex items-start gap-2.5">
            <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--accent-brand-soft)] text-[var(--accent-brand-fill,var(--accent-brand))] flex items-center justify-center shrink-0">
              <FolderGit2 className="w-4 h-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-xs font-semibold text-[var(--text-primary)]">VS Code 远程连接</h3>
                <span className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[var(--bg-subtle)] text-[var(--text-secondary)] border border-[var(--border-subtle)]">
                  全局生效
                </span>
              </div>
              <p className="mt-0.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
                配置「在 VS Code 中打开」工作区时使用的 SSH 连接目标与别名（Remote-SSH），对所有智能体统一生效。
              </p>
            </div>
          </div>

          <div className="space-y-4 pt-1">
            {editorSpecs.map(renderEditorField)}
          </div>
        </section>
      )}
    </div>
  );
};

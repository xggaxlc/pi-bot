import React from 'react';
import { ChevronRight, X } from 'lucide-react';
import { useI18n } from '../../../lib/i18n';
import { ThemeSwitcher } from '../../../ui/ThemeSwitcher';
import { SegmentedControl, type SegmentedOption } from '../../../ui/SegmentedControl';
import { getSettingsCopy, type SettingsNavGroup } from './settingsNavigation';

interface MobileSettingsHomeProps {
  title: string;
  groups: SettingsNavGroup[];
  onOpenGroup: (group: SettingsNavGroup) => void;
  onClose: () => void;
}

/**
 * 手机端设置第一屏：App 式一级分组列表（图标 + 标题 + 说明 + 未保存圆点 + chevron）。
 * 默认 5 行 + 有未分组插件时才出现的「功能扩展」行，390×844 一屏看完，零横向滚动。
 */
export const MobileSettingsHome: React.FC<MobileSettingsHomeProps> = ({
  title,
  groups,
  onOpenGroup,
  onClose,
}) => {
  const { t, locale } = useI18n();
  const copy = getSettingsCopy(locale);

  return (
    <div
      data-testid="settings-mobile-home"
      className="flex flex-col flex-1 min-h-0 bg-[var(--bg-canvas)] text-[var(--text-primary)]"
    >
      <div className="flex items-center justify-between h-12 px-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex-shrink-0">
        <h2 className="text-[16px] font-semibold tracking-tight text-[var(--text-primary)]">{title}</h2>
        <button
          type="button"
          onClick={onClose}
          className="rounded-[var(--radius-sm)] p-1.5 -mr-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)]"
          aria-label={t('settings.closeAria')}
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 pt-3.5 pb-[calc(1.25rem_+_env(safe-area-inset-bottom,0px))] space-y-3">
        <div className="rounded-[var(--radius-lg)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] divide-y divide-[var(--border-subtle)] overflow-hidden shadow-[var(--shadow-xs)]">
          {groups.map((group) => {
            const Icon = group.icon;
            return (
              <button
                key={group.id}
                type="button"
                data-testid={`settings-mobile-group-${group.id}`}
                onClick={() => onOpenGroup(group)}
                className="w-full flex items-center gap-3 px-3.5 py-3 min-h-[64px] text-left bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] active:bg-[var(--bg-active)] transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-brand)]"
              >
                <span className="w-9 h-9 rounded-[var(--radius-md)] bg-[var(--accent-brand-soft)] flex items-center justify-center shrink-0">
                  <Icon className="w-5 h-5 text-[var(--accent-brand)]" />
                </span>
                <span className="flex-1 min-w-0">
                  <span className="block text-[14px] font-semibold text-[var(--text-primary)] leading-snug">
                    {group.title}
                  </span>
                  {group.desc && (
                    <span className="mt-0.5 block text-[11.5px] text-[var(--text-muted)] leading-snug truncate">
                      {group.desc}
                    </span>
                  )}
                </span>
                {group.dirty && (
                  <span
                    className="w-2 h-2 rounded-full bg-amber-500 shrink-0"
                    title={copy.unsavedDot}
                    aria-label={copy.unsavedDot}
                  />
                )}
                <ChevronRight className="w-4 h-4 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
              </button>
            );
          })}
        </div>

        <div className="rounded-[var(--radius-lg)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3.5 py-2.5 min-h-[56px] flex items-center justify-between gap-3 shadow-[var(--shadow-xs)]">
          <span className="text-[13.5px] font-medium text-[var(--text-primary)] shrink-0">{copy.modeTitle}</span>
          <ThemeSwitcher size="xs" className="shrink-0" />
        </div>
      </div>
    </div>
  );
};

interface MobileSettingsSwitcherProps {
  label: string;
  group: SettingsNavGroup;
  activeKey: string;
  onSelectEntry: (entryKey: string) => void;
}

/** 手机端详情页内的同级页切换：≤4 项用等宽 SegmentedControl，>4 项用 4 列网格，绝不横滑。 */
export const MobileSettingsSwitcher: React.FC<MobileSettingsSwitcherProps> = ({
  label,
  group,
  activeKey,
  onSelectEntry,
}) => {
  if (group.entries.length <= 1) return null;

  if (group.entries.length <= 4) {
    const options: readonly SegmentedOption<string>[] = group.entries.map((entry) => ({
      value: entry.key,
      label: entry.label,
      title: entry.label,
    }));
    return (
      <div className="sm:hidden px-3 pt-2.5 pb-2 bg-[var(--bg-surface)] border-b border-[var(--border-subtle)] flex-shrink-0">
        <SegmentedControl
          value={group.entries.some((e) => e.key === activeKey) ? activeKey : group.entries[0].key}
          onChange={onSelectEntry}
          options={options}
          size="xs"
          fullWidth
          aria-label={label}
        />
      </div>
    );
  }

  return (
    <nav
      aria-label={label}
      className="sm:hidden px-3 pt-2.5 pb-2 bg-[var(--bg-surface)] border-b border-[var(--border-subtle)] flex-shrink-0"
    >
      <div className="grid grid-cols-4 gap-1.5">
        {group.entries.map((entry) => {
          const active = entry.key === activeKey;
          return (
            <button
              key={entry.key}
              type="button"
              aria-current={active ? 'page' : undefined}
              title={entry.label}
              onClick={() => onSelectEntry(entry.key)}
              className={`relative h-7 px-1 rounded-[var(--radius-sm)] text-[11px] font-medium truncate transition-colors duration-150 cursor-pointer border ${
                active
                  ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] border-[var(--border-strong)] shadow-[var(--shadow-xs)]'
                  : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border-transparent hover:text-[var(--text-primary)]'
              }`}
            >
              {entry.label}
              {entry.dirty && (
                <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-amber-500" aria-hidden="true" />
              )}
            </button>
          );
        })}
      </div>
    </nav>
  );
};

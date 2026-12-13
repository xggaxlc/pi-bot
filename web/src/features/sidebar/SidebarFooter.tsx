import React from 'react';
import { Bell, BellOff, FolderPlus, Plus, Settings } from 'lucide-react';
import { useI18n } from '../../lib/i18n';
import { Hint } from '../../components/Tooltip';
import { cn } from '../../lib/utils';
import type { SettingsTab } from '../../store/route';
import { ThemeSwitcher } from '../../ui/ThemeSwitcher';

interface SidebarFooterProps {
  desktopCollapsed: boolean;
  notifActive: boolean;
  notifLabel: string;
  onToggleNotifications: () => void;
  onCreateGroup: () => void;
  onCreateBot: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onCloseMobile?: () => void;
  versionButton: React.ReactNode;
}

export const SidebarFooter: React.FC<SidebarFooterProps> = ({
  desktopCollapsed,
  notifActive,
  notifLabel,
  onToggleNotifications,
  onCreateGroup,
  onCreateBot,
  onOpenSettings,
  onCloseMobile,
  versionButton,
}) => {
  const { t } = useI18n();
  return (
  <div
    className={cn(
      'page-chrome-clear p-2.5 pb-[calc(0.625rem_+_env(safe-area-inset-bottom,0px))] border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar,var(--bg-surface))] space-y-2',
      desktopCollapsed && 'md:px-1.5',
    )}
  >
    {!desktopCollapsed && (
      <div className="flex items-center justify-between gap-1.5">
        <ThemeSwitcher variant="compact" size="xs" />

        <div className="flex items-center gap-0.5 text-[var(--text-muted)]">
          <Hint label={t('sidebar.footer.newGroup')}>
            <button
              aria-label={t('sidebar.footer.newGroup')}
              type="button"
              onClick={() => {
                onCreateGroup();
                onCloseMobile?.();
              }}
              className="p-1.5 rounded-[var(--radius-sm)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              <FolderPlus className="w-3.5 h-3.5" />
            </button>
          </Hint>
          <Hint label={t('sidebar.footer.newBot')}>
            <button
              aria-label={t('sidebar.footer.newBot')}
              type="button"
              onClick={() => {
                onCreateBot();
                onCloseMobile?.();
              }}
              className="p-1.5 rounded-[var(--radius-sm)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </Hint>
          <Hint label={notifLabel}>
            <button
              aria-label={notifLabel}
              type="button"
              onClick={onToggleNotifications}
              className={cn(
                'p-1.5 rounded-[var(--radius-sm)] transition-colors cursor-pointer',
                notifActive
                  ? 'text-[var(--accent-brand)] hover:bg-[var(--bg-hover)]'
                  : 'hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
              )}
            >
              {notifActive ? <Bell className="w-3.5 h-3.5" /> : <BellOff className="w-3.5 h-3.5" />}
            </button>
          </Hint>
          <Hint label={t('sidebar.footer.settings')}>
            <button
              aria-label={t('sidebar.footer.settings')}
              type="button"
              onClick={() => {
                onOpenSettings();
                onCloseMobile?.();
              }}
              className="p-1.5 rounded-[var(--radius-sm)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              <Settings className="w-3.5 h-3.5" />
            </button>
          </Hint>
        </div>
      </div>
    )}

    <div
      className={cn(
        'flex items-center',
        desktopCollapsed ? 'flex-col gap-1.5' : 'justify-between',
      )}
    >
      {versionButton}

      {desktopCollapsed && (
        <>
          <Hint label={notifLabel} side="right">
            <button
              aria-label={notifLabel}
              type="button"
              onClick={onToggleNotifications}
              className={cn(
                'p-1.5 rounded-[var(--radius-sm)] transition-colors cursor-pointer',
                notifActive
                  ? 'text-[var(--accent-brand)] hover:bg-[var(--bg-hover)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
              )}
            >
              {notifActive ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
            </button>
          </Hint>
          <Hint label={t('sidebar.footer.settings')} side="right">
            <button
              aria-label={t('sidebar.footer.settings')}
              type="button"
              onClick={() => onOpenSettings()}
              className="p-1.5 rounded-[var(--radius-sm)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              <Settings className="w-4 h-4" />
            </button>
          </Hint>
        </>
      )}
    </div>
  </div>
  );
};

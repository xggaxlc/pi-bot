import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Bell,
  BellOff,
  Check,
  FolderGit2,
  Lock,
  Monitor,
  Moon,
  OctagonX,
  PanelLeft,
  PanelRight,
  Plus,
  Puzzle,
  RotateCcw,
  Search,
  Settings,
  Sun,
  X,
} from 'lucide-react';
import { BotAvatarIcon } from '../components/BotAvatarIcon';
import { TABS } from '../features/settings/modal/tabs';
import { logoutSession, useAuthState } from '../lib/auth';
import { useI18n } from '../lib/i18n';
import { THEME_PRESETS, useThemeMode, useThemePreset, type ThemeMode } from '../lib/theme';
import {
  disableNotifications,
  requestAndEnableNotifications,
  useNotificationSettings,
} from '../lib/notifications';
import { cn } from '../lib/utils';
import { usePresence } from '../lib/usePresence';
import type { SettingsTab } from '../store/route';
import type { BotConfig } from '../types';
import { Kbd } from '../ui/Kbd';
import {
  resolvePluginText,
  usePluginCommands,
  usePluginPanels,
} from '../plugins/workbenchRegistry';

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bots: BotConfig[];
  activeBotId: string | null;
  onSelectBot: (botId: string) => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onNewTopic?: () => void;
  onToggleDesktop?: () => void;
  onToggleInspector?: () => void;
  onToggleSidebar?: () => void;
  onStopAll?: () => void;
  onCreateBot?: () => void;
  onCreateGroup?: () => void;
  /**
   * 「在 VS Code 中打开当前工作区」：由 `App` 取 `GET /api/editor/target` 后跳 `vscodeUri`（与工作台「工作区」区同一个接口）。
   * 没接这个回调或没选中 Bot 时这一条不出现（所以不会多出第二个入口）。
   */
  onOpenInVscode?: () => void;
  inspectorOpen?: boolean;
  sidebarOpen?: boolean;
}

interface PaletteItem {
  id: string;
  section: 'bots' | 'actions' | 'theme' | 'theme-preset' | 'settings';
  sectionLabel: string;
  label: string;
  keywords: string;
  description?: string;
  icon: React.ReactNode;
  active?: boolean;
  badge?: string;
  shortcut?: string;
  onExecute: () => void;
}

const SECTION_ORDER: Array<PaletteItem['section']> = [
  'bots',
  'actions',
  'theme',
  'theme-preset',
  'settings',
];

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onOpenChange,
  bots,
  activeBotId,
  onSelectBot,
  onOpenSettings,
  onNewTopic,
  onToggleDesktop,
  onToggleInspector,
  onToggleSidebar,
  onStopAll,
  onCreateBot,
  onCreateGroup,
  onOpenInVscode,
  inspectorOpen,
  sidebarOpen,
}) => {
  const { present, visible } = usePresence(open, 150);
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const skipCloseFocusRef = useRef(false);
  const { t, tDynamic } = useI18n();
  const { mode: themeMode, isDark: resolvedDark, setMode: setThemeMode } = useThemeMode();
  const { preset: themePreset, setPreset: setThemePreset } = useThemePreset();
  const notifState = useNotificationSettings();
  const authState = useAuthState();
  const pluginCommands = usePluginCommands(activeBotId);
  const pluginPanels = usePluginPanels(activeBotId);

  // Global Cmd+K / Ctrl+K shortcut when mounted on the client
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        onOpenChange(!open);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIndex(0);
    }
  }, [open]);

  const closeAndRun = useCallback(
    (fn: () => void, options?: { skipCloseFocus?: boolean }) => {
      if (options?.skipCloseFocus) {
        skipCloseFocusRef.current = true;
      }
      onOpenChange(false);
      fn();
    },
    [onOpenChange],
  );

  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = [];

    for (const bot of bots) {
      if (bot.hidden && !query.trim()) continue;
      out.push({
        id: `bot:${bot.id}`,
        section: 'bots',
        sectionLabel: t('palette.section.bots'),
        label: bot.name,
        keywords: `${bot.name} ${bot.id} ${bot.title ?? ''} ${t('palette.botKeyword')}`,
        description: bot.title || (bot.hidden ? t('palette.hidden') : undefined),
        icon: <BotAvatarIcon avatar={bot.avatar} name={bot.name} size="sm" />,
        active: bot.id === activeBotId,
        badge: bot.id === activeBotId ? t('palette.current') : undefined,
        onExecute: () => closeAndRun(() => onSelectBot(bot.id)),
      });
    }

    if (onNewTopic) {
      out.push({
        id: 'action:new-topic',
        section: 'actions',
        sectionLabel: t('palette.section.actions'),
        label: t('palette.newTopic.label'),
        keywords: 'new topic reset 新建话题 重置上下文',
        description: t('palette.newTopic.desc'),
        icon: <RotateCcw className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(onNewTopic),
      });
    }

    if (onOpenInVscode && activeBotId) {
      out.push({
        id: 'action:open-in-vscode',
        section: 'actions',
        sectionLabel: t('palette.section.actions'),
        label: t('palette.vscode.label'),
        keywords: 'vscode code 编辑器 打开工作区 当前目录 remote ssh',
        description: t('palette.vscode.desc'),
        icon: <FolderGit2 className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(onOpenInVscode),
      });
    }

    if (onToggleSidebar) {
      out.push({
        id: 'action:toggle-sidebar',
        section: 'actions',
        sectionLabel: t('palette.section.actions'),
        label: sidebarOpen === false ? t('palette.sidebar.expand') : t('palette.sidebar.collapse'),
        keywords: 'sidebar toggle 侧边栏 折叠 展开',
        icon: <PanelLeft className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(onToggleSidebar),
      });
    }

    if (onToggleInspector) {
      out.push({
        id: 'action:toggle-inspector',
        section: 'actions',
        sectionLabel: t('palette.section.actions'),
        label: inspectorOpen ? t('palette.inspector.collapse') : t('palette.inspector.expand'),
        keywords: 'inspector panel workspace 右侧工作台 面板 定时任务 协作',
        icon: <PanelRight className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(onToggleInspector),
      });
    }

    if (onToggleDesktop) {
      out.push({
        id: 'action:toggle-desktop',
        section: 'actions',
        sectionLabel: t('palette.section.actions'),
        label: t('palette.desktop.label'),
        keywords: 'desktop vnc remote x11 电脑桌面 远程桌面 桌面 屏幕',
        description: t('palette.desktop.desc'),
        icon: <Monitor className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(onToggleDesktop),
      });
    }

    const activeBotObj = bots.find((b) => b.id === activeBotId) ?? null;
    for (const panel of pluginPanels.panels) {
      if (!panel.showInCommandPalette) continue;
      const PanelIcon = panel.icon;
      const isPanelOpen = pluginPanels.isOpen(panel.id);
      const title = resolvePluginText(panel.title, panel.id);
      out.push({
        id: `plugin-panel:${panel.id}`,
        section: 'actions',
        sectionLabel: t('palette.section.actions'),
        label: isPanelOpen
          ? resolvePluginText(panel.closeLabel, title)
          : resolvePluginText(panel.openLabel, title),
        keywords: panel.keywords || `${panel.id} ${title}`,
        description: resolvePluginText(panel.description) || undefined,
        icon: <PanelIcon className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(() => pluginPanels.toggle(panel.id)),
      });
    }

    for (const cmd of pluginCommands) {
      if (cmd.when && !cmd.when({ activeBot: activeBotObj })) continue;
      const CmdIcon = cmd.icon;
      const label = resolvePluginText(cmd.label, cmd.id);
      const section = cmd.section ?? 'actions';
      out.push({
        id: `plugin-cmd:${cmd.id}`,
        section: section === 'navigation' ? 'bots' : 'actions',
        sectionLabel: section === 'navigation' ? t('palette.section.bots') : t('palette.section.actions'),
        label,
        keywords: cmd.keywords || `${cmd.id} ${label}`,
        description: resolvePluginText(cmd.description) || undefined,
        icon: CmdIcon ? <CmdIcon className="h-4 w-4 text-[var(--text-secondary)]" /> : <Puzzle className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(cmd.run),
      });
    }

    if (onStopAll) {
      out.push({
        id: 'action:stop-all',
        section: 'actions',
        sectionLabel: t('palette.section.actions'),
        label: t('palette.stopAll.label'),
        keywords: 'stop all abort 全部停止 中止任务',
        description: t('palette.stopAll.desc'),
        icon: <OctagonX className="h-4 w-4 text-rose-500" />,
        onExecute: () => closeAndRun(onStopAll),
      });
    }

    if (onCreateBot) {
      out.push({
        id: 'action:create-bot',
        section: 'actions',
        sectionLabel: t('palette.section.actions'),
        label: t('palette.createBot.label'),
        keywords: 'create bot 新建智能体 创建',
        icon: <Plus className="h-4 w-4 text-[var(--accent-brand)]" />,
        onExecute: () => closeAndRun(onCreateBot),
      });
    }

    if (onCreateGroup) {
      out.push({
        id: 'action:create-group',
        section: 'actions',
        sectionLabel: t('palette.section.actions'),
        label: t('palette.createGroup.label'),
        keywords: 'create group folder 新建分组 文件夹',
        icon: <Plus className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(onCreateGroup),
      });
    }

    const notifUnavailable =
      notifState.support === 'insecure' ||
      notifState.support === 'unsupported' ||
      notifState.support === 'denied';
    out.push({
      id: 'action:toggle-notifications',
      section: 'actions',
      sectionLabel: t('palette.section.actions'),
      label: notifState.active
        ? t('palette.notif.disable')
        : notifUnavailable
          ? t('palette.notif.info')
          : t('palette.notif.enable'),
      keywords: 'notifications notify push pwa 通知 系统通知 提醒',
      description: notifUnavailable ? notifState.hint : undefined,
      icon: notifState.active ? (
        <Bell className="h-4 w-4 text-[var(--accent-brand)]" />
      ) : (
        <BellOff className="h-4 w-4 text-[var(--text-secondary)]" />
      ),
      onExecute: () =>
        closeAndRun(() => {
          if (notifState.active) {
            disableNotifications();
          } else if (notifUnavailable) {
            onOpenSettings('general');
          } else {
            void requestAndEnableNotifications();
          }
        }),
    });

    if (authState.enabled) {
      out.push({
        id: 'action:logout',
        section: 'actions',
        sectionLabel: t('palette.section.actions'),
        label: t('palette.logout.label'),
        keywords: 'lock logout 锁定 退出登录 密码',
        description: t('palette.logout.desc'),
        icon: <Lock className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(() => void logoutSession()),
      });
    }

    const themeChoices: Array<{ mode: ThemeMode; label: string; keywords: string; icon: React.ReactNode }> = [
      {
        mode: 'auto',
        label: t('palette.theme.auto'),
        keywords: 'theme auto system 主题 自动 跟随系统',
        icon: <Monitor className="h-4 w-4 text-[var(--text-secondary)]" />,
      },
      {
        mode: 'light',
        label: t('palette.theme.light'),
        keywords: 'theme light 主题 浅色 日间',
        icon: <Sun className="h-4 w-4 text-amber-500" />,
      },
      {
        mode: 'dark',
        label: t('palette.theme.dark'),
        keywords: 'theme dark 主题 深色 夜间',
        icon: <Moon className="h-4 w-4 text-indigo-400" />,
      },
    ];

    for (const choice of themeChoices) {
      out.push({
        id: `theme:${choice.mode}`,
        section: 'theme',
        sectionLabel: t('palette.section.theme'),
        label: choice.label,
        keywords: choice.keywords,
        icon: choice.icon,
        active: themeMode === choice.mode,
        badge: themeMode === choice.mode ? t('palette.badge.active') : undefined,
        onExecute: () => closeAndRun(() => setThemeMode(choice.mode)),
      });
    }

    for (const item of THEME_PRESETS) {
      const palette = resolvedDark ? item.dark : item.light;
      const isActive = themePreset === item.id;
      out.push({
        id: `theme-preset:${item.id}`,
        section: 'theme-preset',
        sectionLabel: t('palette.section.themePreset'),
        label: t('palette.themePreset.label', { label: tDynamic(`theme.preset.${item.id}.label`, item.label) }),
        keywords: `theme preset style 主题 风格 配色 ${item.id} ${item.label} ${tDynamic(`theme.preset.${item.id}.label`, item.label)} ${item.description}`,
        description: tDynamic(`theme.preset.${item.id}.desc`, item.description),
        icon: (
          <span
            aria-hidden="true"
            className="inline-flex h-4 w-4 items-center justify-center rounded-full border border-[var(--border-strong)]"
            style={{ backgroundColor: palette.canvas }}
          >
            <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: palette.accent }} />
          </span>
        ),
        active: isActive,
        badge: isActive ? t('palette.badge.active') : item.id === 'warm-neutral' ? t('common.default') : undefined,
        onExecute: () => closeAndRun(() => setThemePreset(item.id)),
      });
    }

    for (const tab of TABS) {
      const Icon = tab.icon;
      out.push({
        id: `settings:${tab.id}`,
        section: 'settings',
        sectionLabel: t('palette.section.settings'),
        label: t('palette.settings.label', { label: t(tab.labelKey) }),
        keywords: `settings ${tab.id} ${tab.label} ${t(tab.labelKey)} 设置`,
        icon: <Icon className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(() => onOpenSettings(tab.id)),
      });
    }

    return out;
  }, [
    bots,
    query,
    activeBotId,
    onNewTopic,
    onToggleDesktop,
    onToggleSidebar,
    sidebarOpen,
    onToggleInspector,
    inspectorOpen,
    onStopAll,
    onCreateBot,
    onCreateGroup,
    onOpenInVscode,
    themeMode,
    resolvedDark,
    setThemeMode,
    themePreset,
    setThemePreset,
    closeAndRun,
    onSelectBot,
    onOpenSettings,
    notifState,
    authState.enabled,
    pluginCommands,
    pluginPanels,
  ]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    const tokens = q.split(/\s+/).filter(Boolean);
    return items.filter((item) => {
      const haystack = `${item.label} ${item.description ?? ''} ${item.keywords}`.toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    });
  }, [items, query]);

  const clampedIndex = filteredItems.length === 0 ? -1 : Math.min(selectedIndex, filteredItems.length - 1);

  useEffect(() => {
    if (!open || clampedIndex < 0) return;
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(`[data-palette-index="${clampedIndex}"]`);
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }, [open, clampedIndex]);

  const groupedSections = useMemo(() => {
    const groups: Array<{ section: PaletteItem['section']; label: string; items: Array<{ item: PaletteItem; index: number }> }> = [];
    const bySection = new Map<PaletteItem['section'], Array<{ item: PaletteItem; index: number }>>();
    filteredItems.forEach((item, index) => {
      const list = bySection.get(item.section);
      if (list) list.push({ item, index });
      else bySection.set(item.section, [{ item, index }]);
    });
    for (const sec of SECTION_ORDER) {
      const list = bySection.get(sec);
      if (list && list.length > 0) {
        groups.push({ section: sec, label: list[0].item.sectionLabel, items: list });
      }
    }
    return groups;
  }, [filteredItems]);

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (filteredItems.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setSelectedIndex((prev) => (prev + 1) % filteredItems.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setSelectedIndex((prev) => (prev - 1 + filteredItems.length) % filteredItems.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = filteredItems[clampedIndex];
      if (target) target.onExecute();
    }
  };

  if (!present) return null;

  return (
    <Dialog.Root open={visible} onOpenChange={onOpenChange}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          forceMount
          className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        <Dialog.Content
          forceMount
          aria-describedby="command-palette-desc"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            inputRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            if (skipCloseFocusRef.current) {
              skipCloseFocusRef.current = false;
              event.preventDefault();
            }
          }}
          className={cn(
            'fixed left-1/2 top-[12vh] z-50 w-[min(92vw,36rem)] -translate-x-1/2',
            'flex max-h-[76dvh] flex-col overflow-hidden rounded-[var(--radius-xl)]',
            'border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-lg outline-none',
            'data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none',
          )}
        >
          <Dialog.Title className="sr-only">{t('palette.title')}</Dialog.Title>
          <Dialog.Description id="command-palette-desc" className="sr-only">
            {t('palette.desc')}
          </Dialog.Description>

          {/* Search Header */}
          <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-4 py-3">
            <Search className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setSelectedIndex(0);
              }}
              onKeyDown={handleInputKeyDown}
              placeholder={t('palette.searchPlaceholder')}
              aria-label={t('palette.searchAria')}
              className="min-w-0 flex-1 bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery('');
                  setSelectedIndex(0);
                  inputRef.current?.focus();
                }}
                aria-label={t('palette.clearAria')}
                className="inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
            <Kbd className="hidden sm:inline-flex">Esc</Kbd>
          </div>

          {/* Results */}
          <div ref={listRef} className="flex-1 overflow-y-auto overscroll-contain p-2 space-y-3">
            {groupedSections.length === 0 ? (
              <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                {t('palette.empty', { query: query.trim() })}
              </div>
            ) : (
              groupedSections.map((group) => (
                <div key={group.section} className="space-y-1">
                  <div className="px-2.5 py-1 text-[11px] font-semibold tracking-wider text-[var(--text-muted)]">
                    {group.label}
                  </div>
                  <div className="space-y-0.5">
                    {group.items.map(({ item, index }) => {
                      const isHighlighted = index === clampedIndex;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          data-palette-index={index}
                          onMouseEnter={() => setSelectedIndex(index)}
                          onClick={item.onExecute}
                          className={cn(
                            'flex w-full items-center gap-3 rounded-[var(--radius-md)] px-2.5 py-2 text-left text-xs transition-colors duration-75 cursor-pointer',
                            isHighlighted
                              ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                          )}
                        >
                          <span className="flex h-6 w-6 shrink-0 items-center justify-center">
                            {item.icon}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium text-[var(--text-primary)]">
                              {item.label}
                            </span>
                            {item.description && (
                              <span className="block truncate text-[11px] text-[var(--text-muted)]">
                                {item.description}
                              </span>
                            )}
                          </span>
                          {item.active && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-brand-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent-brand-fill,var(--accent-brand))] shrink-0">
                              <Check className="h-3 w-3" />
                              {item.badge}
                            </span>
                          )}
                          {!item.active && item.badge && (
                            <span className="rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10px] text-[var(--text-muted)] shrink-0">
                              {item.badge}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Keyboard Footer */}
          <div className="flex items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2 text-[11px] text-[var(--text-muted)]">
            <div className="flex items-center gap-3">
              <span className="inline-flex items-center gap-1">
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd>
                <span>{t('palette.hint.select')}</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd>↵</Kbd>
                <span>{t('palette.hint.run')}</span>
              </span>
            </div>
            <button
              type="button"
              onClick={() => closeAndRun(() => onOpenSettings('general'))}
              className="inline-flex items-center gap-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            >
              <Settings className="h-3 w-3" />
              <span>{t('palette.hint.openSettings')}</span>
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

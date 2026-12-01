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
import { resolveExtensionCommands, type ResolvedExtensionCommand } from '../lib/extensionCommands';
import { THEME_PRESETS, useThemeMode, useThemePreset, type ThemeMode } from '../lib/theme';
import {
  disableNotifications,
  requestAndEnableNotifications,
  useNotificationSettings,
} from '../lib/notifications';
import { cn } from '../lib/utils';
import { usePresence } from '../lib/usePresence';
import type { SettingsTab } from '../store/route';
import type { BotConfig, ExtensionView } from '../types';
import { Kbd } from '../ui/Kbd';

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bots: BotConfig[];
  activeBotId: string | null;
  extensions?: readonly ExtensionView[];
  onSelectBot: (botId: string) => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onRunExtensionCommand?: (command: ResolvedExtensionCommand) => void;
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
  section: 'bots' | 'actions' | 'extensions' | 'theme' | 'theme-preset' | 'settings';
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
  'extensions',
  'theme',
  'theme-preset',
  'settings',
];

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onOpenChange,
  bots,
  activeBotId,
  extensions,
  onSelectBot,
  onOpenSettings,
  onRunExtensionCommand,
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
  const { mode: themeMode, isDark: resolvedDark, setMode: setThemeMode } = useThemeMode();
  const { preset: themePreset, setPreset: setThemePreset } = useThemePreset();
  const notifState = useNotificationSettings();
  const authState = useAuthState();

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
        sectionLabel: '切换智能体',
        label: bot.name,
        keywords: `${bot.name} ${bot.id} ${bot.title ?? ''} bot 智能体`,
        description: bot.title || (bot.hidden ? '已隐藏' : undefined),
        icon: <BotAvatarIcon avatar={bot.avatar} name={bot.name} size="sm" />,
        active: bot.id === activeBotId,
        badge: bot.id === activeBotId ? '当前' : undefined,
        onExecute: () => closeAndRun(() => onSelectBot(bot.id)),
      });
    }

    if (onNewTopic) {
      out.push({
        id: 'action:new-topic',
        section: 'actions',
        sectionLabel: '快捷操作',
        label: '新建话题',
        keywords: 'new topic reset 新建话题 重置上下文',
        description: '开启新的对话上下文，保留长期记忆',
        icon: <RotateCcw className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(onNewTopic),
      });
    }

    if (onOpenInVscode && activeBotId) {
      out.push({
        id: 'action:open-in-vscode',
        section: 'actions',
        sectionLabel: '快捷操作',
        label: '在 VS Code 中打开当前工作区',
        keywords: 'vscode code 编辑器 打开工作区 当前目录 remote ssh',
        description: '用本机 VS Code（Remote-SSH）打开当前智能体的工作区目录',
        icon: <FolderGit2 className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(onOpenInVscode),
      });
    }

    if (onToggleSidebar) {
      out.push({
        id: 'action:toggle-sidebar',
        section: 'actions',
        sectionLabel: '快捷操作',
        label: sidebarOpen === false ? '展开侧边栏' : '收起侧边栏',
        keywords: 'sidebar toggle 侧边栏 折叠 展开',
        icon: <PanelLeft className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(onToggleSidebar),
      });
    }

    if (onToggleInspector) {
      out.push({
        id: 'action:toggle-inspector',
        section: 'actions',
        sectionLabel: '快捷操作',
        label: inspectorOpen ? '收起右侧工作台' : '打开右侧工作台',
        keywords: 'inspector panel workspace 右侧工作台 面板 定时任务 协作',
        icon: <PanelRight className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(onToggleInspector),
      });
    }

    if (onToggleDesktop) {
      out.push({
        id: 'action:toggle-desktop',
        section: 'actions',
        sectionLabel: '快捷操作',
        label: '打开/关闭电脑桌面',
        keywords: 'desktop vnc remote x11 电脑桌面 远程桌面 桌面 屏幕',
        description: '显示或收起内置远程电脑桌面面板',
        icon: <Monitor className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(onToggleDesktop),
      });
    }

    if (onStopAll) {
      out.push({
        id: 'action:stop-all',
        section: 'actions',
        sectionLabel: '快捷操作',
        label: '全部停止',
        keywords: 'stop all abort 全部停止 中止任务',
        description: '停止当前智能体发起的全部工作',
        icon: <OctagonX className="h-4 w-4 text-rose-500" />,
        onExecute: () => closeAndRun(onStopAll),
      });
    }

    if (onCreateBot) {
      out.push({
        id: 'action:create-bot',
        section: 'actions',
        sectionLabel: '快捷操作',
        label: '新建智能体',
        keywords: 'create bot 新建智能体 创建',
        icon: <Plus className="h-4 w-4 text-[var(--accent-brand)]" />,
        onExecute: () => closeAndRun(onCreateBot),
      });
    }

    if (onCreateGroup) {
      out.push({
        id: 'action:create-group',
        section: 'actions',
        sectionLabel: '快捷操作',
        label: '新建分组',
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
      sectionLabel: '快捷操作',
      label: notifState.active
        ? '关闭浏览器通知'
        : notifUnavailable
          ? '浏览器通知（查看状态说明）'
          : '开启浏览器通知',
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
        sectionLabel: '快捷操作',
        label: '锁定工作区（退出登录）',
        keywords: 'lock logout 锁定 退出登录 密码',
        description: '清除当前设备登录态，下次访问需重新输入密码',
        icon: <Lock className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(() => void logoutSession()),
      });
    }

    if (onRunExtensionCommand && extensions && extensions.length > 0) {
      const extCommands = resolveExtensionCommands(extensions, activeBotId);
      for (const cmd of extCommands) {
        out.push({
          id: `ext-cmd:${cmd.key}`,
          section: 'extensions',
          sectionLabel: '扩展命令',
          label: cmd.title,
          keywords: `${cmd.slashCommand} ${cmd.name} ${cmd.title} ${cmd.extName} ${cmd.description} extension 扩展 命令`,
          description: cmd.description ? `${cmd.extName} · ${cmd.description}` : cmd.extName,
          icon: <Puzzle className="h-4 w-4 text-[var(--accent-brand)]" />,
          badge: cmd.slashCommand,
          onExecute: () => closeAndRun(() => onRunExtensionCommand(cmd), { skipCloseFocus: true }),
        });
      }
    }

    const themeChoices: Array<{ mode: ThemeMode; label: string; keywords: string; icon: React.ReactNode }> = [
      {
        mode: 'auto',
        label: '外观主题：自动（跟随系统）',
        keywords: 'theme auto system 主题 自动 跟随系统',
        icon: <Monitor className="h-4 w-4 text-[var(--text-secondary)]" />,
      },
      {
        mode: 'light',
        label: '外观主题：浅色模式',
        keywords: 'theme light 主题 浅色 日间',
        icon: <Sun className="h-4 w-4 text-amber-500" />,
      },
      {
        mode: 'dark',
        label: '外观主题：深色模式',
        keywords: 'theme dark 主题 深色 夜间',
        icon: <Moon className="h-4 w-4 text-indigo-400" />,
      },
    ];

    for (const choice of themeChoices) {
      out.push({
        id: `theme:${choice.mode}`,
        section: 'theme',
        sectionLabel: '外观主题',
        label: choice.label,
        keywords: choice.keywords,
        icon: choice.icon,
        active: themeMode === choice.mode,
        badge: themeMode === choice.mode ? '已启用' : undefined,
        onExecute: () => closeAndRun(() => setThemeMode(choice.mode)),
      });
    }

    for (const item of THEME_PRESETS) {
      const palette = resolvedDark ? item.dark : item.light;
      const isActive = themePreset === item.id;
      out.push({
        id: `theme-preset:${item.id}`,
        section: 'theme-preset',
        sectionLabel: '主题风格',
        label: `主题风格：${item.label}`,
        keywords: `theme preset style 主题 风格 配色 ${item.id} ${item.label} ${item.description}`,
        description: item.description,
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
        badge: isActive ? '已启用' : item.id === 'warm-neutral' ? '默认' : undefined,
        onExecute: () => closeAndRun(() => setThemePreset(item.id)),
      });
    }

    for (const tab of TABS) {
      const Icon = tab.icon;
      out.push({
        id: `settings:${tab.id}`,
        section: 'settings',
        sectionLabel: '平台设置',
        label: `设置 · ${tab.label}`,
        keywords: `settings ${tab.id} ${tab.label} 设置`,
        icon: <Icon className="h-4 w-4 text-[var(--text-secondary)]" />,
        onExecute: () => closeAndRun(() => onOpenSettings(tab.id)),
      });
    }

    return out;
  }, [
    bots,
    query,
    activeBotId,
    extensions,
    onRunExtensionCommand,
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
          <Dialog.Title className="sr-only">命令面板</Dialog.Title>
          <Dialog.Description id="command-palette-desc" className="sr-only">
            搜索并切换智能体、执行快捷操作、切换外观主题或跳转到平台设置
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
              placeholder="搜索智能体、设置页或快捷操作…"
              aria-label="搜索命令"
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
                aria-label="清除搜索"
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
                未找到匹配「{query.trim()}」的命令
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
                <span>选择</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd>↵</Kbd>
                <span>执行</span>
              </span>
            </div>
            <button
              type="button"
              onClick={() => closeAndRun(() => onOpenSettings('general'))}
              className="inline-flex items-center gap-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            >
              <Settings className="h-3 w-3" />
              <span>打开设置</span>
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

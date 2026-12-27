import React from 'react';
import { Puzzle } from 'lucide-react';
import { TAB_GROUPS, TABS, type SettingsGroupId, type TabId } from './tabs';
import type { MessageKey, UiLocale } from '../../../lib/i18n';

export type SettingsNavGroupId = SettingsGroupId | 'extensions';

const GROUP_TITLES: Record<SettingsGroupId, { zh: string; hant: string; en: string }> = {
  appearance: { zh: '通用', hant: '通用', en: 'General' },
  models: { zh: '模型与运行', hant: '模型與運行', en: 'Models & Runtime' },
  automation: { zh: '能力与扩展', hant: '能力與擴充', en: 'Capabilities & Extensions' },
  env: { zh: '环境与安全', hant: '環境與安全', en: 'Hosts & Security' },
  data: { zh: '数据与用量', hant: '資料與用量', en: 'Data & Usage' },
};

const GROUP_DESCS: Record<SettingsNavGroupId, { zh: string; hant: string; en: string }> = {
  appearance: { zh: '明暗、语言、通知与默认偏好', hant: '明暗、語言、通知與預設偏好', en: 'Theme mode, language, notifications & defaults' },
  models: { zh: '厂商、上下文、运行限制与 Swarm', hant: '廠商、上下文、運行限制與 Swarm', en: 'Providers, context, limits & Swarm' },
  automation: { zh: '技能、模板、定时任务与工具接入', hant: '技能、模板、定時任務與工具接入', en: 'Skills, templates, schedules & integrations' },
  env: { zh: '远程机器连接与命令安全策略', hant: '遠端機器連線與指令安全策略', en: 'Remote hosts & command security policy' },
  data: { zh: '存储备份、用量统计与批量迁移', hant: '儲存備份、用量統計與批次遷移', en: 'Storage, backups, usage & migration' },
  extensions: { zh: '插件提供的设置面板', hant: '外掛提供的設定面板', en: 'Settings panels provided by plugins' },
};

const localeKey = (locale: UiLocale): 'zh' | 'hant' | 'en' =>
  locale === 'en' ? 'en' : locale === 'zh-Hant' ? 'hant' : 'zh';

/** 新增分组标题/说明/返回等文案按当前语言解析，无需改动全局 locale 词典文件。 */
export function getSettingsCopy(locale: UiLocale) {
  const k = localeKey(locale);
  return {
    groupTitle: (id: SettingsGroupId, fallback: string) => GROUP_TITLES[id]?.[k] ?? fallback,
    groupDesc: (id: SettingsNavGroupId) => GROUP_DESCS[id]?.[k] ?? '',
    modeTitle: k === 'en' ? 'Appearance' : k === 'hant' ? '外觀明暗' : '外观明暗',
    back: k === 'en' ? 'Back' : '返回',
    backAria: k === 'en' ? 'Back to settings list' : k === 'hant' ? '返回設定列表' : '返回设置列表',
    unsavedDot: k === 'en' ? 'Unsaved changes' : k === 'hant' ? '有未儲存的修改' : '有未保存的修改',
  };
}

export interface PluginTabNavItem {
  key: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  group: SettingsNavGroupId;
}

export interface SettingsNavEntry {
  key: string;
  kind: 'builtin' | 'plugin';
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  dirty: boolean;
  tabId?: TabId;
  pluginKey?: string;
}

export interface SettingsNavGroup {
  id: SettingsNavGroupId;
  title: string;
  desc?: string;
  icon: React.ComponentType<{ className?: string }>;
  dirty: boolean;
  entries: SettingsNavEntry[];
}

interface PluginSlotLike {
  key?: string | null;
  id: string;
  meta?: {
    id?: string;
    label?: unknown;
    icon?: unknown;
    group?: unknown;
    hostedSections?: unknown;
  } | null;
}

/** 检查是否已有活跃的 `app.settings.tab` 插件页在 meta.hostedSections 中声明承载了指定宿主区块。 */
export function isSettingsSectionHosted(
  entries: ReadonlyArray<{ meta?: { hostedSections?: unknown } | null }>,
  sectionId: string,
): boolean {
  return entries.some((entry) => {
    const hosted = entry.meta?.hostedSections;
    return Array.isArray(hosted) && hosted.includes(sectionId);
  });
}

const VALID_PLUGIN_GROUPS = new Set<string>([
  'appearance',
  'models',
  'automation',
  'env',
  'data',
  'extensions',
]);

/** 读取 `app.settings.tab` 的 meta（宽松兼容线 A 的 group/icon，不依赖合并时序）。 */
export function normalizePluginTab(
  item: PluginSlotLike,
  fallbackAppearanceIcon: React.ComponentType<{ className?: string }>,
  locale?: string,
): PluginTabNavItem {
  const key = item.key ?? item.meta?.id ?? item.id;
  const meta = item.meta ?? {};
  const rawLabel =
    typeof meta.label === 'function'
      ? (meta.label as (l?: string) => string)(locale)
      : meta.label;
  const label = (typeof rawLabel === 'string' && rawLabel.trim()) || key;
  const rawGroup = typeof meta.group === 'string' ? meta.group : '';
  const group: SettingsNavGroupId = VALID_PLUGIN_GROUPS.has(rawGroup)
    ? (rawGroup as SettingsNavGroupId)
    : 'extensions';
  const rawIcon = meta.icon as React.ComponentType<{ className?: string }> | undefined;
  const Icon =
    rawIcon && (typeof rawIcon === 'function' || typeof rawIcon === 'object')
      ? rawIcon
      : group === 'appearance'
        ? fallbackAppearanceIcon
        : Puzzle;
  return { key, label, icon: Icon, group };
}

/**
 * 统一的设置导航模型（桌面侧栏与手机两级列表共用）：
 * - 内置 18 个 tab 按 `TAB_GROUPS` 5 个分组；
 * - `meta.group === 'appearance'` 的插件放在外观组「通用」后、「关于」前；
 * - 未声明 `meta.group`（或声明为 `extensions`）的插件收进末尾「功能扩展」组，桌面/手机一致。
 */
export function buildSettingsNavGroups(input: {
  groups: typeof TAB_GROUPS;
  tabs: typeof TABS;
  plugins: PluginTabNavItem[];
  dirtyTabs: Set<TabId>;
  t: (key: MessageKey) => string;
  extensionsTitle: string;
  extensionsIcon: React.ComponentType<{ className?: string }>;
  locale?: UiLocale;
}): SettingsNavGroup[] {
  const copy = getSettingsCopy(input.locale ?? 'zh-Hans');
  const tabById = new Map(input.tabs.map((tab) => [tab.id, tab]));
  const groups: SettingsNavGroup[] = input.groups.map((group) => {
    const entries: SettingsNavEntry[] = [];
    for (const id of group.tabIds) {
      const meta = tabById.get(id);
      if (!meta) continue;
      entries.push({
        key: id,
        kind: 'builtin',
        label: input.t(meta.labelKey),
        icon: meta.icon,
        dirty: input.dirtyTabs.has(id as TabId),
        tabId: id,
      });
      if (group.id === 'appearance' && id === 'general') {
        for (const p of input.plugins.filter((pl) => pl.group === 'appearance')) {
          entries.push({
            key: `plugin:${p.key}`,
            kind: 'plugin',
            label: p.label,
            icon: p.icon,
            dirty: false,
            pluginKey: p.key,
          });
        }
      }
    }
    if (group.id !== 'appearance') {
      for (const p of input.plugins.filter((pl) => pl.group === group.id)) {
        entries.push({
          key: `plugin:${p.key}`,
          kind: 'plugin',
          label: p.label,
          icon: p.icon,
          dirty: false,
          pluginKey: p.key,
        });
      }
    }
    return {
      id: group.id,
      title: copy.groupTitle(group.id, group.title),
      desc: copy.groupDesc(group.id),
      icon: group.icon,
      dirty: entries.some((entry) => entry.dirty),
      entries,
    };
  });

  const extPlugins = input.plugins.filter((p) => p.group === 'extensions');
  if (extPlugins.length > 0) {
    groups.push({
      id: 'extensions',
      title: input.extensionsTitle,
      desc: copy.groupDesc('extensions'),
      icon: input.extensionsIcon,
      dirty: false,
      entries: extPlugins.map((p) => ({
        key: `plugin:${p.key}`,
        kind: 'plugin' as const,
        label: p.label,
        icon: p.icon,
        dirty: false,
        pluginKey: p.key,
      })),
    });
  }
  return groups;
}

/** 根据导航条目查找其所属分组 id（内置 tab 与插件 tab 通用）。 */
export function findGroupIdForEntry(
  groups: readonly SettingsNavGroup[],
  entry: Pick<SettingsNavEntry, 'key'>,
): SettingsNavGroupId | null {
  return groups.find((group) => group.entries.some((item) => item.key === entry.key))?.id ?? null;
}

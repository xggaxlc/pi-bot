import type React from 'react';
import {
  ArrowLeftRight,
  BarChart3,
  Bot,
  Boxes,
  CalendarClock,
  Cpu,
  Database,
  Gauge,
  Globe,
  Info,
  Layers,
  LayoutTemplate,
  Network,
  Palette,
  Puzzle,
  Server,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Timer,
} from 'lucide-react';
import type { MessageKey } from '../../../lib/i18n';
import type { SettingsTab } from '../../../store/route';

export type TabId = SettingsTab;

export const TABS: Array<{
  id: TabId;
  label: string;
  labelKey: MessageKey;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'general', label: '通用', labelKey: 'settings.tab.general', icon: SlidersHorizontal },
  { id: 'providers', label: '模型厂商', labelKey: 'settings.tab.providers', icon: Cpu },
  { id: 'environments', label: '远程机器', labelKey: 'settings.tab.environments', icon: Server },
  { id: 'mcp', label: 'MCP 服务', labelKey: 'settings.tab.mcp', icon: Boxes },
  { id: 'acp', label: 'ACP 智能体', labelKey: 'settings.tab.acp', icon: Bot },
  { id: 'extensions', label: '扩展管理', labelKey: 'settings.tab.extensions', icon: Puzzle },
  { id: 'browser', label: '浏览器', labelKey: 'settings.tab.browser', icon: Globe },
  { id: 'context', label: '上下文', labelKey: 'settings.tab.context', icon: Gauge },
  { id: 'limits', label: '运行限制', labelKey: 'settings.tab.limits', icon: Timer },
  { id: 'swarm', label: 'Swarm', labelKey: 'settings.tab.swarm', icon: Network },
  { id: 'schedule', label: '定时任务', labelKey: 'settings.tab.schedule', icon: CalendarClock },
  { id: 'security', label: '安全', labelKey: 'settings.tab.security', icon: ShieldAlert },
  { id: 'skills', label: '技能', labelKey: 'settings.tab.skills', icon: Sparkles },
  { id: 'templates', label: '模板', labelKey: 'settings.tab.templates', icon: LayoutTemplate },
  { id: 'data', label: '数据', labelKey: 'settings.tab.data', icon: Database },
  { id: 'usage', label: '用量', labelKey: 'settings.tab.usage', icon: BarChart3 },
  { id: 'transfer', label: '迁移', labelKey: 'settings.tab.transfer', icon: ArrowLeftRight },
  { id: 'about', label: '关于', labelKey: 'settings.tab.about', icon: Info },
];

export type SettingsGroupId = 'appearance' | 'models' | 'automation' | 'env' | 'data' | 'extensions';

export interface TabGroupMeta {
  id: SettingsGroupId;
  title: string;
  titleKey: MessageKey;
  descKey: string;
  descFallback: string;
  icon: React.ComponentType<{ className?: string }>;
  tabIds: TabId[];
}

/** 6 个一级分类：18 个内置页签 id 不变，hash 路由与草稿/保存状态机完全兼容。 */
export const TAB_GROUPS: TabGroupMeta[] = [
  {
    id: 'appearance',
    title: '通用',
    titleKey: 'settings.group.appearance',
    descKey: 'settings.groupDesc.appearance',
    descFallback: '明暗、语言、通知与默认偏好',
    icon: Palette,
    tabIds: ['general', 'about'],
  },
  {
    id: 'models',
    title: '模型与运行',
    titleKey: 'settings.group.models',
    descKey: 'settings.groupDesc.models',
    descFallback: '模型厂商、上下文、运行限制与 Swarm',
    icon: Cpu,
    tabIds: ['providers', 'context', 'limits', 'swarm'],
  },
  {
    id: 'automation',
    title: '能力与接入',
    titleKey: 'settings.group.automation',
    descKey: 'settings.groupDesc.automation',
    descFallback: '技能、模板、定时任务与外部工具接入',
    icon: Layers,
    tabIds: ['skills', 'templates', 'schedule', 'mcp', 'acp', 'browser'],
  },
  {
    id: 'env',
    title: '环境与安全',
    titleKey: 'settings.group.env',
    descKey: 'settings.groupDesc.env',
    descFallback: '远程机器连接与命令安全策略',
    icon: ShieldAlert,
    tabIds: ['environments', 'security'],
  },
  {
    id: 'data',
    title: '数据与用量',
    titleKey: 'settings.group.data',
    descKey: 'settings.groupDesc.data',
    descFallback: '附件存储、备份回收站、用量统计与批量迁移',
    icon: Database,
    tabIds: ['data', 'usage', 'transfer'],
  },
  {
    id: 'extensions',
    title: '功能扩展',
    titleKey: 'settings.group.extensions',
    descKey: 'settings.groupDesc.extensions',
    descFallback: '扩展的安装启停与各扩展的设置',
    icon: Puzzle,
    tabIds: ['extensions'],
  },
];

export const TABS_WITHOUT_FOOTER = new Set<TabId>([
  'skills',
  'templates',
  'providers',
  'environments',
  'security',
  'about',
  'schedule',
  'acp',
  'extensions',
  'browser',
  'usage',
  'transfer',
  // MCP 服务的新增/编辑/删除与 OAuth 全部即时自管，底栏对本页没有作用。
  'mcp',
  // 通用页的默认模型、时区与两个展示开关改为点击即保存，不再需要底栏。
  'general',
]);

/** 上下文 tab 里单独摆放的两个键，其余同组项进「高级」。 */
export const PINNED_CONTEXT_KEYS = ['compaction.enabled', 'compaction.triggerTokens'];

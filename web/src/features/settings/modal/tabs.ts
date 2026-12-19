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
  LayoutTemplate,
  Network,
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
  { id: 'extensions', label: '功能扩展', labelKey: 'settings.tab.extensions', icon: Puzzle },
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

export const TAB_GROUPS: Array<{ title: string; titleKey: MessageKey; tabIds: TabId[] }> = [
  { title: '外观与通用', titleKey: 'settings.group.appearance', tabIds: ['general', 'about'] },
  { title: '模型与算力', titleKey: 'settings.group.models', tabIds: ['providers', 'context', 'limits'] },
  { title: '自动化与能力', titleKey: 'settings.group.automation', tabIds: ['schedule', 'swarm', 'skills', 'templates', 'mcp', 'acp', 'extensions', 'browser'] },
  { title: '环境与安全', titleKey: 'settings.group.env', tabIds: ['environments', 'security'] },
  { title: '数据管理', titleKey: 'settings.group.data', tabIds: ['data', 'usage', 'transfer'] },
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

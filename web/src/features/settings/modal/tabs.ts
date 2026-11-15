import type React from 'react';
import {
  Boxes,
  CalendarClock,
  Cpu,
  Database,
  Gauge,
  Info,
  LayoutTemplate,
  Server,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Timer,
} from 'lucide-react';
import type { SettingsTab } from '../../../store/route';

export type TabId = SettingsTab;

export const TABS: Array<{ id: TabId; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'general', label: '通用', icon: SlidersHorizontal },
  { id: 'providers', label: '模型厂商', icon: Cpu },
  { id: 'environments', label: '远程机器', icon: Server },
  { id: 'mcp', label: 'MCP 服务', icon: Boxes },
  { id: 'context', label: '上下文', icon: Gauge },
  { id: 'limits', label: '运行限制', icon: Timer },
  { id: 'schedule', label: '定时任务', icon: CalendarClock },
  { id: 'security', label: '安全', icon: ShieldAlert },
  { id: 'skills', label: '技能', icon: Sparkles },
  { id: 'templates', label: '模板', icon: LayoutTemplate },
  { id: 'data', label: '数据', icon: Database },
  { id: 'about', label: '关于', icon: Info },
];

export const TAB_GROUPS: Array<{ title: string; tabIds: TabId[] }> = [
  { title: '外观与通用', tabIds: ['general', 'about'] },
  { title: '模型与算力', tabIds: ['providers', 'context', 'limits'] },
  { title: '自动化与能力', tabIds: ['schedule', 'skills', 'templates', 'mcp'] },
  { title: '环境与安全', tabIds: ['environments', 'security'] },
  { title: '数据管理', tabIds: ['data'] },
];

export const TABS_WITHOUT_FOOTER = new Set<TabId>([
  'skills',
  'templates',
  'providers',
  'environments',
  'about',
  'schedule',
]);

/** 上下文 tab 里单独摆放的两个键，其余同组项进「高级」。 */
export const PINNED_CONTEXT_KEYS = ['compaction.enabled', 'compaction.triggerTokens'];

/**
 * 跨会话记忆整理（`memory.dream*`）单独一块（D238）：模型与思考级别要挑模型、换模型还要重算选项，
 * 塞进「高级」折叠里既看不到也没法按要求过滤，所以这四个键不进「高级」。
 */
export const DREAM_CONTEXT_KEYS = [
  'memory.dreamEnabled',
  'memory.dreamIntervalHours',
  'memory.dreamModel',
  'memory.dreamThinking',
];

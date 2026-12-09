import { tDynamic } from './i18n';
import type { LucideIcon } from 'lucide-react';
import {
  BarChart3,
  BookOpen,
  Bot,
  Brain,
  Briefcase,
  Code,
  Coffee,
  Compass,
  Cpu,
  Eye,
  Layers,
  MessageSquare,
  PenTool,
  Rocket,
  Search,
  Shield,
  Sparkles,
  Terminal,
  Wrench,
  Zap,
} from 'lucide-react';

export interface BotIconMeta {
  id: string;
  label: string;
  icon: LucideIcon;
}

/**
 * 保持风格统一的 Bot 头像图标集：
 * 采用统一的 24x24 视口与标准轮廓风格，覆盖典型 Bot 的职能与个性。
 */
export const BOT_ICONS: BotIconMeta[] = [
  { id: 'bot', label: '智能助手', icon: Bot },
  { id: 'code', label: '研发编程', icon: Code },
  { id: 'terminal', label: '运维终端', icon: Terminal },
  { id: 'brain', label: '架构思考', icon: Brain },
  { id: 'chart', label: '产品度量', icon: BarChart3 },
  { id: 'search', label: '资料调研', icon: Search },
  { id: 'shield', label: '安全审查', icon: Shield },
  { id: 'wrench', label: '工程工具', icon: Wrench },
  { id: 'sparkles', label: '灵感创意', icon: Sparkles },
  { id: 'message', label: '问答沟通', icon: MessageSquare },
  { id: 'compass', label: '目标规划', icon: Compass },
  { id: 'rocket', label: '发布部署', icon: Rocket },
  { id: 'cpu', label: '底层系统', icon: Cpu },
  { id: 'layers', label: '任务编排', icon: Layers },
  { id: 'pen', label: '写作创作', icon: PenTool },
  { id: 'book', label: '知识文档', icon: BookOpen },
  { id: 'eye', label: '监控巡检', icon: Eye },
  { id: 'briefcase', label: '商务管理', icon: Briefcase },
  { id: 'zap', label: '极速执行', icon: Zap },
  { id: 'coffee', label: '生活陪伴', icon: Coffee },
];

export const DEFAULT_BOT_ICON = 'bot';

export function getBotIcon(iconId?: string): LucideIcon {
  if (!iconId) return Bot;
  const match = BOT_ICONS.find((item) => item.id === iconId);
  return match ? match.icon : Bot;
}

export interface BotColorMeta {
  id: string;
  value: string;
  label: string;
}

/**
 * 精选 Bot 主题色调调色板：
 * 高饱和度、现代感强、与白色图标形成高对比度。
 */
export const BOT_COLORS: BotColorMeta[] = [
  { id: 'emerald', value: '#10b981', label: '翡翠绿' },
  { id: 'teal', value: '#0d9488', label: '极客青' },
  { id: 'blue', value: '#3b82f6', label: '科技蓝' },
  { id: 'indigo', value: '#6366f1', label: '经典靛' },
  { id: 'violet', value: '#8b5cf6', label: '紫罗兰' },
  { id: 'rose', value: '#ec4899', label: '蔷薇粉' },
  { id: 'amber', value: '#f59e0b', label: '琥珀橙' },
  { id: 'red', value: '#ef4444', label: '珊瑚红' },
  { id: 'slate', value: '#64748b', label: '钛极灰' },
  { id: 'zinc', value: '#18181b', label: '暮夜黑' },
];

export const DEFAULT_BOT_COLOR = '#10b981';

export function getBotIconLabel(id: string, fallback = ''): string {
  return tDynamic(`dialogs.botIcons.${id}`, fallback);
}

export function getBotColorLabel(id: string, fallback = ''): string {
  return tDynamic(`dialogs.botColors.${id}`, fallback);
}

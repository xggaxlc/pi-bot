import { tDynamic } from './i18n';
import {
  BookGlyph,
  BotGlyph,
  BrainGlyph,
  BriefcaseGlyph,
  ChartGlyph,
  CodeGlyph,
  CoffeeGlyph,
  CompassGlyph,
  CpuGlyph,
  EyeGlyph,
  LayersGlyph,
  MessageGlyph,
  PenGlyph,
  RocketGlyph,
  SearchGlyph,
  ShieldGlyph,
  SparklesGlyph,
  TerminalGlyph,
  WrenchGlyph,
  ZapGlyph,
  type BotIconComponent,
  type BotIconProps,
} from '../components/botIconGlyphs';

export type { BotIconComponent, BotIconProps };

export interface BotIconMeta {
  id: string;
  label: string;
  icon: BotIconComponent;
}

/**
 * 极简纯色剪影 + 镂空胶囊眼 Bot 头像图标集：
 * 全套 20 枚原生 24×24 SVG 图标全部基于 `currentColor` 着色（SVG `<mask>` 镂空眼睛/提示符），
 * 可随所选 Bot 主题色与全部主题表面（frameless / solid / tinted-duotone / mono-hairline / soft-card / circle 及浅/深模式）实时自适应。
 */
export const BOT_ICONS: BotIconMeta[] = [
  { id: 'bot', label: '智能助手', icon: BotGlyph },
  { id: 'code', label: '研发编程', icon: CodeGlyph },
  { id: 'terminal', label: '运维终端', icon: TerminalGlyph },
  { id: 'brain', label: '架构思考', icon: BrainGlyph },
  { id: 'chart', label: '产品度量', icon: ChartGlyph },
  { id: 'search', label: '资料调研', icon: SearchGlyph },
  { id: 'shield', label: '安全审查', icon: ShieldGlyph },
  { id: 'wrench', label: '工程工具', icon: WrenchGlyph },
  { id: 'sparkles', label: '灵感创意', icon: SparklesGlyph },
  { id: 'message', label: '问答沟通', icon: MessageGlyph },
  { id: 'compass', label: '目标规划', icon: CompassGlyph },
  { id: 'rocket', label: '发布部署', icon: RocketGlyph },
  { id: 'cpu', label: '底层系统', icon: CpuGlyph },
  { id: 'layers', label: '任务编排', icon: LayersGlyph },
  { id: 'pen', label: '写作创作', icon: PenGlyph },
  { id: 'book', label: '知识文档', icon: BookGlyph },
  { id: 'eye', label: '监控巡检', icon: EyeGlyph },
  { id: 'briefcase', label: '商务管理', icon: BriefcaseGlyph },
  { id: 'zap', label: '极速执行', icon: ZapGlyph },
  { id: 'coffee', label: '生活陪伴', icon: CoffeeGlyph },
];

export const DEFAULT_BOT_ICON = 'bot';

export function getBotIcon(iconId?: string): BotIconComponent {
  if (!iconId) return BotGlyph;
  const match = BOT_ICONS.find((item) => item.id === iconId);
  return match ? match.icon : BotGlyph;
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

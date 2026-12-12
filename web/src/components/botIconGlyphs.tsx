import React from 'react';

export interface BotIconProps extends Omit<React.SVGProps<SVGSVGElement>, 'color'> {
  size?: number | string;
  strokeWidth?: number | string;
  /** 局部闭合双色调面层透明度（0 表示纯线框），默认 0.16 */
  fillOpacity?: number | string;
}

export type BotIconComponent = React.FC<BotIconProps>;

const DEFAULT_DUOTONE_OPACITY = 0.16;

function createBotGlyph(
  displayName: string,
  renderBody: (duotoneOpacity: number | string) => React.ReactNode,
): BotIconComponent {
  const Glyph: BotIconComponent = ({
    size = '1em',
    strokeWidth = 1.9,
    fillOpacity,
    fill: _ignoredFill,
    className,
    ...rest
  }) => {
    const duotoneOpacity = fillOpacity ?? DEFAULT_DUOTONE_OPACITY;
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        aria-hidden="true"
        {...rest}
      >
        {renderBody(duotoneOpacity)}
      </svg>
    );
  };
  Glyph.displayName = displayName;
  return Glyph;
}

/** 01. 智能助手 — 建筑几何机器人面罩 */
export const BotGlyph = createBotGlyph('BotGlyph', (op) => (
  <>
    <rect x="4.5" y="7" width="15" height="12" rx="2.75" fill="currentColor" fillOpacity={op} stroke="none" />
    <rect x="4.5" y="7" width="15" height="12" rx="2.75" />
    <path d="M12 7V4.25" />
    <circle cx="12" cy="3.25" r="1" fill="currentColor" stroke="none" />
    <path d="M4.5 11.75H2.75" />
    <path d="M21.25 11.75H19.5" />
    <circle cx="9.25" cy="12" r="1.15" fill="currentColor" stroke="none" />
    <circle cx="14.75" cy="12" r="1.15" fill="currentColor" stroke="none" />
    <path d="M9.5 15.5h5" />
  </>
));

/** 02. 研发编程 — 利落尖括号与内衬代码卡面 */
export const CodeGlyph = createBotGlyph('CodeGlyph', (op) => (
  <>
    <rect x="3" y="4.75" width="18" height="14.5" rx="2.5" fill="currentColor" fillOpacity={op} stroke="none" />
    <path d="M8.5 8.5 4.75 12l3.75 3.5" />
    <path d="M15.5 8.5 19.25 12l-3.75 3.5" />
    <path d="m13.25 7.25-2.5 9.5" />
  </>
));

/** 03. 运维终端 — 极简终端窗与提示符 */
export const TerminalGlyph = createBotGlyph('TerminalGlyph', (op) => (
  <>
    <path
      d="M3.25 8.75h17.5v8a2.5 2.5 0 0 1-2.5 2.5H5.75a2.5 2.5 0 0 1-2.5-2.5v-8Z"
      fill="currentColor"
      fillOpacity={op}
      stroke="none"
    />
    <rect x="3.25" y="4.75" width="17.5" height="14.5" rx="2.5" />
    <path d="M3.25 8.75h17.5" />
    <path d="m7.25 12 2.5 2-2.5 2" />
    <path d="M12.25 16h4.25" />
  </>
));

/** 04. 架构思考 — 对称双叶结构脑 */
export const BrainGlyph = createBotGlyph('BrainGlyph', (op) => (
  <>
    <path
      d="M12 5.25A3.25 3.25 0 0 0 6.75 7.5a3 3 0 0 0-2.5 2.95c0 1.05.55 1.98 1.38 2.5a3.1 3.1 0 0 0-.63 1.88A3.25 3.25 0 0 0 8.25 18a2.75 2.75 0 0 0 3.75.75V5.25Z"
      fill="currentColor"
      fillOpacity={op}
      stroke="none"
    />
    <path
      d="M12 5.25a3.25 3.25 0 0 1 5.25 2.25 3 3 0 0 1 2.5 2.95c0 1.05-.55 1.98-1.38 2.5.4.53.63 1.18.63 1.88A3.25 3.25 0 0 1 15.75 18 2.75 2.75 0 0 1 12 18.75V5.25Z"
      fill="currentColor"
      fillOpacity={op}
      stroke="none"
    />
    <path d="M12 5.25A3.25 3.25 0 0 0 6.75 7.5a3 3 0 0 0-2.5 2.95c0 1.05.55 1.98 1.38 2.5a3.1 3.1 0 0 0-.63 1.88A3.25 3.25 0 0 0 8.25 18 2.75 2.75 0 0 0 12 18.75" />
    <path d="M12 5.25a3.25 3.25 0 0 1 5.25 2.25 3 3 0 0 1 2.5 2.95c0 1.05-.55 1.98-1.38 2.5.4.53.63 1.18.63 1.88A3.25 3.25 0 0 1 15.75 18 2.75 2.75 0 0 1 12 18.75" />
    <path d="M12 5.25v13.5" />
    <path d="M8.5 10.5H12" />
    <path d="M12 13.75h3.5" />
  </>
));

/** 05. 产品度量 — 三阶建筑柱状图 */
export const ChartGlyph = createBotGlyph('ChartGlyph', (op) => (
  <>
    <rect x="4.75" y="13" width="3.5" height="6.5" rx="0.9" fill="currentColor" fillOpacity={op} stroke="none" />
    <rect x="10.25" y="9" width="3.5" height="10.5" rx="0.9" fill="currentColor" fillOpacity={op} stroke="none" />
    <rect x="15.75" y="4.75" width="3.5" height="14.75" rx="0.9" fill="currentColor" fillOpacity={op} stroke="none" />
    <rect x="4.75" y="13" width="3.5" height="6.5" rx="0.9" />
    <rect x="10.25" y="9" width="3.5" height="10.5" rx="0.9" />
    <rect x="15.75" y="4.75" width="3.5" height="14.75" rx="0.9" />
    <path d="M3.25 19.5h17.5" />
  </>
));

/** 06. 资料调研 — 精密光学放大镜 */
export const SearchGlyph = createBotGlyph('SearchGlyph', (op) => (
  <>
    <circle cx="10.75" cy="10.75" r="6.5" fill="currentColor" fillOpacity={op} stroke="none" />
    <circle cx="10.75" cy="10.75" r="6.5" />
    <path d="M8.25 8.5a3.5 3.5 0 0 1 2.5-1" />
    <path d="m15.6 15.6 4.4 4.4" />
  </>
));

/** 07. 安全审查 — 几何盾牌与校验钩 */
export const ShieldGlyph = createBotGlyph('ShieldGlyph', (op) => (
  <>
    <path
      d="M12 3.25 4.75 6v5.25c0 4.65 3.1 8.35 7.25 9.5 4.15-1.15 7.25-4.85 7.25-9.5V6L12 3.25Z"
      fill="currentColor"
      fillOpacity={op}
      stroke="none"
    />
    <path d="M12 3.25 4.75 6v5.25c0 4.65 3.1 8.35 7.25 9.5 4.15-1.15 7.25-4.85 7.25-9.5V6L12 3.25Z" />
    <path d="m9.25 12 2 2 3.75-4" />
  </>
));

/** 08. 工程工具 — 精密几何扳手 */
export const WrenchGlyph = createBotGlyph('WrenchGlyph', (op) => (
  <>
    <path
      d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l2.75-2.75a5.5 5.5 0 0 1-7.3 7.3L6.8 20.2a2.12 2.12 0 0 1-3-3l6.35-6.35a5.5 5.5 0 0 1 7.3-7.3L14.7 6.3Z"
      fill="currentColor"
      fillOpacity={op}
      stroke="none"
    />
    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l2.75-2.75a5.5 5.5 0 0 1-7.3 7.3L6.8 20.2a2.12 2.12 0 0 1-3-3l6.35-6.35a5.5 5.5 0 0 1 7.3-7.3L14.7 6.3Z" />
  </>
));

/** 09. 灵感创意 — 锐利四芒星群 */
export const SparklesGlyph = createBotGlyph('SparklesGlyph', (op) => (
  <>
    <path
      d="m11 3.75 1.85 5.4 5.4 1.85-5.4 1.85L11 18.25l-1.85-5.4-5.4-1.85 5.4-1.85L11 3.75Z"
      fill="currentColor"
      fillOpacity={op}
      stroke="none"
    />
    <path d="m11 3.75 1.85 5.4 5.4 1.85-5.4 1.85L11 18.25l-1.85-5.4-5.4-1.85 5.4-1.85L11 3.75Z" />
    <path d="M18.25 4v3.5" />
    <path d="M16.5 5.75H20" />
    <path d="M17.5 16.5v2.5" />
    <path d="M16.25 17.75h2.5" />
  </>
));

/** 10. 问答沟通 — 利落对话气泡 */
export const MessageGlyph = createBotGlyph('MessageGlyph', (op) => (
  <>
    <path
      d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7.25a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 3.5V16.25H6.5A2.5 2.5 0 0 1 4 13.75V6.5Z"
      fill="currentColor"
      fillOpacity={op}
      stroke="none"
    />
    <path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7.25a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 3.5V16.25H6.5A2.5 2.5 0 0 1 4 13.75V6.5Z" />
    <path d="M8.5 8.75h7" />
    <path d="M8.5 12h4.25" />
  </>
));

/** 11. 目标规划 — 精密菱针罗盘 */
export const CompassGlyph = createBotGlyph('CompassGlyph', (op) => (
  <>
    <path
      d="m16 8-2.25 5.75L8 16l2.25-5.75L16 8Z"
      fill="currentColor"
      fillOpacity={op}
      stroke="none"
    />
    <circle cx="12" cy="12" r="8.5" />
    <path d="m16 8-2.25 5.75L8 16l2.25-5.75L16 8Z" />
    <circle cx="12" cy="12" r="0.9" fill="currentColor" stroke="none" />
  </>
));

/** 12. 发布部署 — 极简几何火箭 */
export const RocketGlyph = createBotGlyph('RocketGlyph', (op) => (
  <>
    <path
      d="M18.75 5.25c-4.4 0-8.4 2.15-10.75 5.75l4.95 4.95c3.6-2.35 5.8-6.35 5.8-10.7Z"
      fill="currentColor"
      fillOpacity={op}
      stroke="none"
    />
    <path d="M18.75 5.25c-4.4 0-8.4 2.15-10.75 5.75l4.95 4.95c3.6-2.35 5.8-6.35 5.8-10.7Z" />
    <path d="M9.5 9.25 5.5 10l-1.5 2.75 3.25.75" />
    <path d="m14.75 14.5-.75 4-2.75 1.5-.75-3.25" />
    <circle cx="14.25" cy="9.75" r="1.25" fill="currentColor" stroke="none" />
    <path d="M5.25 18.75 7.5 16.5" />
  </>
));

/** 13. 底层系统 — 精密架构芯片 */
export const CpuGlyph = createBotGlyph('CpuGlyph', (op) => (
  <>
    <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" fillOpacity={op} stroke="none" />
    <rect x="6" y="6" width="12" height="12" rx="2" />
    <rect x="9.5" y="9.5" width="5" height="5" rx="0.75" />
    <path d="M9.5 3.25V6" />
    <path d="M14.5 3.25V6" />
    <path d="M9.5 18v2.75" />
    <path d="M14.5 18v2.75" />
    <path d="M3.25 9.5H6" />
    <path d="M3.25 14.5H6" />
    <path d="M18 9.5h2.75" />
    <path d="M18 14.5h2.75" />
  </>
));

/** 14. 任务编排 — 建筑等轴叠层 */
export const LayersGlyph = createBotGlyph('LayersGlyph', (op) => (
  <>
    <path d="M12 4 3.75 8.25 12 12.5l8.25-4.25L12 4Z" fill="currentColor" fillOpacity={op} stroke="none" />
    <path d="M12 4 3.75 8.25 12 12.5l8.25-4.25L12 4Z" />
    <path d="M3.75 12.25 12 16.5l8.25-4.25" />
    <path d="M3.75 16.25 12 20.5l8.25-4.25" />
  </>
));

/** 15. 写作创作 — 建筑感钢笔尖 */
export const PenGlyph = createBotGlyph('PenGlyph', (op) => (
  <>
    <path
      d="m13.75 5.25 5 5-5.75 7.5-7.75 1 1-7.75 7.5-5.75Z"
      fill="currentColor"
      fillOpacity={op}
      stroke="none"
    />
    <path d="m13.75 5.25 5 5-5.75 7.5-7.75 1 1-7.75 7.5-5.75Z" />
    <path d="m15.25 3.75 5 5" />
    <path d="m5.25 18.75 5.25-5.25" />
    <circle cx="11.5" cy="12.5" r="1.15" fill="currentColor" stroke="none" />
  </>
));

/** 16. 知识文档 — 对开编辑书册 */
export const BookGlyph = createBotGlyph('BookGlyph', (op) => (
  <>
    <path
      d="M3.75 6.25A1.75 1.75 0 0 1 5.5 4.5h3.75A2.75 2.75 0 0 1 12 7.25v12a2.5 2.5 0 0 0-2.25-1.5H5.5a1.75 1.75 0 0 1-1.75-1.75V6.25Z"
      fill="currentColor"
      fillOpacity={op}
      stroke="none"
    />
    <path
      d="M20.25 6.25a1.75 1.75 0 0 0-1.75-1.75h-3.75A2.75 2.75 0 0 0 12 7.25v12a2.5 2.5 0 0 1 2.25-1.5h4.25a1.75 1.75 0 0 0 1.75-1.75V6.25Z"
      fill="currentColor"
      fillOpacity={op}
      stroke="none"
    />
    <path d="M12 7.25A2.75 2.75 0 0 0 9.25 4.5H5.5a1.75 1.75 0 0 0-1.75 1.75V16a1.75 1.75 0 0 0 1.75 1.75h4.25A2.5 2.5 0 0 1 12 19.25" />
    <path d="M12 7.25a2.75 2.75 0 0 1 2.75-2.75h3.75a1.75 1.75 0 0 1 1.75 1.75V16a1.75 1.75 0 0 1-1.75 1.75h-4.25A2.5 2.5 0 0 0 12 19.25" />
    <path d="M12 7.25v12" />
  </>
));

/** 17. 监控巡检 — 精密巡检之眼 */
export const EyeGlyph = createBotGlyph('EyeGlyph', (op) => (
  <>
    <circle cx="12" cy="12" r="3.5" fill="currentColor" fillOpacity={op} stroke="none" />
    <path d="M2.75 12C4.6 8 8 6 12 6s7.4 2 9.25 6c-1.85 4-5.25 6-9.25 6s-7.4-2-9.25-6Z" />
    <circle cx="12" cy="12" r="3.25" />
    <circle cx="12" cy="12" r="1" fill="currentColor" stroke="none" />
  </>
));

/** 18. 商务管理 — 极简公文包 */
export const BriefcaseGlyph = createBotGlyph('BriefcaseGlyph', (op) => (
  <>
    <path
      d="M3.75 9.5a2 2 0 0 1 2-2h12.5a2 2 0 0 1 2 2v2.25c-2.55 1.05-5.35 1.6-8.25 1.6s-5.7-.55-8.25-1.6V9.5Z"
      fill="currentColor"
      fillOpacity={op}
      stroke="none"
    />
    <rect x="3.75" y="7.5" width="16.5" height="12" rx="2" />
    <path d="M9 7.5V5.75A1.75 1.75 0 0 1 10.75 4h2.5A1.75 1.75 0 0 1 15 5.75V7.5" />
    <path d="M3.75 11.75c2.55 1.05 5.35 1.6 8.25 1.6s5.7-.55 8.25-1.6" />
    <path d="M11 13.35h2" />
  </>
));

/** 19. 极速执行 — 锐角闪电 */
export const ZapGlyph = createBotGlyph('ZapGlyph', (op) => (
  <>
    <path
      d="M13.5 3.25 5.25 13.25h6L10.5 20.75l8.25-10h-6l.75-7.5Z"
      fill="currentColor"
      fillOpacity={op}
      stroke="none"
    />
    <path d="M13.5 3.25 5.25 13.25h6L10.5 20.75l8.25-10h-6l.75-7.5Z" />
  </>
));

/** 20. 生活陪伴 — 极简几何咖啡杯 */
export const CoffeeGlyph = createBotGlyph('CoffeeGlyph', (op) => (
  <>
    <path
      d="M4.5 9.5h11.5v4.75a4.25 4.25 0 0 1-4.25 4.25H8.75a4.25 4.25 0 0 1-4.25-4.25V9.5Z"
      fill="currentColor"
      fillOpacity={op}
      stroke="none"
    />
    <path d="M4.5 9.5h11.5v4.75a4.25 4.25 0 0 1-4.25 4.25H8.75a4.25 4.25 0 0 1-4.25-4.25V9.5Z" />
    <path d="M16 10.5h1.5a2.5 2.5 0 0 1 0 5H16" />
    <path d="M4.25 20.5h12" />
    <path d="M8.25 4.5v2.25" />
    <path d="M12.25 4.5v2.25" />
  </>
));

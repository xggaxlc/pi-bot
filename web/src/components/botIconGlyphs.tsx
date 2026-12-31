import React, { useId } from 'react';

export interface BotIconProps extends Omit<React.SVGProps<SVGSVGElement>, 'color'> {
  size?: number | string;
  strokeWidth?: number | string;
  /** 兼容保留字段（旧双色调图标参数），极简纯色剪影版本默认忽略。 */
  fillOpacity?: number | string;
}

export type BotIconComponent = React.FC<BotIconProps>;

/** 默认两只镂空胶囊眼（居中对称）。 */
function CapsuleEyes({
  lx = 8.4,
  rx = 13.2,
  y = 10.1,
  w = 2.4,
  h = 4.2,
  radius = 1.2,
}: {
  lx?: number;
  rx?: number;
  y?: number;
  w?: number;
  h?: number;
  radius?: number;
}) {
  return (
    <g className="pb-avatar-eyes">
      <rect className="pb-avatar-eye" x={lx} y={y} width={w} height={h} rx={radius} fill="black" />
      <rect className="pb-avatar-eye" x={rx} y={y} width={w} height={h} rx={radius} fill="black" />
    </g>
  );
}

/**
 * 创建极简纯色剪影 + 镂空胶囊眼 Bot 图标：
 * - 全部基于 `currentColor` 单色纯色块渲染（无描边、无渐变、无硬编码色值）；
 * - 眼睛通过 SVG `<mask>` 真正镂空，无缝适配任意背景色与浅/深主题；
 * - 保留 `strokeWidth` prop 透传以兼容主题包 `strokeScale` 测试契约。
 */
function createBotGlyph(
  displayName: string,
  renderSilhouette: () => React.ReactNode,
  renderCutout: () => React.ReactNode = () => <CapsuleEyes />,
): BotIconComponent {
  const Glyph: BotIconComponent = ({
    size = '1em',
    strokeWidth,
    fillOpacity: _ignoredFillOpacity,
    fill: _ignoredFill,
    className,
    ...rest
  }) => {
    const rawId = useId();
    const maskId = `pb-avatar-mask-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="currentColor"
        stroke="none"
        strokeWidth={strokeWidth}
        className={className}
        aria-hidden="true"
        data-avatar-glyph={displayName}
        {...rest}
      >
        <defs>
          <mask id={maskId}>
            <rect x="0" y="0" width="24" height="24" fill="white" />
            {renderCutout()}
          </mask>
        </defs>
        <g mask={`url(#${maskId})`}>{renderSilhouette()}</g>
      </svg>
    );
  };
  Glyph.displayName = displayName;
  return Glyph;
}

/** 01. 智能助手 — 圆润机器人头 + 天线 + 小耳朵 */
export const BotGlyph = createBotGlyph(
  'BotGlyph',
  () => (
    <>
      <circle cx="12" cy="3.6" r="1.45" />
      <rect x="11.1" y="4.3" width="1.8" height="3.2" rx="0.9" />
      <rect x="2.4" y="10.4" width="3.2" height="5.2" rx="1.6" />
      <rect x="18.4" y="10.4" width="3.2" height="5.2" rx="1.6" />
      <rect x="4.6" y="6.8" width="14.8" height="12.6" rx="5.2" />
    </>
  ),
  () => <CapsuleEyes lx={8.5} rx={13.1} y={11.1} w={2.4} h={4.1} radius={1.2} />,
);

/** 02. 研发编程 — 粗圆尖括号 < > 夹两只小胶囊眼 */
export const CodeGlyph = createBotGlyph('CodeGlyph', () => (
  <>
    <path
      d="M6.4 7.6 2.1 12l4.3 4.4"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M17.6 7.6 21.9 12l-4.3 4.4"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <g className="pb-avatar-eyes">
      <rect className="pb-avatar-eye" x="8.8" y="9.8" width="2.2" height="4.4" rx="1.1" />
      <rect className="pb-avatar-eye" x="13.0" y="9.8" width="2.2" height="4.4" rx="1.1" />
    </g>
  </>
), () => null);

/** 03. 运维终端 — 圆角终端窗 + 镂空 >_ 提示符 */
export const TerminalGlyph = createBotGlyph(
  'TerminalGlyph',
  () => <rect x="2.6" y="4.5" width="18.8" height="15" rx="4.6" />,
  () => (
    <g className="pb-avatar-eyes">
      <path
        d="M6.8 9.2 10.2 12l-3.4 2.8"
        fill="none"
        stroke="black"
        strokeWidth="2.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect className="pb-avatar-terminal-cursor" x="11.8" y="13.3" width="5.2" height="2.2" rx="1.1" fill="black" />
    </g>
  ),
);

/** 04. 架构思考 — 圆润有机大脑剪影 */
export const BrainGlyph = createBotGlyph(
  'BrainGlyph',
  () => (
    <>
      <circle cx="8.2" cy="10.2" r="4.6" />
      <circle cx="15.2" cy="10.0" r="4.6" />
      <circle cx="11.8" cy="7.4" r="4.2" />
      <circle cx="7.4" cy="13.0" r="3.6" />
      <circle cx="16.2" cy="12.8" r="3.6" />
      <rect x="7.6" y="10.2" width="8.6" height="6.4" rx="3" />
      <rect x="13.1" y="14.5" width="2.8" height="5.4" rx="1.4" />
    </>
  ),
  () => <CapsuleEyes lx={8.7} rx={12.9} y={8.8} w={2.2} h={3.8} radius={1.1} />,
);

/** 05. 产品度量 — 三阶圆角阶梯柱状剪影 */
export const ChartGlyph = createBotGlyph(
  'ChartGlyph',
  () => (
    <>
      <rect x="3.2" y="12.2" width="17.6" height="7.6" rx="2.4" />
      <rect x="9.0" y="8.2" width="11.8" height="11.6" rx="2.4" />
      <rect x="14.8" y="4.2" width="6.0" height="15.6" rx="2.2" />
    </>
  ),
  () => <CapsuleEyes lx={8.7} rx={12.9} y={13.5} w={2.2} h={3.8} radius={1.1} />,
);

/** 06. 资料调研 — 实心放大镜 + 斜柄 */
export const SearchGlyph = createBotGlyph(
  'SearchGlyph',
  () => (
    <>
      <circle cx="10.4" cy="10.4" r="7.4" />
      <path
        d="M15.6 15.6 20.4 20.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="3.8"
        strokeLinecap="round"
      />
    </>
  ),
  () => <CapsuleEyes lx={7.2} rx={11.4} y={8.5} w={2.2} h={3.9} radius={1.1} />,
);

/** 07. 安全审查 — 柔润盾牌剪影 */
export const ShieldGlyph = createBotGlyph(
  'ShieldGlyph',
  () => (
    <path d="M12 2.4c1.2 0 4.8 1.8 7.1 2.4.9.2 1.5 1 1.5 1.9 0 6.1-3.1 11.4-7.9 14.5a1.4 1.4 0 0 1-1.4 0C6.5 18.1 3.4 12.8 3.4 6.7c0-.9.6-1.7 1.5-1.9C7.2 4.2 10.8 2.4 12 2.4Z" />
  ),
  () => <CapsuleEyes lx={8.5} rx={13.2} y={9.1} w={2.3} h={4.1} radius={1.15} />,
);

/** 08. 工程工具 — 斜向圆润扳手剪影 */
export const WrenchGlyph = createBotGlyph(
  'WrenchGlyph',
  () => (
    <>
      <path
        d="M5.2 18.8 12.8 11.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="5.2"
        strokeLinecap="round"
      />
      <path d="M15.2 2.6a6 6 0 0 1 2.1.4L14.2 6.1a2.1 2.1 0 0 0 3 3l3.1-3.1a6 6 0 1 1-5.1-3.4Z" />
    </>
  ),
  () => <CapsuleEyes lx={8.8} rx={12.8} y={10.5} w={2.1} h={3.6} radius={1.05} />,
);

/** 09. 灵感创意 — 胖萌圆角四角星 */
export const SparklesGlyph = createBotGlyph(
  'SparklesGlyph',
  () => (
    <path d="M12 2.2c1.1 0 1.8 2.9 2.7 4.7.9 1.8 2.1 2.4 4.1 3.1 1.7.6 3.1 1.1 3.1 2s-1.4 1.4-3.1 2c-2 .7-3.2 1.3-4.1 3.1-.9 1.8-1.6 4.7-2.7 4.7s-1.8-2.9-2.7-4.7c-.9-1.8-2.1-2.4-4.1-3.1-1.7-.6-3.1-1.1-3.1-2s1.4-1.4 3.1-2c2-.7 3.2-1.3 4.1-3.1C10.2 5.1 10.9 2.2 12 2.2Z" />
  ),
  () => <CapsuleEyes lx={8.6} rx={13.1} y={9.9} w={2.2} h={4.0} radius={1.1} />,
);

/** 10. 问答沟通 — 圆润对话气泡 + 左下小尾 */
export const MessageGlyph = createBotGlyph(
  'MessageGlyph',
  () => (
    <>
      <ellipse cx="12" cy="11.2" rx="9.1" ry="7.9" />
      <path d="M5.2 15.8 3.6 20.4c-.2.5.3.9.8.7l4.6-2.1Z" />
    </>
  ),
  () => <CapsuleEyes lx={8.4} rx={13.2} y={9.2} w={2.4} h={4.2} radius={1.2} />,
);

/** 11. 目标规划 — 带右上小箭尖的圆润指南针 */
export const CompassGlyph = createBotGlyph(
  'CompassGlyph',
  () => (
    <>
      <circle cx="11.6" cy="12.6" r="8.2" />
      <path d="M13.6 5.2 19.6 3.6a.9.9 0 0 1 1.1 1.1l-1.6 6Z" />
    </>
  ),
  () => <CapsuleEyes lx={8.1} rx={12.8} y={10.5} w={2.3} h={4.1} radius={1.15} />,
);

/** 12. 发布部署 — 胖火箭 + 左右小翼 */
export const RocketGlyph = createBotGlyph(
  'RocketGlyph',
  () => (
    <>
      <path d="M12 2.2c2.8 2.2 5.2 6.2 5.2 11.2 0 2.5-.6 4.8-1.4 6.2a1.4 1.4 0 0 1-1.2.7H9.4a1.4 1.4 0 0 1-1.2-.7c-.8-1.4-1.4-3.7-1.4-6.2C6.8 8.4 9.2 4.4 12 2.2Z" />
      <path d="M7.1 12.8 3.8 16.4c-.5.5-.2 1.4.5 1.6l3.3.7Z" />
      <path d="M16.9 12.8 20.2 16.4c.5.5.2 1.4-.5 1.6l-3.3.7Z" />
    </>
  ),
  () => <CapsuleEyes lx={8.8} rx={13.0} y={10.0} w={2.2} h={3.8} radius={1.1} />,
);

/** 13. 底层系统 — 四边各有 3 根短圆引脚的芯片 */
export const CpuGlyph = createBotGlyph(
  'CpuGlyph',
  () => (
    <>
      <rect x="5.4" y="5.4" width="13.2" height="13.2" rx="3.4" />
      {/* Top */}
      <rect x="7.8" y="2.2" width="1.9" height="3.8" rx="0.95" />
      <rect x="11.05" y="2.2" width="1.9" height="3.8" rx="0.95" />
      <rect x="14.3" y="2.2" width="1.9" height="3.8" rx="0.95" />
      {/* Bottom */}
      <rect x="7.8" y="18.0" width="1.9" height="3.8" rx="0.95" />
      <rect x="11.05" y="18.0" width="1.9" height="3.8" rx="0.95" />
      <rect x="14.3" y="18.0" width="1.9" height="3.8" rx="0.95" />
      {/* Left */}
      <rect x="2.2" y="7.8" width="3.8" height="1.9" rx="0.95" />
      <rect x="2.2" y="11.05" width="3.8" height="1.9" rx="0.95" />
      <rect x="2.2" y="14.3" width="3.8" height="1.9" rx="0.95" />
      {/* Right */}
      <rect x="18.0" y="7.8" width="3.8" height="1.9" rx="0.95" />
      <rect x="18.0" y="11.05" width="3.8" height="1.9" rx="0.95" />
      <rect x="18.0" y="14.3" width="3.8" height="1.9" rx="0.95" />
    </>
  ),
  () => <CapsuleEyes lx={8.6} rx={13.1} y={10.1} w={2.2} h={3.8} radius={1.1} />,
);

/** 14. 任务编排 — 双层圆润叠片剪影 */
export const LayersGlyph = createBotGlyph(
  'LayersGlyph',
  () => (
    <>
      <path d="M12 2.4c.7 0 1.4.2 2 .6l6 3.7c1.4.9 1.4 2.9 0 3.8l-6 3.7a3.8 3.8 0 0 1-4 0l-6-3.7c-1.4-.9-1.4-2.9 0-3.8l6-3.7c.6-.4 1.3-.6 2-.6Z" />
      <path d="M12 9.8c.7 0 1.4.2 2 .6l6 3.7c1.4.9 1.4 2.9 0 3.8l-6 3.7a3.8 3.8 0 0 1-4 0l-6-3.7c-1.4-.9-1.4-2.9 0-3.8l6-3.7c.6-.4 1.3-.6 2-.6Z" />
    </>
  ),
  () => <CapsuleEyes lx={8.6} rx={13.1} y={6.7} w={2.2} h={3.7} radius={1.1} />,
);

/** 15. 写作创作 — 圆润斜向画笔剪影 */
export const PenGlyph = createBotGlyph(
  'PenGlyph',
  () => (
    <path d="M14.6 3.8a4.2 4.2 0 0 1 5.9 5.9L10.8 19.4a4.2 4.2 0 0 1-2.2 1.1l-4.2.9a1.1 1.1 0 0 1-1.3-1.3l.9-4.2a4.2 4.2 0 0 1 1.1-2.2Z" />
  ),
  () => <CapsuleEyes lx={11.1} rx={15.1} y={7.6} w={2.1} h={3.6} radius={1.05} />,
);

/** 16. 知识文档 — 圆润翻开书本剪影 */
export const BookGlyph = createBotGlyph(
  'BookGlyph',
  () => (
    <path d="M5.2 4.5c2.2 0 4.4.8 6.1 2a1.2 1.2 0 0 0 1.4 0c1.7-1.2 3.9-2 6.1-2 1.3 0 2.4 1.1 2.4 2.4v10.2c0 1.3-1.1 2.4-2.4 2.4-2.1 0-4.1.5-5.7 1.3a2.4 2.4 0 0 1-2.2 0c-1.6-.8-3.6-1.3-5.7-1.3-1.3 0-2.4-1.1-2.4-2.4V6.9c0-1.3 1.1-2.4 2.4-2.4Z" />
  ),
  () => <CapsuleEyes lx={8.5} rx={13.2} y={10.1} w={2.3} h={4.1} radius={1.15} />,
);

/** 17. 监控巡检 — 柔润杏眼 + 镂空月牙瞳孔 */
export const EyeGlyph = createBotGlyph(
  'EyeGlyph',
  () => (
    <path d="M12 5.2c4.8 0 8.5 3.1 10.1 6.1a1.5 1.5 0 0 1 0 1.4c-1.6 3-5.3 6.1-10.1 6.1S3.5 15.7 1.9 12.7a1.5 1.5 0 0 1 0-1.4C3.5 8.3 7.2 5.2 12 5.2Z" />
  ),
  () => (
    <g className="pb-avatar-eyes">
      <circle className="pb-avatar-eye" cx="12" cy="12" r="4.1" fill="black" />
      <circle cx="13.5" cy="10.4" r="1.55" fill="white" />
    </g>
  ),
);

/** 18. 商务管理 — 圆润公文包 + 顶部提手 */
export const BriefcaseGlyph = createBotGlyph(
  'BriefcaseGlyph',
  () => (
    <>
      <path
        d="M8.6 7.8V6.2A2.2 2.2 0 0 1 10.8 4h2.4a2.2 2.2 0 0 1 2.2 2.2v1.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.3"
        strokeLinecap="round"
      />
      <rect x="2.8" y="6.8" width="18.4" height="13.2" rx="4.2" />
    </>
  ),
  () => <CapsuleEyes lx={8.5} rx={13.2} y={11.5} w={2.3} h={4.0} radius={1.15} />,
);

/** 19. 极速执行 — 胖萌圆角闪电剪影 */
export const ZapGlyph = createBotGlyph(
  'ZapGlyph',
  () => (
    <path d="M13.5 2.4c.8-.5 1.8.2 1.6 1.1l-1.1 5.6h4.2c1.1 0 1.6 1.3.9 2.1l-8.1 9.9c-.6.7-1.8.2-1.6-.7l1.1-5.6H6.3c-1.1 0-1.6-1.3-.9-2.1l8.1-9.9Z" />
  ),
  () => <CapsuleEyes lx={8.8} rx={12.9} y={9.9} w={2.1} h={3.7} radius={1.05} />,
);

/** 20. 生活陪伴 — 圆润马克杯 + 右侧手柄 */
export const CoffeeGlyph = createBotGlyph(
  'CoffeeGlyph',
  () => (
    <>
      <path
        d="M17.2 8.8h1.8a2.7 2.7 0 0 1 0 5.4h-1.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
      />
      <rect x="3.4" y="6.2" width="14.2" height="13.4" rx="5.2" />
    </>
  ),
  () => <CapsuleEyes lx={7.2} rx={11.5} y={10.8} w={2.2} h={3.9} radius={1.1} />,
);

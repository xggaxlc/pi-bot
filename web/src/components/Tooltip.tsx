import React from 'react';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';

/**
 * 全站 hover 提示。原生 `title` 要等约 1 秒才出现，交互按钮上体验很差，所以统一换成 Radix Tooltip。
 *
 * `Hint` 不带 Provider：Provider 由 `App` 在最外层包一次（`delayDuration={120}` /
 * `skipDelayDuration={300}`），这样鼠标扫过一排按钮时只有第一次有 120ms 延迟，后续瞬时出现；
 * 反过来在 `Hint` 里各包一层会让 skip 逻辑失效，且嵌套 Provider 会互相覆盖配置。
 */
export const TooltipProvider = TooltipPrimitive.Provider;

/** 长文本截断到 200 字，避免浮层变成一屏。 */
export function clipHint(text: string, max = 200): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

interface HintProps {
  /** 空字符串 / null 时不渲染浮层，直接返回 children。 */
  label: React.ReactNode;
  side?: 'top' | 'right' | 'bottom' | 'left';
  children: React.ReactNode;
}

export const Hint: React.FC<HintProps> = ({ label, side = 'top', children }) => {
  const empty = label === null || label === undefined || (typeof label === 'string' && label.trim() === '');
  if (empty) return <>{children}</>;

  return (
    <TooltipPrimitive.Root delayDuration={120} disableHoverableContent>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side={side}
          sideOffset={6}
          collisionPadding={8}
          className="z-[60] max-w-[280px] pointer-events-none whitespace-pre-line rounded-lg bg-[var(--bg-tooltip,rgba(31,30,27,0.95))] border border-white/10 px-2.5 py-1.5 text-[11px] leading-relaxed text-[var(--text-tooltip,#f5f3ee)] shadow-md select-none data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in data-[state=delayed-open]:duration-150 data-[state=instant-open]:animate-in data-[state=instant-open]:fade-in data-[state=instant-open]:duration-150"
        >
          {label}
          <TooltipPrimitive.Arrow className="fill-[var(--bg-tooltip,rgba(31,30,27,0.95))]" width={10} height={5} />
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
};

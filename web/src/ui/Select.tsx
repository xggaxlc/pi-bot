import React from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from '../lib/utils';

export type SelectSize = 'md' | 'sm' | 'xs';

/**
 * 全站统一下拉框：收口 appearance-none、右内边距、聚焦环与自定义箭头位置，
 * 避免裸 `<select>` 使用贴边原生箭头或各处复制 ChevronDown 造成样式漂移。
 * 原生 select 保留可访问性与键盘交互，箭头仅作视觉装饰层。
 */
const BASE_SELECT_CLASS =
  'min-w-0 max-w-full appearance-none border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] outline-none cursor-pointer hover:border-[var(--border-strong)] focus:border-[var(--accent-brand)] focus:ring-2 focus:ring-[color-mix(in_srgb,var(--accent-brand)_18%,transparent)] transition-colors duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] disabled:opacity-60 disabled:cursor-not-allowed';

const SIZE_SELECT_CLASSES: Record<SelectSize, string> = {
  md: 'w-full h-9 pl-3 py-1.5 pr-8 rounded-[var(--radius-md)] text-[13px]',
  sm: 'w-full h-8 pl-2.5 py-1 pr-8 rounded-[var(--radius-md)] text-xs',
  xs: 'w-full pl-2 py-1 pr-8 rounded-[var(--radius-md)] text-[11px]',
};

const WRAPPER_CLASSES: Record<SelectSize, string> = {
  md: 'relative min-w-0',
  sm: 'relative min-w-0',
  xs: 'relative inline-block min-w-0 max-w-full',
};

export interface SelectProps extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'size'> {
  size?: SelectSize;
  /** 追加非尺寸类（`cn` 为 `clsx` 只拼接不做冲突合并；尺寸请用 `size`，宽度约束请用 `wrapperClassName`）。 */
  className?: string;
  /** 外层包裹盒宽度/布局约束（如 `w-full sm:w-52`、`flex-shrink-0 w-full sm:w-44`）。 */
  wrapperClassName?: string;
}

export const Select = React.forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { size = 'md', className, wrapperClassName, children, ...props },
  ref,
) {
  return (
    <div className={cn(WRAPPER_CLASSES[size], wrapperClassName)}>
      <select
        ref={ref}
        className={cn(BASE_SELECT_CLASS, SIZE_SELECT_CLASSES[size], className)}
        {...props}
      >
        {children}
      </select>
      <ChevronDown
        aria-hidden="true"
        className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
      />
    </div>
  );
});

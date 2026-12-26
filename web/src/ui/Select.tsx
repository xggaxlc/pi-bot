import React from 'react';
import { ChevronDown } from 'lucide-react';

/**
 * 设置页统一下拉框：与通用 / 运行限制等页签保持同一套高度、右内边距、
 * appearance-none、聚焦描边与箭头位置。原生 select 保留可访问性，箭头只做视觉层。
 */
const selectClass =
  'w-full h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[13px] text-[var(--text-primary)] outline-none cursor-pointer hover:border-[var(--border-strong)] focus:border-[var(--accent-brand)] focus:ring-2 focus:ring-[color-mix(in_srgb,var(--accent-brand)_18%,transparent)] transition-colors duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] disabled:opacity-60 disabled:cursor-not-allowed';

export interface SelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> {
  wrapperClassName?: string;
}

export const Select = React.forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { className, wrapperClassName, children, ...props },
  ref,
) {
  return (
    <div className={wrapperClassName ? `relative ${wrapperClassName}` : 'relative'}>
      <select ref={ref} className={className ? `${selectClass} ${className}` : selectClass} {...props}>
        {children}
      </select>
      <ChevronDown
        aria-hidden="true"
        className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
      />
    </div>
  );
});

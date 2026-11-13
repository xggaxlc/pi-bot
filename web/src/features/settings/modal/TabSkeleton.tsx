import React from 'react';

/** 懒加载设置页签的轻量内联骨架，切换页签时不覆盖弹窗头部和侧栏。 */
export const TabSkeleton: React.FC<{ label: string }> = ({ label }) => (
  <div className="py-6 flex flex-col gap-3" role="status" aria-live="polite">
    <div className="flex items-center gap-2 text-[var(--text-secondary)]">
      <span
        className="size-3.5 shrink-0 animate-spin rounded-full border-2 border-[var(--border-subtle)] border-t-[var(--accent-brand)]"
        aria-hidden="true"
      />
      <span className="text-[11.5px]">{label}</span>
    </div>
    <div className="h-2.5 w-2/3 animate-pulse rounded bg-[var(--bg-surface-2)]" aria-hidden="true" />
    <div className="h-2.5 w-1/2 animate-pulse rounded bg-[var(--bg-surface-2)]" aria-hidden="true" />
  </div>
);

import React from 'react';

/**
 * 懒加载弹窗的**占位骨架**（W-b）。
 *
 * `React.lazy` 把设置 / 记忆 / 工作详情这些重弹窗拆成独立 chunk 之后，第一次点开要先下载 chunk。没有
 * `Suspense` 的 fallback 时那段时间屏幕上什么都没有（“点了没反应”），所以这里给一个和弹窗同一形态的
 * 半透明遮罩 + 居中卡片：chunk 到了直接被真弹窗替换，位置和遮罩都一致，不会有二次跳变。
 *
 * 只读屏（`role="status"` + `aria-live`）也能知道在加载什么。
 */
export const ModalSkeleton: React.FC<{ label: string }> = ({ label }) => (
  <div
    className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs animate-in fade-in"
    role="status"
    aria-live="polite"
  >
    <div className="flex w-[min(22rem,90vw)] flex-col gap-3 rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-5 shadow-lg animate-dialog-in">
      <div className="flex items-center gap-2.5">
        <span
          className="size-4 shrink-0 animate-spin rounded-full border-2 border-[var(--border-strong)] border-t-[var(--text-secondary)]"
          aria-hidden="true"
        />
        <span className="text-sm font-medium text-[var(--text-primary)]">{label}</span>
      </div>
      <div className="h-2 w-3/4 animate-pulse rounded bg-[var(--bg-surface-2)]" aria-hidden="true" />
      <div className="h-2 w-1/2 animate-pulse rounded bg-[var(--bg-surface-2)]" aria-hidden="true" />
    </div>
  </div>
);

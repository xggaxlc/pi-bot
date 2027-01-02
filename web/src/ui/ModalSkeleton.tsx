import React from 'react';
import { cn } from '../lib/utils';

export type ModalSkeletonVariant = 'dialog' | 'sheet' | 'fullscreen';

export interface ModalSkeletonProps {
  label: string;
  variant?: ModalSkeletonVariant;
}

/**
 * 懒加载弹窗的**占位骨架**（W-b）。
 *
 * `React.lazy` 把设置 / 记忆 / 工作详情这些重弹窗拆成独立 chunk 之后，第一次点开要先下载 chunk。没有
 * `Suspense` 的 fallback 时那段时间屏幕上什么都没有（“点了没反应”），所以这里给一个和弹窗同一形态的
 * 半透明遮罩 + 卡片：chunk 到了直接被真弹窗替换，位置和遮罩都一致，不会有二次跳变。
 *
 * 只读屏（`role="status"` + `aria-live`）也能知道在加载什么。
 */
export const ModalSkeleton: React.FC<ModalSkeletonProps> = ({ label, variant = 'dialog' }) => {
  const isSheet = variant === 'sheet';
  const isFullscreen = variant === 'fullscreen';

  return (
    <div
      className={cn(
        'fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs animate-in fade-in',
        isSheet && 'max-sm:items-end',
      )}
      role="status"
      aria-live="polite"
    >
      <div
        className={cn(
          'flex w-[min(22rem,90vw)] flex-col gap-3 rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-5 shadow-lg',
          // 移动端骨架卡片不再单独滑入（保留遮罩淡入），避免 chunk 到达后真弹窗再滑一次形成接力重复。
          isSheet
            ? 'animate-dialog-in max-sm:w-full max-sm:rounded-b-none max-sm:rounded-t-[var(--radius-xl)] max-sm:border-b-0 max-sm:pt-2 max-sm:pb-[calc(1.25rem_+_env(safe-area-inset-bottom,0px))] max-sm:animate-none'
            : isFullscreen
              ? 'animate-dialog-in max-sm:w-full max-sm:h-[100dvh] max-sm:rounded-none max-sm:border-0 max-sm:animate-none'
              : 'animate-dialog-in',
        )}
      >
        {isSheet && (
          <div className="sm:hidden flex justify-center pb-1" aria-hidden="true">
            <span className="h-1 w-9 rounded-full bg-[var(--border-strong)]" />
          </div>
        )}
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
};

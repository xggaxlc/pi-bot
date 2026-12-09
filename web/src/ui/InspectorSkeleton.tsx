import React from 'react';
import { useI18n } from '../lib/i18n';

/**
 * 右侧工作台面板（`RightTaskPanel`）的轻量级懒加载骨架。
 *
 * 与 `ModalSkeleton` 同理：不引入 Radix / icon 库，保持首屏最小体积；几何尺寸与
 * `RightTaskPanel` 的 `<aside>` 一致，chunk 到达替换时不发生布局跳变。
 */
export const InspectorSkeleton: React.FC = () => {
  const { t } = useI18n();
  return (
  <>
    <div
      className="fixed inset-0 bg-black/45 backdrop-blur-[2px] z-30 md:hidden"
      aria-hidden="true"
    />
    <aside
      role="status"
      aria-live="polite"
      aria-label={t('ui.inspector.loadingAria')}
      className="fixed inset-y-0 right-0 z-40 w-[340px] max-w-[85vw] h-full h-[100dvh] flex flex-col bg-[var(--bg-sidebar,var(--bg-surface))] border-l border-[var(--border-subtle)] shadow-lg md:static md:w-[360px] md:max-w-none md:shadow-none md:z-20 md:flex-shrink-0 select-none"
    >
      <div className="min-h-12 md:h-12 flex items-center justify-between px-3.5 py-2 pt-[calc(0.5rem_+_env(safe-area-inset-top,0px))] md:py-0 md:pt-0 border-b border-[var(--border-subtle)] flex-shrink-0">
        <div className="flex items-center gap-2.5">
          <span
            className="size-4 shrink-0 animate-spin rounded-full border-2 border-[var(--border-strong)] border-t-[var(--text-secondary)]"
            aria-hidden="true"
          />
          <div>
            <div className="text-[13px] font-semibold text-[var(--text-primary)] leading-none">{t('ui.inspector.loadingTitle')}</div>
            <span className="text-[10px] text-[var(--text-muted)] mt-0.5 block">{t('ui.inspector.loadingSub')}</span>
          </div>
        </div>
      </div>

      <div className="flex-1 overflow-hidden p-3 space-y-3" aria-hidden="true">
        {[0, 1, 2].map((section) => (
          <div
            key={section}
            className="rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 space-y-2.5"
          >
            <div className="h-3 w-24 animate-pulse rounded bg-[var(--bg-surface-2)]" />
            <div className="h-2.5 w-full animate-pulse rounded bg-[var(--bg-surface-2)]" />
            <div className="h-2.5 w-2/3 animate-pulse rounded bg-[var(--bg-surface-2)]" />
          </div>
        ))}
      </div>
    </aside>
  </>
  );
};

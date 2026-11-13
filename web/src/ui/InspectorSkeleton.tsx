import React from 'react';

/**
 * 右侧工作台面板（`RightTaskPanel`）的轻量级懒加载骨架。
 *
 * 与 `ModalSkeleton` 同理：不引入 Radix / icon 库，保持首屏最小体积；几何尺寸与
 * `RightTaskPanel` 的 `<aside>` 一致，chunk 到达替换时不发生布局跳变。
 */
export const InspectorSkeleton: React.FC = () => (
  <>
    <div
      className="fixed inset-0 bg-black/40 backdrop-blur-xs z-40 md:hidden"
      aria-hidden="true"
    />
    <aside
      role="status"
      aria-live="polite"
      aria-label="正在加载工作台面板"
      className="fixed inset-y-0 right-0 z-50 w-[340px] max-w-[85vw] h-full h-[100dvh] flex flex-col bg-[#fcfcfd] border-l border-zinc-200/80 shadow-2xl md:static md:w-[360px] md:max-w-none md:shadow-none md:z-20 md:flex-shrink-0 select-none"
    >
      <div className="flex items-center justify-between px-4 py-3.5 pt-[calc(0.875rem_+_env(safe-area-inset-top,0px))] border-b border-zinc-200/70 bg-white flex-shrink-0">
        <div className="flex items-center gap-2">
          <span
            className="size-4 shrink-0 animate-spin rounded-full border-2 border-zinc-200 border-t-zinc-500"
            aria-hidden="true"
          />
          <div>
            <div className="text-[13px] font-semibold text-zinc-900 leading-none">正在加载工作台…</div>
            <span className="text-[10px] text-zinc-400 mt-0.5 block">后台任务 · 协作 · 定时 · 运行状态</span>
          </div>
        </div>
      </div>

      <div className="flex-1 overflow-hidden p-3 space-y-3" aria-hidden="true">
        {[0, 1, 2].map((section) => (
          <div
            key={section}
            className="rounded-xl border border-zinc-200/70 bg-white p-3 space-y-2.5"
          >
            <div className="h-3 w-24 animate-pulse rounded bg-zinc-200/80" />
            <div className="h-2.5 w-full animate-pulse rounded bg-zinc-100" />
            <div className="h-2.5 w-2/3 animate-pulse rounded bg-zinc-100" />
          </div>
        ))}
      </div>
    </aside>
  </>
);

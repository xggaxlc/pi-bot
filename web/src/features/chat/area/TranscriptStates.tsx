import React from 'react';
import { RefreshCw } from 'lucide-react';

/**
 * 加载态：一个 spinner + 骨架行。加载中 ≠ 空，所以这里绝不能落到「还没有消息」的空态。
 */
export const TranscriptLoadingState: React.FC = () => (
  <div
    className="h-full flex flex-col items-center justify-center text-center p-8 select-none"
    role="status"
    aria-live="polite"
    aria-busy="true"
  >
    <div className="flex items-center gap-2 text-xs text-zinc-500 font-medium">
      <span className="w-3.5 h-3.5 rounded-full border-2 border-zinc-300 border-t-zinc-600 animate-spin" />
      <span>正在加载聊天记录…</span>
    </div>
    <div className="w-full max-w-md mt-6 space-y-3" aria-hidden="true">
      {[
        { align: 'start', widths: ['70%', '45%'] },
        { align: 'end', widths: ['55%', '30%'] },
        { align: 'start', widths: ['65%', '40%'] },
      ].map((row, rowIndex) => (
        <div
          key={rowIndex}
          className={`flex flex-col gap-1.5 ${row.align === 'end' ? 'items-end' : 'items-start'}`}
        >
          {row.widths.map((width, index) => (
            <div
              key={index}
              className="h-3 rounded-full bg-zinc-200/70 animate-pulse"
              style={{ width }}
            />
          ))}
        </div>
      ))}
    </div>
  </div>
);

/**
 * 失败态：说清发生了什么 + 一个重试按钮。网络挂了不能静默当「没有消息」。
 */
export const TranscriptErrorState: React.FC<{ message: string; onRetry?: () => void }> = ({ message, onRetry }) => (
  <div className="h-full flex flex-col items-center justify-center text-center p-8 select-none" role="alert">
    <div className="w-10 h-10 rounded-full bg-rose-50 border border-rose-200/70 flex items-center justify-center mb-3">
      <RefreshCw className="w-4 h-4 text-rose-500" />
    </div>
    <h3 className="font-semibold text-zinc-800 text-sm mb-1">聊天记录没能加载出来</h3>
    <p className="text-xs text-zinc-500 max-w-xs leading-relaxed">{message}</p>
    {onRetry && (
      <button
        type="button"
        onClick={onRetry}
        aria-label="重新加载聊天记录"
        className="mt-4 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-white bg-zinc-900 hover:bg-zinc-800 active:scale-95 transition-all cursor-pointer"
      >
        <RefreshCw className="w-3.5 h-3.5" />
        <span>重试</span>
      </button>
    )}
  </div>
);

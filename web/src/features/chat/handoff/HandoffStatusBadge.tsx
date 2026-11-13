import React from 'react';
import { AlertCircle, CheckCircle2, Clock, StopCircle } from 'lucide-react';
import { TaskStatus } from '../../../types';

/** 状态徽标渲染组件 */
export const HandoffStatusBadge: React.FC<{ status: TaskStatus }> = ({ status }) => {
  switch (status) {
    case 'running':
      return (
        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-blue-50 text-blue-700 border border-blue-200/70 shadow-2xs">
          <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse" />
          <span>执行中</span>
        </span>
      );
    case 'queued':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-amber-50 text-amber-700 border border-amber-200/70 shadow-2xs">
          <Clock className="w-3 h-3 text-amber-500" />
          <span>排队中</span>
        </span>
      );
    case 'completed':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/70 shadow-2xs">
          <CheckCircle2 className="w-3 h-3 text-emerald-600" />
          <span>已完成</span>
        </span>
      );
    case 'cancelled':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-zinc-100 text-zinc-600 border border-zinc-200/80 shadow-2xs">
          <StopCircle className="w-3 h-3 text-zinc-400" />
          <span>已中止</span>
        </span>
      );
    case 'failed':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-rose-50 text-rose-700 border border-rose-200/70 shadow-2xs">
          <AlertCircle className="w-3 h-3 text-rose-600" />
          <span>执行失败</span>
        </span>
      );
    case 'timeout':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-amber-50 text-amber-700 border border-amber-200/70 shadow-2xs">
          <Clock className="w-3 h-3 text-amber-600" />
          <span>执行超时</span>
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-zinc-100 text-zinc-600">
          {status}
        </span>
      );
  }
};

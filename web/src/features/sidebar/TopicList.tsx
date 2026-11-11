import React, { useState } from 'react';
import { AlertCircle, ChevronDown, History, RefreshCw } from 'lucide-react';
import type { Topic } from '../../types';

export interface TopicsPanelData {
  topics: Topic[];
  /** 服务端扫到上限就停了：更早的话题根本没返回。 */
  truncated: boolean;
  loading: boolean;
  error: string;
  onReload: () => void;
  onOpenTopic: (topic: Topic) => void;
}

interface TopicListProps extends TopicsPanelData {
  /** 折叠状态由内部持有：面板和侧边栏都不需要关心。 */
  defaultOpen?: boolean;
}

/** 先渲染 20 条，剩下的点「显示更多」；话题数一般远小于这个量级。 */
const INITIAL_ROWS = 20;

/** `MM-DD HH:mm`；`startedAt` 为 null（老数据没时间戳）时不显示，别编 1970。 */
const stampOf = (ts: number | null): string | null => {
  if (!ts || ts <= 0) return null;
  const date = new Date(ts);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/**
 * 「历史话题」列表。与位置无关的展示组件：数据只有一个来源（App 拉一次），
 * 主窗口不再画 reset 分隔线（M5-3a），话题分段只能从这里进。只读，点非当前话题打开只读查看器。
 */
export const TopicList: React.FC<TopicListProps> = ({
  topics,
  truncated,
  loading,
  error,
  onReload,
  onOpenTopic,
  defaultOpen = false,
}) => {
  const [open, setOpen] = useState(defaultOpen);
  const [rowLimit, setRowLimit] = useState(INITIAL_ROWS);
  const shown = topics.slice(0, rowLimit);

  return (
    <div className="min-w-0 overflow-hidden rounded-xl border border-zinc-200/70 bg-white">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-1.5 px-2.5 py-2 text-[11px] text-zinc-500 transition-colors hover:bg-zinc-50"
      >
        <History className="h-3 w-3 flex-shrink-0 text-zinc-400" />
        <span className="min-w-0 flex-1 truncate text-left font-medium">历史话题</span>
        <span className="flex-shrink-0 rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10px] tabular-nums text-zinc-600">
          {topics.length}
        </span>
        <ChevronDown
          className={`h-3 w-3 flex-shrink-0 text-zinc-400 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div className="space-y-0.5 border-t border-zinc-100 px-1 py-1">
          {loading && topics.length === 0 ? (
            <div className="space-y-1 px-1 py-1">
              {[0, 1, 2].map((row) => (
                <div key={row} className="h-8 animate-pulse rounded-lg bg-zinc-100" />
              ))}
            </div>
          ) : error ? (
            <div className="flex min-w-0 flex-col items-start gap-1 px-1.5 py-1.5 text-[10.5px] text-red-600">
              <span className="inline-flex min-w-0 items-center gap-1">
                <AlertCircle className="h-3 w-3 flex-shrink-0" />
                话题列表加载失败
              </span>
              <button
                type="button"
                onClick={onReload}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2 py-0.5 text-[10.5px] text-zinc-700 hover:bg-zinc-100"
              >
                <RefreshCw className="h-2.5 w-2.5" />
                重试
              </button>
            </div>
          ) : shown.length === 0 ? (
            <p className="px-1.5 py-2 text-center text-[10.5px] text-zinc-400">还没有历史话题</p>
          ) : (
            <>
              {shown.map((topic) => {
                const stamp = stampOf(topic.startedAt);
                return (
                  <button
                    key={topic.id}
                    type="button"
                    disabled={topic.isCurrent}
                    onClick={() => {
                      if (!topic.isCurrent) onOpenTopic(topic);
                    }}
                    title={topic.preview || `话题 ${topic.index}`}
                    className={`flex w-full min-w-0 flex-col gap-0.5 rounded-lg px-1.5 py-1 text-left text-[11px] transition-colors ${
                      topic.isCurrent
                        ? 'cursor-default bg-emerald-50/60 text-zinc-500'
                        : 'cursor-pointer text-zinc-600 hover:bg-zinc-50'
                    }`}
                  >
                    <span className="flex w-full min-w-0 items-center gap-1">
                      <span className="flex-shrink-0 font-mono text-[10px] tabular-nums text-zinc-400">
                        #{topic.index}
                      </span>
                      {topic.isCurrent && (
                        <span className="flex-shrink-0 rounded-full bg-emerald-100 px-1 py-px text-[9px] font-medium text-emerald-700">
                          当前
                        </span>
                      )}
                      {stamp && (
                        <span className="flex-shrink-0 text-[9.5px] tabular-nums text-zinc-400">{stamp}</span>
                      )}
                      <span className="ml-auto flex-shrink-0 text-[9.5px] tabular-nums text-zinc-400">
                        {topic.entryCount} 条
                      </span>
                    </span>
                    <span className="w-full min-w-0 truncate text-[10.5px] text-zinc-500">
                      {topic.preview || '（无预览）'}
                    </span>
                  </button>
                );
              })}

              {topics.length > rowLimit && (
                <button
                  type="button"
                  onClick={() => setRowLimit(topics.length)}
                  className="w-full rounded-lg px-1.5 py-1 text-left text-[10.5px] text-zinc-500 hover:bg-zinc-50"
                >
                  显示更多（还有 {topics.length - rowLimit} 条）
                </button>
              )}

              {truncated && <p className="px-1.5 py-1 text-[10px] text-zinc-400">更早的话题未列出</p>}
            </>
          )}
        </div>
      )}
    </div>
  );
};

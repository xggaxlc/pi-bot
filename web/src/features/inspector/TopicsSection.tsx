import React from 'react';
import { AlertCircle, History, RefreshCw } from 'lucide-react';
import type { Topic } from '../../types';
import type { TopicsPanelData } from '../../components/TopicList';
import { InspectorSection } from './InspectorSection';

interface TopicsSectionProps {
  topicsPanel?: TopicsPanelData;
  onOpenTopic: (topic: Topic) => void;
}

const stampOf = (ts: number | null): string | null => {
  if (!ts || ts <= 0) return null;
  const date = new Date(ts);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

export const TopicsSection: React.FC<TopicsSectionProps> = ({
  topicsPanel,
  onOpenTopic,
}) => {
  if (!topicsPanel) return null;

  const { topics, loading, error, onReload } = topicsPanel;

  return (
    <InspectorSection
      id="topics"
      icon={History}
      title="历史话题"
      subtitle="按 /reset 分段归档"
      badge={
        <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-zinc-100 text-zinc-600 font-mono whitespace-nowrap shrink-0">
          {topics.length}
        </span>
      }
      defaultOpen={false}
    >
      <div className="space-y-1">
        {loading && topics.length === 0 ? (
          <div className="space-y-1 py-1">
            {[0, 1, 2].map((row) => (
              <div key={row} className="h-9 animate-pulse rounded-lg bg-zinc-100" />
            ))}
          </div>
        ) : error ? (
          <div className="flex flex-col items-start gap-1.5 py-2 text-[11px] text-red-600">
            <span className="inline-flex items-center gap-1 font-medium">
              <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
              话题列表加载失败
            </span>
            <button
              type="button"
              onClick={onReload}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 text-zinc-700 hover:bg-zinc-100 transition-colors cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              重试
            </button>
          </div>
        ) : topics.length === 0 ? (
          <p className="py-3 text-center text-xs text-zinc-400">还没有历史话题分段</p>
        ) : (
          <div className="space-y-1 max-h-64 overflow-y-auto pr-0.5">
            {topics.map((topic) => {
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
                  className={`flex w-full min-w-0 flex-col gap-0.5 rounded-xl p-2 text-left text-xs transition-all ${
                    topic.isCurrent
                      ? 'cursor-default bg-emerald-50/70 border border-emerald-200/50 text-zinc-600'
                      : 'cursor-pointer border border-transparent hover:border-zinc-200 hover:bg-zinc-50 text-zinc-700'
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-1">
                    <span className="flex items-center gap-1.5">
                      <span className="font-mono text-[10px] font-semibold text-zinc-400">
                        #{topic.index}
                      </span>
                      {topic.isCurrent && (
                        <span className="rounded-full bg-emerald-100 px-1.5 py-0.2 text-[9.5px] font-medium text-emerald-800 whitespace-nowrap shrink-0">
                          当前话题
                        </span>
                      )}
                    </span>
                    <span className="text-[10px] text-zinc-400">
                      {topic.entryCount} 条{stamp ? ` · ${stamp}` : ''}
                    </span>
                  </div>

                  <p className="mt-0.5 text-[11px] text-zinc-500 line-clamp-1 leading-snug">
                    {topic.preview || '（无预览内容）'}
                  </p>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </InspectorSection>
  );
};

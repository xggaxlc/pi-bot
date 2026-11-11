import React, { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { BookOpen, Brain, ChevronRight, FolderGit2, Sparkles } from 'lucide-react';
import type { BotConfig, SkillCatalog } from '../../types';
import { api } from '../../lib/api';
import { cn } from '../../lib/utils';
import { ModalSkeleton } from '../../ui/ModalSkeleton';
import { InspectorSection } from './InspectorSection';

// 拆包（W-b）：记忆弹窗 1034 行，是 `web/src` 里最大的文件，只在用户点开时才下载。
const MemoryManagerModal = lazy(() =>
  import('../../components/MemoryManagerModal').then((m) => ({ default: m.MemoryManagerModal })),
);

interface CapabilitiesSectionProps {
  activeBot?: BotConfig | null;
  conversationId?: string | null;
}

interface MemoryData {
  used: number;
  limit: number;
  entriesCount: number;
  topicsCount: number;
}

export const CapabilitiesSection: React.FC<CapabilitiesSectionProps> = ({
  activeBot,
  conversationId,
}) => {
  const [skills, setSkills] = useState<SkillCatalog | null>(null);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [memory, setMemory] = useState<MemoryData | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryModalOpen, setMemoryModalOpen] = useState(false);

  // 1. 获取技能列表
  useEffect(() => {
    if (!activeBot?.id) {
      setSkills(null);
      return;
    }

    let unmounted = false;
    setSkillsLoading(true);

    api<SkillCatalog>(`/api/skills/${encodeURIComponent(activeBot.id)}`)
      .then((data) => {
        if (!unmounted) setSkills(data);
      })
      .catch(() => {
        if (!unmounted) setSkills(null);
      })
      .finally(() => {
        if (!unmounted) setSkillsLoading(false);
      });

    return () => {
      unmounted = true;
    };
  }, [activeBot?.id]);

  // 2. 获取记忆用量
  const reloadMemory = useCallback(() => {
    if (!conversationId) {
      setMemory(null);
      return () => {};
    }

    let unmounted = false;
    setMemoryLoading(true);

    api<{ used?: number; limit?: number; entries?: string[]; topics?: string[] }>(
      `/api/memory/bot?conversationId=${encodeURIComponent(conversationId)}`,
    )
      .then((data) => {
        if (!unmounted && typeof data.used === 'number' && typeof data.limit === 'number') {
          setMemory({
            used: data.used,
            limit: data.limit,
            entriesCount: Array.isArray(data.entries) ? data.entries.length : 0,
            topicsCount: Array.isArray(data.topics) ? data.topics.length : 0,
          });
        }
      })
      .catch(() => {
        if (!unmounted) setMemory(null);
      })
      .finally(() => {
        if (!unmounted) setMemoryLoading(false);
      });

    return () => {
      unmounted = true;
    };
  }, [conversationId]);

  useEffect(() => reloadMemory(), [reloadMemory, activeBot?.id]);

  if (!activeBot) return null;

  const memUsed = memory?.used ?? 0;
  const memLimit = memory?.limit ?? 4500;
  const memPercent = Math.min(100, Math.round((memUsed / Math.max(1, memLimit)) * 100));
  const entriesCount = memory?.entriesCount ?? 0;
  const topicsCount = memory?.topicsCount ?? 0;

  const privateCount = skills?.counts.private ?? 0;
  const sharedCount = skills?.counts.shared ?? 0;
  const totalSkills = privateCount + sharedCount;

  return (
    <>
      <InspectorSection
        id="capabilities"
        icon={Brain}
        title="记忆与能力"
        subtitle="长期记忆 · 技能工具"
        badge={
          <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-zinc-100 text-zinc-600 tabular-nums whitespace-nowrap shrink-0">
            {totalSkills} 技能
          </span>
        }
        defaultOpen={false}
      >
        <div className="space-y-3.5">
          {/* 1. 当前 Bot 记忆用量（点击打开记忆管理弹窗） */}
          <button
            type="button"
            disabled={!conversationId}
            onClick={() => setMemoryModalOpen(true)}
            className={cn(
              'w-full text-left rounded-xl p-2 -mx-2 space-y-1.5 transition-colors group',
              conversationId ? 'hover:bg-zinc-50 cursor-pointer' : 'opacity-60 cursor-default',
            )}
          >
            <div className="flex items-center justify-between text-[11px]">
              <span className="flex items-center gap-1 text-zinc-600 font-medium">
                <BookOpen className="size-3 text-zinc-400" />
                <span>Bot 长期记忆 (L1)</span>
              </span>
              <span className="inline-flex items-center gap-1 font-mono text-zinc-700 text-[10.5px] tabular-nums">
                {memoryLoading && !memory ? (
                  <span className="text-zinc-400">读取中…</span>
                ) : (
                  <>
                    <span className="font-semibold text-zinc-900">{memUsed}</span>
                    <span className="text-zinc-400 mx-0.5">/</span>
                    <span>{memLimit} 字符</span>
                    <span className="text-zinc-400 ml-0.5">({memPercent}%)</span>
                    {conversationId && (
                      <ChevronRight className="size-3 text-zinc-400 group-hover:text-zinc-700 transition-colors" />
                    )}
                  </>
                )}
              </span>
            </div>

            <div className="h-1.5 w-full bg-zinc-100 rounded-full overflow-hidden">
              <div
                className={cn('h-full rounded-full', memPercent >= 80 ? 'bg-amber-500' : 'bg-emerald-500')}
                style={{ width: `${Math.max(memPercent, memUsed > 0 ? 2 : 0)}%` }}
              />
            </div>

            <div className="flex items-center justify-between text-[10px] text-zinc-400 tabular-nums">
              <span>
                {entriesCount > 0 ? `已记录 ${entriesCount} 条事实条目` : '暂无事实条目 · 点击添加'}
              </span>
              <span>
                {topicsCount > 0 ? `L3 主题 ${topicsCount} 篇 · 点击管理` : '点击查看 / 整理'}
              </span>
            </div>
          </button>

          {/* 2. 技能库概览 */}
          <div className="space-y-2 pt-2 border-t border-zinc-100">
            <div className="flex items-center justify-between text-[11px]">
              <span className="flex items-center gap-1 text-zinc-600 font-medium">
                <Sparkles className="size-3 text-zinc-400" />
                <span>已加载技能 (Skills)</span>
              </span>
              <div className="flex items-center gap-1.5 text-[10.5px] font-mono tabular-nums">
                <span className="text-indigo-600 bg-indigo-50 px-1.5 py-0.5 rounded font-medium">
                  私有 {privateCount}
                </span>
                <span className="text-zinc-500 bg-zinc-100 px-1.5 py-0.5 rounded">
                  共享 {sharedCount}
                </span>
              </div>
            </div>

            {skillsLoading && !skills ? (
              <div className="h-8 animate-pulse rounded-lg bg-zinc-100" />
            ) : totalSkills === 0 ? (
              <p className="text-[10.5px] text-zinc-400 py-1 text-pretty">
                当前暂未挂载自定义技能目录。
              </p>
            ) : (
              <div className="flex flex-wrap gap-1 max-h-32 overflow-y-auto pt-0.5 pr-0.5">
                {skills?.private.map((s) => (
                  <span
                    key={`p-${s.name}`}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-indigo-50/70 border border-indigo-200/50 text-[10.5px] font-medium text-indigo-800"
                    title={`${s.name} (私有技能)`}
                  >
                    <FolderGit2 className="size-2.5 text-indigo-500" />
                    <span>{s.name}</span>
                  </span>
                ))}
                {skills?.shared.slice(0, 8).map((s) => (
                  <span
                    key={`s-${s.name}`}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-zinc-100 border border-zinc-200/60 text-[10.5px] text-zinc-600"
                    title={`${s.name} (共享技能)`}
                  >
                    {s.name}
                  </span>
                ))}
                {(skills?.shared.length ?? 0) > 8 && (
                  <span className="text-[10px] text-zinc-400 px-1 self-center tabular-nums">
                    +{skills!.shared.length - 8} 更多
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      </InspectorSection>

      {memoryModalOpen ? (
        <Suspense fallback={<ModalSkeleton label="正在加载记忆…" />}>
          <MemoryManagerModal
            open={memoryModalOpen}
            onOpenChange={setMemoryModalOpen}
            activeBot={activeBot}
            conversationId={conversationId ?? null}
            onChanged={() => {
              reloadMemory();
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
};

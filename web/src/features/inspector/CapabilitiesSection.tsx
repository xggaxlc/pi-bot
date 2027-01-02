import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, BookOpen, Brain, ChevronRight, FolderGit2, Sparkles } from 'lucide-react';
import type { BotConfig, SkillCatalog, SkillEntry } from '../../types';
import { api } from '../../lib/api';
import { cn } from '../../lib/utils';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { DIALOG_HOST_EXIT_MS, usePresence, usePresenceValue } from '../../lib/usePresence';
import { ModalSkeleton } from '../../ui/ModalSkeleton';
import { SKILL_INDEX_NAME_ONLY_ABOVE } from '../settings/SkillRow';
import type { SkillsFilter } from '../dialogs/BotSkillsModal';
import { memoryRevFor } from '../../store/reducers';
import { useSlice } from '../../store/useStore';
import { InspectorSection } from './InspectorSection';
import { useI18n } from '../../lib/i18n';

// 拆包（W-b）：记忆弹窗 1034 行，是 `web/src` 里最大的文件，只在用户点开时才下载。
const MemoryManagerModal = lazy(() =>
  import('../dialogs/MemoryManagerModal').then((m) => ({ default: m.MemoryManagerModal })),
);
const BotSkillsModal = lazy(() =>
  import('../dialogs/BotSkillsModal').then((m) => ({ default: m.BotSkillsModal })),
);

/**
 * 记忆写入事件 → 重取的合并窗口。整理记忆（`memory.distill`）一次会连续写好几次（写主题文件、删旧条目、
 * 加摘要），一条事件一个请求就是拿一串注定过期的中间态；200ms 足够把一波合并成一次。
 */
export const MEMORY_REFRESH_DEBOUNCE_MS = 200;

interface CapabilitiesSectionProps {
  activeBot?: BotConfig | null;
  conversationId?: string | null;
  defaultOpen?: boolean;
  initialMemory?: MemoryData | null;
}

export interface MemoryData {
  used: number;
  limit: number;
  entriesCount: number;
  topicsCount: number;
}

export const CapabilitiesSection: React.FC<CapabilitiesSectionProps> = ({
  activeBot,
  conversationId,
  defaultOpen = false,
  initialMemory = null,
}) => {
  const { t } = useI18n();
  const [skills, setSkills] = useState<SkillCatalog | null>(null);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [memory, setMemory] = useState<MemoryData | null>(initialMemory);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryModalOpen, setMemoryModalOpen] = useState(false);
  const memoryModalPresence = usePresence(memoryModalOpen, DIALOG_HOST_EXIT_MS);
  const [skillsModalState, setSkillsModalState] = useState<{
    open: boolean;
    filter: SkillsFilter;
    selectedSkill: { source: SkillEntry['source']; name: string } | null;
  }>({ open: false, filter: 'all', selectedSkill: null });
  const skillsModalPresence = usePresenceValue(
    skillsModalState.open ? skillsModalState : null,
    DIALOG_HOST_EXIT_MS,
  );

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

  // 记忆被写入（模型用 `memory` 工具 / 整理记忆 / 弹窗保存 / 撤销）时，`session.memoryRev` 里的标量自增
  const memoryRev = useSlice((state) => memoryRevFor(state.session.memoryRev, activeBot?.id));
  // SSE 重连次数（`useAppEvents` 在每次 `connected` 之后 `bumpSseReconnectSeq()`）。
  // 断线期间写下的记忆**根本没有帧可收**，`memoryRev` 一直是旧值；只有重连时重取一次才补得回来（issue #646）。
  const sseReconnectSeq = useSlice((state) => state.session.sseReconnectSeq);
  const identity = `${activeBot?.id ?? ''}|${conversationId ?? ''}`;
  const lastIdentityRef = useRef(identity);
  const handledRevRef = useRef(memoryRev);
  // 记住已处理到哪一次重连：挂载时的值是 0，所以首次连接（不是重连）不会多取一次。
  const handledReconnectRef = useRef(sseReconnectSeq);

  useEffect(() => {
    const switched = lastIdentityRef.current !== identity;
    const memoryMoved = handledRevRef.current !== memoryRev;
    const reconnected = handledReconnectRef.current !== sseReconnectSeq;
    lastIdentityRef.current = identity;
    handledRevRef.current = memoryRev;
    handledReconnectRef.current = sseReconnectSeq;

    // 立刻取一次：挂载 / 换 Bot / 换会话 / **重连**。
    //
    // 重连为什么必须立刻（不防抖）：断线期间写下的记忆我们**根本没收到帧**，`memoryRev` 一直是旧值，
    // 没有人会再来通知一次；只有重连时重取才能把那笔漏账补上（#646）。防抖 200ms 只会让用户多盯着旧数字看。
    // 反过来，挂载时 `reconnected` 一定是 false（ref 初始化为当时的序号），所以首次连接不会被当成重连、
    // 不会因为这条逻辑多取一次。`!memoryMoved` 是原来的「本 effect 只是因为重跑才进来」那一支。
    if (switched || reconnected || !memoryMoved) return reloadMemory();

    // 事件驱动：合并同一波写入，卸载时定时器与在途请求一起撤掉（面板关着就不会请求）
    let cleanup: (() => void) | undefined;
    const timer = setTimeout(() => {
      cleanup = reloadMemory();
    }, MEMORY_REFRESH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      cleanup?.();
    };
  }, [identity, memoryRev, sseReconnectSeq, reloadMemory]);

  if (!activeBot) return null;

  const memUsed = memory?.used ?? 0;
  const memLimit = memory?.limit ?? 4500;
  const memPercent = Math.min(100, Math.round((memUsed / Math.max(1, memLimit)) * 100));
  const entriesCount = memory?.entriesCount ?? 0;
  const topicsCount = memory?.topicsCount ?? 0;

  const privateCount = skills?.counts.private ?? 0;
  const sharedCount = skills?.counts.shared ?? 0;
  const totalSkills = privateCount + sharedCount;

  const collapsedSummaryText = t('ws.cap.collapsed', { pct: memPercent, used: memUsed, limit: memLimit, entries: entriesCount });

  const openSkillsModal = (
    filter: SkillsFilter = 'all',
    selectedSkill: { source: SkillEntry['source']; name: string } | null = null,
  ) => {
    setSkillsModalState({ open: true, filter, selectedSkill });
  };

  return (
    <>
      <InspectorSection
        id="capabilities"
        icon={Brain}
        title={t('ws.cap.title')}
        subtitle={t('ws.cap.subtitle')}
        collapsedSummary={
          <span className="font-mono text-[10px] text-[var(--text-secondary)]">
            {collapsedSummaryText}
          </span>
        }
        collapsedBarPercent={memPercent}
        collapsedBarColor={memPercent >= 80 ? 'bg-amber-500' : 'bg-[var(--accent-brand)]'}
        badge={
          <span
            className={cn(
              'text-[11px] font-mono tabular-nums whitespace-nowrap shrink-0',
              memPercent >= 80
                ? 'font-medium text-amber-700 dark:text-amber-300'
                : 'text-[var(--text-muted)]',
            )}
          >
            {t('ws.cap.badge', { pct: memPercent, count: totalSkills })}
          </span>
        }
        defaultOpen={defaultOpen}
      >
        <div className="space-y-3.5">
          {/* 1. 当前 Bot 记忆用量（点击打开记忆管理弹窗） */}
          <button
            type="button"
            disabled={!conversationId}
            onClick={() => setMemoryModalOpen(true)}
            className={cn(
              'w-full text-left rounded-[var(--radius-sm)] px-1.5 py-1.5 -mx-1.5 space-y-1.5 transition-colors group',
              conversationId ? 'hover:bg-[var(--bg-hover)] cursor-pointer' : 'opacity-60 cursor-default',
            )}
          >
            <div className="flex items-center justify-between text-[11px]">
              <span className="flex items-center gap-1 text-[var(--text-secondary)] font-medium">
                <BookOpen className="size-3 text-[var(--text-muted)]" />
                <span>{t('ws.cap.coreMemory')}</span>
              </span>
              <span className="inline-flex items-center gap-1 font-mono text-[var(--text-secondary)] text-[10.5px] tabular-nums">
                {memoryLoading && !memory ? (
                  <span className="text-[var(--text-muted)]">{t('ws.cap.reading')}</span>
                ) : (
                  <>
                    <span className="font-semibold text-[var(--text-primary)]">{memUsed}</span>
                    <span className="text-[var(--text-muted)] mx-0.5">/</span>
                    <span>{t('ws.cap.charsUnit', { limit: memLimit })}</span>
                    <span className="text-[var(--text-muted)] ml-0.5">({memPercent}%)</span>
                    {conversationId && (
                      <ChevronRight className="size-3 text-[var(--text-muted)] group-hover:text-[var(--text-primary)] transition-colors" />
                    )}
                  </>
                )}
              </span>
            </div>

            <div className="h-1.5 w-full bg-[var(--bg-surface-2)] rounded-full overflow-hidden">
              <div
                className={cn('h-full rounded-full', memPercent >= 80 ? 'bg-amber-500' : 'bg-[var(--accent-brand)]')}
                style={{ width: `${Math.max(memPercent, memUsed > 0 ? 2 : 0)}%` }}
              />
            </div>

            <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)] tabular-nums">
              <span>
                {entriesCount > 0 ? t('ws.cap.entriesCount', { count: entriesCount }) : t('ws.cap.noEntries')}
              </span>
              <span>
                {topicsCount > 0 ? t('ws.cap.topicsCount', { count: topicsCount }) : t('ws.cap.manageTopics')}
              </span>
            </div>
          </button>

          {/* 2. 技能库概览（可点击查看全部技能与详情） */}
          <div className="space-y-2 pt-2 border-t border-[var(--border-subtle)]">
            <button
              type="button"
              onClick={() => openSkillsModal('all')}
              aria-label={t('ws.cap.viewSkillsAria')}
              className="w-full text-left flex items-center justify-between gap-2 rounded-[var(--radius-sm)] px-1.5 py-1.5 -mx-1.5 text-[11px] hover:bg-[var(--bg-hover)] transition-colors group cursor-pointer"
            >
              <span className="flex items-center gap-1 text-[var(--text-secondary)] font-medium">
                <Sparkles className="size-3 text-[var(--text-muted)]" />
                <span>{t('ws.cap.availableSkills')}</span>
              </span>
              <span className="flex items-center gap-1.5 text-[10.5px] font-mono tabular-nums">
                <span className="text-[var(--text-primary)] bg-[var(--accent-brand-soft)] border border-[color-mix(in_srgb,var(--accent-brand)_28%,transparent)] px-1.5 py-0.5 rounded font-medium">
                  {t('ws.cap.private')} {privateCount}
                </span>
                <span className="text-[var(--text-secondary)] bg-[var(--bg-surface-2)] px-1.5 py-0.5 rounded">
                  {t('ws.cap.shared')} {sharedCount}
                </span>
                <ChevronRight className="size-3 text-[var(--text-muted)] group-hover:text-[var(--text-primary)] transition-colors" />
              </span>
            </button>

            {skills && skills.counts.indexVisible > SKILL_INDEX_NAME_ONLY_ABOVE && (
              <div
                role="status"
                className="flex items-start gap-1.5 rounded-[var(--radius-md)] border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[10.5px] leading-snug text-amber-800 dark:text-amber-200"
              >
                <AlertTriangle className="size-3.5 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
                <span>
                  {t('ws.cap.overLimitWarning', { total: skills.counts.indexVisible, limit: SKILL_INDEX_NAME_ONLY_ABOVE })}
                </span>
              </div>
            )}

            {skillsLoading && !skills ? (
              <div className="h-8 animate-pulse rounded-[var(--radius-md)] bg-[var(--bg-surface-2)]" />
            ) : totalSkills === 0 ? (
              <button
                type="button"
                onClick={() => openSkillsModal('all')}
                className="w-full text-left text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] py-1 text-pretty cursor-pointer transition-colors"
              >
                {t('ws.cap.noCustomDir')}
              </button>
            ) : (
              <div className="flex flex-wrap gap-1 max-h-32 overflow-y-auto pt-0.5 pr-0.5">
                {skills?.private.map((s) => (
                  <button
                    key={`p-${s.name}`}
                    type="button"
                    onClick={() => openSkillsModal('all', { source: s.source, name: s.name })}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand-soft)] border border-[color-mix(in_srgb,var(--accent-brand)_30%,transparent)] text-[10.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-brand)] transition-colors cursor-pointer"
                    title={t('ws.cap.privateSkillTitle', { name: s.name })}
                  >
                    <FolderGit2 className="size-2.5 text-[var(--accent-brand)]" />
                    <span>{s.name}</span>
                  </button>
                ))}
                {skills?.shared.slice(0, 8).map((s) => (
                  <button
                    key={`s-${s.source}-${s.name}`}
                    type="button"
                    onClick={() => openSkillsModal('all', { source: s.source, name: s.name })}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-sm)] bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)] transition-colors cursor-pointer"
                    title={t('ws.cap.otherSkillTitle', { name: s.name, kind: s.source === 'builtin' ? t('ws.cap.builtinSkill') : t('ws.cap.sharedSkill') })}
                  >
                    {s.name}
                  </button>
                ))}
                {(skills?.shared.length ?? 0) > 8 && (
                  <button
                    type="button"
                    onClick={() => openSkillsModal('shared')}
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[10.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)] transition-colors tabular-nums cursor-pointer"
                  >
                    <span>{t('ws.cap.moreSkills', { count: skills!.shared.length - 8 })}</span>
                    <ChevronRight className="size-2.5" />
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </InspectorSection>

      {memoryModalPresence.present ? (
        <ErrorBoundary title="dialogs.eb.memoryModal">
          <Suspense fallback={<ModalSkeleton label={t('ws.cap.loadingMemory')} variant="sheet" />}>
            <MemoryManagerModal
              open={memoryModalPresence.visible}
              onOpenChange={setMemoryModalOpen}
              activeBot={activeBot}
              conversationId={conversationId ?? null}
              onChanged={() => {
                // 弹窗自己写完一条：立刻取，不等事件合并窗口（事件也会到，但那是同一次写入）
                reloadMemory();
              }}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}

      {skillsModalPresence.present && skillsModalPresence.value ? (
        <ErrorBoundary title="dialogs.eb.skillsModal">
          <Suspense fallback={<ModalSkeleton label={t('ws.cap.loadingSkills')} variant="sheet" />}>
            <BotSkillsModal
              open={skillsModalPresence.visible}
              onOpenChange={(open) =>
                setSkillsModalState((prev) => ({ ...prev, open }))
              }
              activeBot={activeBot}
              initialCatalog={skills}
              initialFilter={skillsModalPresence.value.filter}
              initialSelectedSkill={skillsModalPresence.value.selectedSkill}
              onCatalogLoaded={(next) => setSkills(next)}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}
    </>
  );
};

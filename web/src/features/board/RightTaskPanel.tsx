import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, CalendarClock, Cpu, PanelRightClose, Sparkles } from 'lucide-react';
import type { BoardTask, BotConfig, LiveStateView, ModelInfo, ScheduledTask } from '../../types';
import { Hint } from '../../components/Tooltip';
import { SegmentedControl, type SegmentedOption } from '../../ui/SegmentedControl';
import type { TopicsPanelData } from '../sidebar/TopicList';
import { RuntimeSection } from '../inspector/RuntimeSection';
import { ScheduledTasksSection } from '../inspector/ScheduledTasksSection';
import { SubagentsSection } from '../inspector/SubagentsSection';
import { CollaborationsSection } from '../inspector/CollaborationsSection';
import { TopicsSection } from '../inspector/TopicsSection';
import { CapabilitiesSection } from '../inspector/CapabilitiesSection';

export type InspectorTab = 'activity' | 'schedules' | 'runtime';

const INSPECTOR_WIDTH_KEY = 'pi-right-inspector-width';
const DEFAULT_INSPECTOR_WIDTH = 360;
const MIN_INSPECTOR_WIDTH = 320;
const MAX_INSPECTOR_WIDTH = 520;

function clampInspectorWidth(w: number): number {
  return Math.min(MAX_INSPECTOR_WIDTH, Math.max(MIN_INSPECTOR_WIDTH, Math.round(w)));
}

function readStoredInspectorWidth(): number {
  if (typeof window === 'undefined') return DEFAULT_INSPECTOR_WIDTH;
  try {
    const raw = window.localStorage.getItem(INSPECTOR_WIDTH_KEY);
    if (!raw) return DEFAULT_INSPECTOR_WIDTH;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_INSPECTOR_WIDTH;
    return clampInspectorWidth(parsed);
  } catch {
    return DEFAULT_INSPECTOR_WIDTH;
  }
}

export interface RightTaskPanelProps {
  open: boolean;
  onClose: () => void;
  tasks: BoardTask[];
  schedules?: ScheduledTask[];
  allBots: BotConfig[];
  activeBot: BotConfig | null;
  onSelectTask: (task: BoardTask) => void;
  onCreateSchedule?: () => void;
  onEditSchedule?: (schedule: ScheduledTask) => void;
  onOpenScheduleRuns?: (schedule: ScheduledTask) => void;
  onToggleScheduleEnabled?: (schedule: ScheduledTask, enabled: boolean) => Promise<void>;
  onRunScheduleNow?: (scheduleId: string) => Promise<void>;
  onCancelScheduleRun?: (scheduleId: string) => Promise<void>;
  onDeleteSchedule?: (scheduleId: string) => Promise<void>;
  /** 「历史话题」区块的数据与回调（App 拉一次，查看器共用同一份对象）。 */
  topicsPanel?: TopicsPanelData;
  /** 底座运行数据（上下文 token、轮次、思考深度、压缩状态等）。 */
  liveState?: LiveStateView | null;
  /** 可用模型目录，用于显示当前模型名称与提供商。 */
  availableModels?: ModelInfo[];
  /** 当前激活会话 ID，用于拉取 Bot 记忆用量。 */
  conversationId?: string | null;
  /** 开发者视图开关（`ui.showTools`）：关着时「本轮提示词」不渲染、也不拉。 */
  developerMode?: boolean;
  /** 递增时自动切到「定时」分页。 */
  focusSchedulesSeq?: number;
}

export const RightTaskPanel: React.FC<RightTaskPanelProps> = ({
  open,
  onClose,
  tasks,
  schedules = [],
  allBots,
  activeBot,
  onSelectTask,
  onCreateSchedule,
  onEditSchedule,
  onOpenScheduleRuns,
  onToggleScheduleEnabled,
  onRunScheduleNow,
  onCancelScheduleRun,
  onDeleteSchedule,
  topicsPanel,
  liveState,
  availableModels = [],
  conversationId,
  developerMode = false,
  focusSchedulesSeq = 0,
}) => {
  const [activeTab, setActiveTab] = useState<InspectorTab>('activity');
  const [width, setWidth] = useState<number>(() => readStoredInspectorWidth());
  const [resizing, setResizing] = useState(false);

  const schedulesAnchorRef = useRef<HTMLDivElement | null>(null);
  const nativeScrollIntoViewRef = useRef<((arg?: boolean | ScrollIntoViewOptions) => void) | null>(null);
  const pendingScrollArgRef = useRef<boolean | ScrollIntoViewOptions | undefined | null>(null);
  const activeTabRef = useRef<InspectorTab>(activeTab);
  activeTabRef.current = activeTab;

  // 外部传入 focusSchedulesSeq 时切到「定时」分页
  useEffect(() => {
    if (focusSchedulesSeq > 0) {
      setActiveTab('schedules');
    }
  }, [focusSchedulesSeq]);

  // 拦截 #inspector-scheduled-tasks.scrollIntoView，确保从任何分页跳转都能自动切换到「定时」并滚动到位
  useEffect(() => {
    if (!open) return;
    const el = schedulesAnchorRef.current;
    if (!el) return;

    const nativeFn = HTMLElement.prototype.scrollIntoView;
    nativeScrollIntoViewRef.current = nativeFn;

    const wrappedScrollIntoView = (arg?: boolean | ScrollIntoViewOptions) => {
      if (activeTabRef.current === 'schedules') {
        nativeFn.call(el, arg);
      } else {
        pendingScrollArgRef.current = arg === undefined ? { behavior: 'smooth', block: 'nearest' } : arg;
        setActiveTab('schedules');
      }
    };

    el.scrollIntoView = wrappedScrollIntoView;
    return () => {
      if (el.scrollIntoView === wrappedScrollIntoView) {
        delete (el as { scrollIntoView?: unknown }).scrollIntoView;
      }
    };
  }, [open]);

  // 切回「定时」分页后兑现待处理的 scrollIntoView
  useEffect(() => {
    if (activeTab !== 'schedules') return;
    if (pendingScrollArgRef.current === null) return;
    const arg = pendingScrollArgRef.current;
    pendingScrollArgRef.current = null;
    const el = schedulesAnchorRef.current;
    const nativeFn = nativeScrollIntoViewRef.current;
    if (!el || !nativeFn) return;
    const raf = window.requestAnimationFrame(() => {
      nativeFn.call(el, arg);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [activeTab]);

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (typeof window === 'undefined') return;
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = width;
    let latestWidth = startWidth;
    setResizing(true);

    const onMove = (moveEvent: PointerEvent) => {
      const delta = startX - moveEvent.clientX;
      latestWidth = clampInspectorWidth(startWidth + delta);
      setWidth(latestWidth);
    };

    const onUp = () => {
      setResizing(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      try {
        window.localStorage.setItem(INSPECTOR_WIDTH_KEY, String(latestWidth));
      } catch {
        // ignore storage failures
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const botScheduleCount = useMemo(() => {
    if (!activeBot) return schedules.length;
    return schedules.filter((s) => s.botId === activeBot.id).length;
  }, [schedules, activeBot]);

  const activeCollabCount = useMemo(() => {
    if (!activeBot) return 0;
    return tasks.filter(
      (t) =>
        (t.fromBotId === activeBot.id || t.toBotId === activeBot.id) &&
        (t.status === 'queued' || t.status === 'running'),
    ).length;
  }, [tasks, activeBot]);

  const tabOptions = useMemo<SegmentedOption<InspectorTab>[]>(
    () => [
      {
        value: 'activity',
        icon: <Activity className="w-3.5 h-3.5" />,
        label: (
          <span className="inline-flex items-center gap-1">
            <span>动态</span>
            {activeCollabCount > 0 && (
              <span className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full text-[10px] font-mono bg-[var(--accent-brand-soft)] text-[var(--accent-brand)]">
                {activeCollabCount}
              </span>
            )}
          </span>
        ),
      },
      {
        value: 'schedules',
        icon: <CalendarClock className="w-3.5 h-3.5" />,
        label: (
          <span className="inline-flex items-center gap-1">
            <span>定时</span>
            {botScheduleCount > 0 && (
              <span className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full text-[10px] font-mono bg-[var(--bg-surface-2)] text-[var(--text-secondary)]">
                {botScheduleCount}
              </span>
            )}
          </span>
        ),
      },
      {
        value: 'runtime',
        icon: <Cpu className="w-3.5 h-3.5" />,
        label: '运行与记忆',
      },
    ],
    [activeCollabCount, botScheduleCount],
  );

  if (!open) return null;

  return (
    <>
      {/* 移动端遮罩层 */}
      <div
        className="fixed inset-0 bg-black/45 backdrop-blur-[2px] z-40 md:hidden animate-in fade-in duration-200"
        onClick={onClose}
        aria-hidden="true"
      />

      <aside
        style={{ '--inspector-w': `${width}px` } as React.CSSProperties}
        className={`fixed inset-y-0 right-0 z-50 w-[340px] max-w-[85vw] h-[100dvh] flex flex-col bg-[var(--bg-surface)] text-[var(--text-primary)] border-l border-[var(--border-subtle)] shadow-[var(--shadow-lg)] animate-in slide-in-from-right duration-200 md:relative md:inset-auto md:h-full md:w-[var(--inspector-w,360px)] md:max-w-none md:shadow-none md:z-20 md:flex-shrink-0 select-none ${resizing ? 'transition-none' : 'md:transition-[width] md:duration-100'}`}
      >
        {/* 桌面端左边缘拖拽调宽手柄 */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整工作台宽度"
          onPointerDown={startResize}
          className="hidden md:flex absolute inset-y-0 -left-1 w-2 cursor-col-resize items-center justify-center group z-30"
        >
          <div
            className={`w-[2px] h-10 rounded-full transition-colors ${
              resizing
                ? 'bg-[var(--accent-brand)]'
                : 'bg-transparent group-hover:bg-[var(--border-strong)]'
            }`}
          />
        </div>

        {/* 顶部标题与关闭按钮 */}
        <div className="flex items-center justify-between px-4 py-3.5 pt-[calc(0.875rem_+_env(safe-area-inset-top,0px))] border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] flex-shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-7 h-7 rounded-[var(--radius-md)] bg-[var(--accent-brand)] flex items-center justify-center text-[var(--accent-brand-fg)] shadow-[var(--shadow-xs)] shrink-0">
              <Sparkles className="w-3.5 h-3.5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-[13px] font-semibold text-[var(--text-primary)] leading-none truncate">
                工作台
              </h3>
              <span className="text-[10.5px] text-[var(--text-muted)] mt-1 block truncate">
                后台任务 · 协作 · 定时 · 运行状态
              </span>
            </div>
          </div>

          <Hint label="折叠面板">
            <button
              aria-label="折叠面板"
              type="button"
              onClick={onClose}
              className="w-7 h-7 rounded-[var(--radius-md)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer shrink-0"
            >
              <PanelRightClose className="w-4 h-4" />
            </button>
          </Hint>
        </div>

        {/* 分段切换栏 */}
        <div className="px-3 py-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex-shrink-0">
          <SegmentedControl
            value={activeTab}
            onChange={setActiveTab}
            options={tabOptions}
            size="sm"
            fullWidth
            aria-label="工作台视图切换"
          />
        </div>

        {/* 垂直折叠模块容器（三组面板均保留挂载以维持锚点与轮询一致） */}
        <div className="flex-1 overflow-y-auto overflow-x-hidden p-3 space-y-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))]">
          {/* Tab 1: 动态 (Subagents + Collaborations) */}
          <div className={activeTab === 'activity' ? 'space-y-3' : 'hidden'}>
            <SubagentsSection
              tasks={tasks}
              allBots={allBots}
              activeBot={activeBot}
              availableModels={availableModels}
              onSelectTask={onSelectTask}
              botBusy={Boolean(liveState?.running)}
            />

            <CollaborationsSection
              tasks={tasks}
              allBots={allBots}
              activeBot={activeBot}
              onSelectTask={onSelectTask}
            />
          </div>

          {/* Tab 2: 定时 (ScheduledTasksSection，保留 id="inspector-scheduled-tasks" 锚点) */}
          <div
            id="inspector-scheduled-tasks"
            ref={schedulesAnchorRef}
            className={activeTab === 'schedules' ? 'space-y-3' : 'hidden'}
          >
            <ScheduledTasksSection
              schedules={schedules}
              activeBot={activeBot}
              onCreateClick={() => onCreateSchedule?.()}
              onEditClick={(s) => onEditSchedule?.(s)}
              onOpenRuns={(s) => onOpenScheduleRuns?.(s)}
              onToggleEnabled={async (s, en) => {
                await onToggleScheduleEnabled?.(s, en);
              }}
              onRunNow={async (id) => {
                await onRunScheduleNow?.(id);
              }}
              onCancelRun={async (id) => {
                await onCancelScheduleRun?.(id);
              }}
              onDelete={async (id) => {
                await onDeleteSchedule?.(id);
              }}
            />
          </div>

          {/* Tab 3: 运行与记忆 (Runtime + Topics + Capabilities) */}
          <div className={activeTab === 'runtime' ? 'space-y-3' : 'hidden'}>
            <RuntimeSection
              liveState={liveState}
              activeBot={activeBot}
              availableModels={availableModels}
              developerMode={developerMode}
            />

            {topicsPanel && (
              <TopicsSection
                topicsPanel={topicsPanel}
                onOpenTopic={topicsPanel.onOpenTopic}
              />
            )}

            <CapabilitiesSection
              activeBot={activeBot}
              conversationId={conversationId || liveState?.conversationId}
            />
          </div>
        </div>
      </aside>
    </>
  );
};

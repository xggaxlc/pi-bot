import React, { useState } from 'react';
import { PanelRightClose } from 'lucide-react';
import type { BoardTask, BotConfig, ExtensionView, LiveStateView, ModelInfo, ScheduledTask } from '../../types';
import { usePresence } from '../../lib/usePresence';
import { useSlice } from '../../store/useStore';
import { Hint } from '../../components/Tooltip';
import type { TopicsPanelData } from '../sidebar/TopicList';
import { RuntimeSection } from '../inspector/RuntimeSection';
import { ProjectSection } from '../inspector/ProjectSection';
import { ScheduledTasksSection } from '../inspector/ScheduledTasksSection';
import { FollowUpsSection } from '../inspector/FollowUpsSection';
import { BackgroundJobsSection } from '../inspector/BackgroundJobsSection';
import { SubagentsSection } from '../inspector/SubagentsSection';
import { CollaborationsSection } from '../inspector/CollaborationsSection';
import { SwarmSection } from '../swarm/SwarmSection';
import { TopicsSection } from '../inspector/TopicsSection';
import { CapabilitiesSection } from '../inspector/CapabilitiesSection';
import {
  InspectorExtensionsSection,
  type ExtStateEntry,
  type InspectorExtensionsSectionProps,
} from '../extensions/InspectorExtensionsSection';
import { useI18n } from '../../lib/i18n';
import { ListSlot } from '../../plugins';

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
  onViewSchedule?: (schedule: ScheduledTask) => void;
  onEditSchedule?: (schedule: ScheduledTask) => void;
  onOpenScheduleRuns?: (schedule: ScheduledTask) => void;
  onToggleScheduleEnabled?: (schedule: ScheduledTask, enabled: boolean) => Promise<void>;
  onRunScheduleNow?: (scheduleId: string) => Promise<void>;
  onCancelScheduleRun?: (scheduleId: string) => Promise<void>;
  onDeleteSchedule?: (scheduleId: string) => Promise<void>;
  onCancelFollowUp?: (followUpId: string) => Promise<void>;
  /** 「历史话题」区块的数据与回调（App 拉一次，查看器共用同一份对象）。 */
  topicsPanel?: TopicsPanelData;
  /** 底座运行数据（上下文 token、轮次、思考深度、压缩状态等）。 */
  liveState?: LiveStateView | null;
  /** 可用模型目录，用于显示当前模型名称与提供商。 */
  availableModels?: ModelInfo[];
  /** 当前激活会话 ID，用于拉取 Bot 记忆用量。 */
  conversationId?: string | null;
  /** 开发者视图开关（`ui.showTools`）：关着时「本轮提示词 / 系统提示词」不渲染、也不拉。 */
  developerMode?: boolean;
  /** 递增时自动展开并定位到「定时任务」分组。 */
  focusSchedulesSeq?: number;
  extensions?: readonly ExtensionView[];
  extStates?: Record<string, ExtStateEntry>;
  onPatchExtState?: InspectorExtensionsSectionProps['onPatchExtState'];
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
  onViewSchedule,
  onEditSchedule,
  onOpenScheduleRuns,
  onToggleScheduleEnabled,
  onRunScheduleNow,
  onCancelScheduleRun,
  onDeleteSchedule,
  onCancelFollowUp,
  topicsPanel,
  liveState,
  availableModels = [],
  conversationId,
  developerMode = false,
  focusSchedulesSeq = 0,
  extensions = [],
  extStates,
  onPatchExtState,
}) => {
  const { t } = useI18n();
  const [width, setWidth] = useState<number>(() => readStoredInspectorWidth());
  const [resizing, setResizing] = useState(false);
  const { present, visible } = usePresence(open, 170);
  const acpAgents = useSlice((state) => state.session.acpAgents);
  const linkedAcpAgent = activeBot?.acpAgentId
    ? acpAgents.find((agent) => agent.id === activeBot.acpAgentId)
    : undefined;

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

  if (!present) return null;

  return (
    <>
      {/* 移动端遮罩层 */}
      <div
        className={`fixed inset-0 bg-black/45 backdrop-blur-[2px] z-30 md:hidden ${
          visible ? 'animate-in fade-in' : 'animate-out fade-out pointer-events-none'
        }`}
        onClick={visible ? onClose : undefined}
        aria-hidden="true"
      />

      <aside
        style={{ '--inspector-w': `${width}px` } as React.CSSProperties}
        className={`fixed inset-y-0 right-0 z-40 w-[340px] max-w-[85vw] h-[100dvh] flex flex-col bg-[var(--bg-sidebar,var(--bg-surface))] text-[var(--text-primary)] border-l border-[var(--border-subtle)] shadow-lg md:relative md:inset-auto md:h-full md:w-[var(--inspector-w,360px)] md:max-w-none md:shadow-none md:z-20 md:flex-shrink-0 select-none ${
          visible
            ? 'animate-sheet-right md:animate-in md:fade-in'
            : 'animate-sheet-right-out md:animate-out md:fade-out pointer-events-none'
        } ${resizing ? 'transition-none' : 'md:transition-[width] md:duration-100'}`}
      >
        {/* 桌面端左边缘拖拽调宽手柄 */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t('ws.panel.resizeAria')}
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
        <div className="min-h-12 md:h-12 flex items-center justify-between px-3.5 py-2 pt-[calc(0.5rem_+_env(safe-area-inset-top,0px))] md:py-0 md:pt-0 border-b border-[var(--border-subtle)] flex-shrink-0">
          <h3 className="text-[13px] font-semibold text-[var(--text-primary)] leading-none truncate">
            {t('ws.panel.title')}
          </h3>

          <Hint label={t('ws.panel.collapse')}>
            <button
              aria-label={t('ws.panel.collapse')}
              type="button"
              onClick={onClose}
              className="w-7 h-7 rounded-[var(--radius-sm)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer shrink-0"
            >
              <PanelRightClose className="w-3.5 h-3.5" />
            </button>
          </Hint>
        </div>

        {/* 单面板扁平折叠检查器分区（折叠时在各模块头部突出重点指标） */}
        <div className="inspector-pane flex-1 overflow-y-auto overflow-x-hidden divide-y divide-[var(--border-subtle)] pb-[env(safe-area-inset-bottom,0px)]">
          {/* 1. 运行状态（上下文窗口 · 扩展运行指标 · 提示词预览） */}
          <RuntimeSection
            liveState={liveState}
            extensions={extensions}
            botId={activeBot?.id}
            isAcpBot={Boolean(activeBot?.acpAgentId)}
            acpAgentId={activeBot?.acpAgentId}
            supportsAcpUsage={linkedAcpAgent?.supportsUsage !== false}
            developerMode={developerMode}
          />

          {/* 扩展面板（由已启用功能扩展的 ui.inspectorPanel 声明渲染） */}
          <InspectorExtensionsSection
            extensions={extensions}
            activeBot={activeBot}
            conversationId={conversationId || liveState?.conversationId}
            extStates={extStates}
            onPatchExtState={onPatchExtState}
          />

          <ListSlot
            name="inspector.section"
            botId={activeBot?.id}
            slotProps={{ activeBot, conversationId: conversationId || liveState?.conversationId }}
          />

          {/* 2. 后台分身 */}
          <SubagentsSection
            tasks={tasks}
            allBots={allBots}
            activeBot={activeBot}
            availableModels={availableModels}
            onSelectTask={onSelectTask}
            botBusy={Boolean(liveState?.running)}
          />

          {/* 3. 智能体协作 */}
          <CollaborationsSection
            tasks={tasks}
            allBots={allBots}
            activeBot={activeBot}
            availableModels={availableModels}
            onSelectTask={onSelectTask}
          />

          {/* 3.1 Swarm */}
          <SwarmSection
            activeBot={activeBot}
            conversationId={conversationId || liveState?.conversationId}
          />

          {/* 3.5 跟进提醒（仅在当前会话有待触发提醒时显示） */}
          {liveState?.followUps && liveState.followUps.length > 0 && (
            <FollowUpsSection
              key={liveState.conversationId}
              followUps={liveState.followUps}
              onCancelFollowUp={onCancelFollowUp}
            />
          )}

          {/* 3.6 后台命令（仅在当前会话有运行中或近期后台命令时显示） */}
          {liveState?.backgroundJobs && liveState.backgroundJobs.length > 0 && (
            <BackgroundJobsSection
              key={`bg-${liveState.conversationId || conversationId || ''}`}
              jobs={liveState.backgroundJobs}
              conversationId={conversationId || liveState.conversationId}
            />
          )}

          {/* 4. 定时任务（保留 id="inspector-scheduled-tasks" 锚点） */}
          <div id="inspector-scheduled-tasks">
            <ScheduledTasksSection
              schedules={schedules}
              activeBot={activeBot}
              focusSchedulesSeq={focusSchedulesSeq}
              onCreateClick={() => onCreateSchedule?.()}
              onViewClick={onViewSchedule ? (s) => onViewSchedule(s) : undefined}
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

          {/* 5. 记忆与能力 */}
          <CapabilitiesSection
            activeBot={activeBot}
            conversationId={conversationId || liveState?.conversationId}
          />

          {/* 6. 历史话题 */}
          {topicsPanel && (
            <TopicsSection
              topicsPanel={topicsPanel}
              onOpenTopic={topicsPanel.onOpenTopic}
            />
          )}

          {/* 7. 工作区（整栈最后一块：当前 Bot 的工作区目录 + 一键在 VS Code 打开；自己取数，不占这份 props） */}
          {/* refetchKey：只有默认运行环境会改变目录（本机固定是 Bot 私有工作区）；history 为空时它也必须留在最后。 */}
          <ProjectSection
            botId={activeBot?.id ?? null}
            conversationId={conversationId || liveState?.conversationId || null}
            refetchKey={activeBot?.defaultEnv ?? ''}
          />
        </div>
      </aside>
    </>
  );
};

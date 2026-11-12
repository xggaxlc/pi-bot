import React from 'react';
import { PanelRightClose, Sparkles } from 'lucide-react';
import type { BoardTask, BotConfig, LiveStateView, ModelInfo, ScheduledTask } from '../../types';
import { Hint } from '../../components/Tooltip';
import type { TopicsPanelData } from '../sidebar/TopicList';
import { RuntimeSection } from '../inspector/RuntimeSection';
import { ScheduledTasksSection } from '../inspector/ScheduledTasksSection';
import { SubagentsSection } from '../inspector/SubagentsSection';
import { CollaborationsSection } from '../inspector/CollaborationsSection';
import { TopicsSection } from '../inspector/TopicsSection';
import { CapabilitiesSection } from '../inspector/CapabilitiesSection';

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
}) => {
  if (!open) return null;

  return (
    <>
      {/* 移动端遮罩层 */}
      <div
        className="fixed inset-0 bg-black/40 backdrop-blur-xs z-40 md:hidden animate-in fade-in duration-200"
        onClick={onClose}
        aria-hidden="true"
      />

      <aside className="fixed inset-y-0 right-0 z-50 w-[340px] max-w-[85vw] h-full h-[100dvh] flex flex-col bg-[#fcfcfd] border-l border-zinc-200/80 shadow-2xl animate-in slide-in-from-right duration-200 md:static md:w-[360px] md:max-w-none md:shadow-none md:z-20 md:flex-shrink-0 select-none">
        {/* 顶部标题与关闭按钮 */}
        <div className="flex items-center justify-between px-4 py-3.5 pt-[calc(0.875rem_+_env(safe-area-inset-top,0px))] border-b border-zinc-200/70 bg-white flex-shrink-0">
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 rounded-lg bg-zinc-900 flex items-center justify-center text-white shadow-2xs">
              <Sparkles className="w-3.5 h-3.5" />
            </div>
            <div>
              <h3 className="text-[13px] font-semibold text-zinc-900 leading-none">
                检查器 (Inspector)
              </h3>
              <span className="text-[10px] text-zinc-400 mt-0.5 block">
                子 Agent · 协作 · 定时任务 · 监控与能力
              </span>
            </div>
          </div>

          <Hint label="折叠面板">
            <button
              aria-label="折叠面板"
              type="button"
              onClick={onClose}
              className="w-7 h-7 rounded-lg flex items-center justify-center text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors cursor-pointer"
            >
              <PanelRightClose className="w-4 h-4" />
            </button>
          </Hint>
        </div>

        {/* 垂直折叠模块容器 */}
        <div className="flex-1 overflow-y-auto overflow-x-hidden p-3 space-y-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))]">
          {/* 第 1 位：SubagentsSection（后台子 Agent / 独立 Worker 线程） */}
          <SubagentsSection
            tasks={tasks}
            allBots={allBots}
            activeBot={activeBot}
            onSelectTask={onSelectTask}
            botBusy={Boolean(liveState?.running)}
          />

          {/* 第 2 位：CollaborationsSection（智能体协作 / 跨 Bot 派发） */}
          <CollaborationsSection
            tasks={tasks}
            allBots={allBots}
            activeBot={activeBot}
            onSelectTask={onSelectTask}
          />

          {/* 第 3 位：ScheduledTasksSection（当前 Bot 的专属定时任务，保留外层 id="inspector-scheduled-tasks" 锚点） */}
          <div id="inspector-scheduled-tasks">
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

          {/* 第 4 位：RuntimeSection（底座运行与上下文监控） */}
          <RuntimeSection
            liveState={liveState}
            activeBot={activeBot}
            availableModels={availableModels}
            developerMode={developerMode}
          />

          {/* 第 5 位：TopicsSection（历史话题） */}
          {topicsPanel && (
            <TopicsSection
              topicsPanel={topicsPanel}
              onOpenTopic={topicsPanel.onOpenTopic}
            />
          )}

          {/* 第 6 位：CapabilitiesSection（记忆与能力概览） */}
          <CapabilitiesSection
            activeBot={activeBot}
            conversationId={conversationId || liveState?.conversationId}
          />
        </div>
      </aside>
    </>
  );
};

import React from 'react';
import type { BoardTask, BotConfig, SubagentRun, ThreadEntry } from '../../../types';
import type { DecisionAnswerInput } from '../../../lib/decisionAnswer';
import type { WorkCardView } from '../../../lib/workCard';
import { WorkCard } from '../../board/WorkCard';
import { findBot, openWorkDetail } from './rowModel';

export interface WorkCardRowProps {
  workCard: WorkCardView;
  entry: ThreadEntry;
  task?: BoardTask;
  subagentRun?: SubagentRun;
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  showThinking: boolean;
  showTools: boolean;
  expanded: boolean;
  continuePending: boolean;
  continueError?: string;
  stopPending: boolean;
  stopError?: string;
  decisionPending?: Record<string, boolean>;
  decisionNotices?: Record<string, string>;
  onSelectBot: (botId: string) => void;
  onSelectTask?: (task: BoardTask) => void;
  onOpenHandoff?: (entry: ThreadEntry, targetBot?: BotConfig) => void;
  /** 分身卡片的详情：runId → 真实 subagent run（`GET /api/subagents/:id`）。 */
  onOpenSubagent?: (runId: string, entry: ThreadEntry) => void;
  onToggleWorkCard: (taskId: string) => void;
  onContinueWork: (taskId: string) => void;
  onStopWork?: (taskId: string) => void;
  onAnswerDecision: (workId: string, progressId: string, answer: DecisionAnswerInput) => void;
}

/** 时间线上的工作卡锚点行，标题与「打开详情」统一打开任务执行控制台。 */
export const WorkCardRow: React.FC<WorkCardRowProps> = ({
  workCard,
  entry,
  task,
  subagentRun,
  activeBot,
  allBots,
  showThinking,
  showTools,
  expanded,
  continuePending,
  continueError,
  stopPending,
  stopError,
  decisionPending,
  decisionNotices,
  onSelectBot,
  onSelectTask,
  onOpenHandoff,
  onOpenSubagent,
  onToggleWorkCard,
  onContinueWork,
  onStopWork,
  onAnswerDecision,
}) => {
  const cardPeerBot = workCard.peerBotId ? findBot(allBots, workCard.peerBotId) : undefined;
  const handleOpenDetail = () =>
    openWorkDetail({
      card: workCard,
      entry,
      task,
      activeBot,
      allBots,
      onSelectTask,
      onOpenHandoff,
      onOpenSubagent,
    });

  return (
    <WorkCard
      card={workCard}
      task={task}
      subagentRun={subagentRun}
      peerBot={cardPeerBot}
      allBots={allBots}
      onSelectBot={onSelectBot}
      expanded={expanded}
      onToggle={() => onToggleWorkCard(workCard.taskId)}
      onOpenDetail={handleOpenDetail}
      onOpenCard={handleOpenDetail}
      onContinue={() => onContinueWork(workCard.taskId)}
      continuePending={continuePending}
      continueError={continueError}
      onStop={onStopWork ? () => onStopWork(workCard.taskId) : undefined}
      stopPending={stopPending}
      stopError={stopError}
      showId={showTools}
      showThinking={showThinking}
      onAnswerDecision={(progressId, answer) => onAnswerDecision(workCard.taskId, progressId, answer)}
      decisionPending={decisionPending}
      decisionNotices={decisionNotices}
    />
  );
};

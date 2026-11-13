import React, { Suspense, useState } from 'react';
import type { BoardTask, BotConfig, ThreadEntry } from '../../../types';
import type { DecisionAnswerInput } from '../../../lib/decisionAnswer';
import type { WorkCardView } from '../../../lib/workCard';
import { WorkCard } from '../../board/WorkCard';
import { findBot, openWorkDetail } from './rowModel';

/**
 * 工作详情（R-06）：**懒加载**。它带弹窗、输入框和手势请求，不该进首屏包（`web/budget.json` 的
 * `initialJsGzipKb`）；`BotHandoffDialog` 走的是同一条路子（`ChatArea` 里 `lazy(() => import(...))`）。
 */
const WorkCardDetail = React.lazy(() =>
  import('../../board/WorkCardDetail').then((mod) => ({ default: mod.WorkCardDetail })),
);

export interface WorkCardRowProps {
  workCard: WorkCardView;
  entry: ThreadEntry;
  task?: BoardTask;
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
  onToggleWorkCard: (taskId: string) => void;
  onContinueWork: (taskId: string) => void;
  onStopWork?: (taskId: string) => void;
  onAnswerDecision: (workId: string, progressId: string, answer: DecisionAnswerInput) => void;
}

/** 时间线上的工作卡锚点行及其懒加载详情弹窗。 */
export const WorkCardRow: React.FC<WorkCardRowProps> = ({
  workCard,
  entry,
  task,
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
  onToggleWorkCard,
  onContinueWork,
  onStopWork,
  onAnswerDecision,
}) => {
  // 详情的开关在行自己身上：卡片点开的是「这项工作」（R-06），与看板里那行控制台（`onOpenDetail`）不是同一个入口。
  const [detailOpen, setDetailOpen] = useState(false);
  const cardPeerBot = workCard.peerBotId ? findBot(allBots, workCard.peerBotId) : undefined;

  return (
    <>
      <WorkCard
        card={workCard}
        task={task}
        peerBot={cardPeerBot}
        allBots={allBots}
        onSelectBot={onSelectBot}
        expanded={expanded}
        onToggle={() => onToggleWorkCard(workCard.taskId)}
        onOpenDetail={() =>
          openWorkDetail({
            card: workCard,
            entry,
            task,
            activeBot,
            allBots,
            onSelectTask,
            onOpenHandoff,
          })
        }
        onOpenCard={() => setDetailOpen(true)}
        onInterject={() => setDetailOpen(true)}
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
      {detailOpen ? (
        <Suspense fallback={null}>
          <WorkCardDetail
            open
            onOpenChange={setDetailOpen}
            card={workCard}
            task={task}
            peerBot={cardPeerBot}
          />
        </Suspense>
      ) : null}
    </>
  );
};

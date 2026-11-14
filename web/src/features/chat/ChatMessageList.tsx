import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApprovalRequest,
  BoardTask,
  BotConfig,
  ScheduledTask,
  ThreadAttachment,
  ThreadEntry,
} from '../../types';
import type { ChatLiveBanner } from '../../lib/liveBanner';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { StatusBadge } from '../../ui/StatusBadge';
import { buildWorkCardLayout } from '../../lib/workCard';
import { stackScheduledReports } from '../../lib/scheduled-report-stack';
import { alignSendFileEntries, buildProcessGroupLayout } from '../../lib/processGroup';
import { toDecisionView } from '../../lib/workDecision';
import type { WorkDecisionView } from '../../lib/workDecision';
import {
  applyDecisionPatches,
  createDecisionGate,
  submitDecisionAnswer,
  type DecisionAnswerInput,
  type DecisionPatch,
} from '../../lib/decisionAnswer';
import { answerWorkDecision, continueTask } from '../../lib/api';
import { runWorkStop } from '../../lib/workStop';
import { createWorkGestureGate } from '../../lib/workGesture';
import { SafetyApprovalCard } from '../board/SafetyApprovalCard';
import {
  ChatEntryRow,
  buildChatEntryRows,
  findTrailingProcessRowIndex,
  formatEntryTimestamp,
  type ChatEntryRowModel,
} from './ChatEntryRow';
import { legacyTaskRefId } from '../../lib/legacyTaskRef';
import { Hint } from '../../components/Tooltip';
import { compactionHintText, pickCompactionHint } from '../../lib/compactionHint';
import { AlertTriangle, Zap, X } from 'lucide-react';

/**
 * `describeBotMessage` / `shouldRenderChatEntry` 的实现搬到了 `ChatEntryRow`（W-c 第三刀：行要能单独 memo），
 * 但这两条是**显示约定**，测试（`receipt-wording` / `web-components-robustness` / `model-vision-input`）和
 * `ChatArea` 的标题函数都按本文件路径引用它们。这里保持原来的导出位置不变。
 */
export { describeBotMessage, shouldRenderChatEntry } from './ChatEntryRow';

export interface ChatMessageListProps {
  entries: ThreadEntry[];
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  tasks: BoardTask[];
  schedules?: ScheduledTask[];
  approvals?: ApprovalRequest[];
  /**
   * 列表只吃 live 状态里**不随 token 变**的那几项（W-c 第一刀）：`running`、正在跑的压缩、最近一次压缩失败。
   * `partial` / `partialThinking` / `tools` 是流式气泡 `LiveBubble` 的输入 —— 它是本组件的**兄弟**，不在里面，
   * 否则每来一个 token 整张时间线都要重画（`lib/liveBanner.ts`）。
   */
  liveState?: ChatLiveBanner | null;
  transcriptTruncated?: boolean;
  showThinking?: boolean;
  showTools?: boolean;
  onSelectBot: (botId: string) => void;
  onSelectTask?: (task: BoardTask) => void;
  onOpenHandoff?: (entry: ThreadEntry, targetBot?: BotConfig) => void;
  onOpenRunsDialog?: (scheduleId: string, runId?: string | null) => void;
  onDecideApproval?: (id: string, decision: 'allow' | 'deny' | 'always') => Promise<void>;
  onOpenLightbox?: (options: { entryId?: string; images?: ThreadAttachment[]; index: number }) => void;
  onOpenBotMessage?: (entry: ThreadEntry) => void;
  onOpenCompaction?: (entry: ThreadEntry) => void;
  dismissedCompactionError?: string | null;
  onDismissCompactionError?: (err: string) => void;
}

/**
 * 时间线（一个 DM 的聊天记录）。
 *
 * W-c（`07-spec-web-batch2` §2）之后这里只做三件事：聚合（工作卡 / 定时汇报叠）、决定卡补丁与重入闸、
 * 以及把每一行交给 `ChatEntryRow`。**行本身不在这个组件里画**：列表会因为任务 SSE、审批、展开某项而重画，
 * 行级的 `memo` 才有意义（比较函数在 `ChatEntryRow.chatEntryRowPropsEqual`）。
 *
 * 列表自己 `React.memo`，props 里没有 token 级字段（`partial` 那些在 `LiveBubble`），所以流式期间它一个
 * token 都不重画。
 */
export const ChatMessageList: React.FC<ChatMessageListProps> = React.memo(({
  entries,
  activeBot,
  allBots,
  tasks,
  schedules = [],
  approvals = [],
  liveState,
  transcriptTruncated = false,
  showThinking = true,
  showTools = false,
  onSelectBot,
  onSelectTask,
  onOpenHandoff,
  onOpenRunsDialog,
  onDecideApproval,
  onOpenLightbox,
  onOpenBotMessage,
  onOpenCompaction,
  dismissedCompactionError,
  onDismissCompactionError,
}) => {
  const [expandedReports, setExpandedReports] = useState<Record<string, boolean>>({});
  const [expandedWorkCards, setExpandedWorkCards] = useState<Record<string, boolean>>({});
  /**
   * 「继续」的在飞与失败状态（D146）。
   *
   * 幂等不靠这里：后端 `continueTask` 用一条同步 `UPDATE` 占位，连点只有一次真的开轮。这里只是不重复发请求，
   * 并把 400 的原因显示在卡片上（例如「不是轮次上限停住的，不能这样继续」）。
   *
   * 重入闸是 `continuingRef` 而不是这份 state：state 在同一个 tick 里读到的还是旧值（两次点击都会放过去），
   * 而 ref 立刻生效。state 只负责把按钮置灰。
   */
  const [continuingWork, setContinuingWork] = useState<Record<string, boolean>>({});
  const continuingRef = useRef<Record<string, boolean>>({});
  const [continueError, setContinueError] = useState<Record<string, string>>({});
  /**
   * 正在送出的决定卡（`progressId → true`）。
   *
   * 幂等不靠这里：后端 `answerWorkDecision` 用一行 `BEGIN IMMEDIATE` 占位，同一答案重放是 200。这里只是
   * 不把同一个请求发两遍。真正的重入闸是 `decisionGate`（`Set` 语义，同一个 tick 内的两次点击都读得到最新
   * 集合，state 会漏）；闸本身在 `lib/decisionAnswer`，由 `test/web-decision-answer.test.ts` 直接驱动。
   */
  const [answeringDecisions, setAnsweringDecisions] = useState<Record<string, boolean>>({});
  /** 跨渲染一个实例：惰性初始化，`useState` 不会每渲染重建它。 */
  const [decisionGate] = useState(() => createDecisionGate());
  /**
   * 本端已经答过的卡（`progressId → 补丁`）。
   *
   * 回答只改 `work_decisions` 一行、不写 entry（D140），服务端的 `entries` 事件只推**新增** entry，所以这张卡
   * 不会自己收到 SSE；这里用 `POST` 的返回体立刻打补丁，刷新 / 切会话后的 `snapshot` 再由服务端的
   * `answeredWith` 接手（两边一致）。
   */
  const [decisionPatches, setDecisionPatches] = useState<Record<string, DecisionPatch>>({});
  /** 决定卡上那一行结果话：409「已经回答过（你选了…）」/「没送出」。 */
  const [decisionNotices, setDecisionNotices] = useState<Record<string, string>>({});
  // 补丁在**渲染前**盖上去：未回答过的保持原引用（memo 少重算），点过的那一秒才把答案盖上；
  // 再按展示规则把 `send_file` 工具结果对齐到对应的 `bot-file` 之前，保持两份数组下标一一对应。
  const alignedEntries = useMemo(() => alignSendFileEntries(entries), [entries]);
  const shownEntries = useMemo(
    () => alignSendFileEntries(applyDecisionPatches(entries, decisionPatches)),
    [entries, decisionPatches],
  );
  /** `progressId → 卡片视图`：把 409 里的 `optionId` 翻成选项文案要用它。 */
  const decisionViews = useMemo(() => {
    const map = new Map<string, WorkDecisionView>();
    for (const item of shownEntries) {
      const view = toDecisionView(item);
      if (view) map.set(view.progressId, view);
    }
    return map;
  }, [shownEntries]);
  // 回答那一刻再读（effect 同步，点击一定发生在它之后）：这样 `answerDecision` 的 identity 不随 entries /
  // 决定卡补丁变化，行级 memo 才不会因为「时间线上多了一条消息」而整表失效（W-c 第三刀）。
  const decisionViewsRef = useRef(decisionViews);
  useEffect(() => {
    decisionViewsRef.current = decisionViews;
  }, [decisionViews]);
  const answerDecision = useCallback(
    (workId: string, progressId: string, answer: DecisionAnswerInput) => {
      void submitDecisionAnswer({
        progressId,
        decision: decisionViewsRef.current.get(progressId),
        answer,
        gate: decisionGate,
        post: (body) => answerWorkDecision(workId, progressId, body),
        onStart: () => setAnsweringDecisions((prev) => ({ ...prev, [progressId]: true })),
        onOutcome: (outcome) => {
          setAnsweringDecisions((prev) => {
            const next = { ...prev };
            delete next[progressId];
            return next;
          });
          if ('patch' in outcome && outcome.patch) {
            const patch = outcome.patch;
            setDecisionPatches((prev) => ({ ...prev, [progressId]: patch }));
          }
          setDecisionNotices((prev) => {
            const next = { ...prev };
            const notice = 'notice' in outcome ? outcome.notice : '';
            if (notice) next[progressId] = notice;
            else delete next[progressId];
            return next;
          });
        },
      });
    },
    [decisionGate],
  );
  const continueWork = useCallback(async (taskId: string) => {
    if (continuingRef.current[taskId]) return;
    continuingRef.current = { ...continuingRef.current, [taskId]: true };
    setContinuingWork((prev) => ({ ...prev, [taskId]: true }));
    try {
      // 路由由 `lib/continue.ts` 的 `continuePath()` 拼（`continueTask`）—— R-06 起「继续交代」只有那一处拼路径。
      await continueTask(taskId);
      // 行本身随 SSE 的 `task` 事件刷新（App 的看板状态），这里不本地改状态。
      setContinueError((prev) => {
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
    } catch (error) {
      setContinueError((prev) => ({ ...prev, [taskId]: error instanceof Error ? error.message : String(error) }));
    } finally {
      const released = { ...continuingRef.current };
      delete released[taskId];
      continuingRef.current = released;
      setContinuingWork((prev) => {
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
    }
  }, []);
  /**
   * 「停止这一条」的在飞与失败（R-12）。
   *
   * 重入闸在手势层（`lib/workStop` 的 `runWorkStop`，与 `workGesture` 用同一个 `createWorkGestureGate`
   * 工厂）：同一个 tick 里的两次点击，第二次直接不发请求。这里只把结果画出来 —— 行本身随 SSE 的
   * `task` 事件变成「已停止」，不本地改状态。
   */
  const [stoppingWork, setStoppingWork] = useState<Record<string, boolean>>({});
  const [stopError, setStopError] = useState<Record<string, string>>({});
  const [stopGate] = useState(() => createWorkGestureGate());
  const stopWork = useCallback(
    async (taskId: string) => {
      const result = await runWorkStop({
        taskId,
        gate: stopGate,
        onStart: () => setStoppingWork((prev) => ({ ...prev, [taskId]: true })),
      });
      // 被闸挡下的那次点击不动状态：它没发请求，另一只在飞的点击还挂着置灰。
      if (!result.sent) return;
      setStoppingWork((prev) => {
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
      setStopError((prev) => {
        const next = { ...prev };
        if (result.ok) delete next[taskId];
        else next[taskId] = result.message ?? '没停下来，稍后再试。';
        return next;
      });
    },
    [stopGate],
  );

  // 展开态的回调必须是稳定引用：行 memo 逐项比较 props，箭头函数会让每一行都重画（W-c 第三刀）。
  const toggleReport = useCallback((key: string) => {
    setExpandedReports((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const toggleWorkCard = useCallback((taskId: string) => {
    setExpandedWorkCards((prev) => ({ ...prev, [taskId]: !prev[taskId] }));
  }, []);

  const taskMap = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const scheduleMap = useMemo(() => new Map(schedules.map((s) => [s.id, s])), [schedules]);

  const activeBotPendingApprovals = approvals.filter(
    (a) => a.botId === activeBot?.id && a.status === 'pending'
  );

  const recentBotTasks = useMemo(() => {
    if (!activeBot || entries.length > 0) return [];
    return tasks
      .filter((t) => t.toBotId === activeBot.id)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 5);
  }, [activeBot, entries.length, tasks]);

  // 一项工作一张卡（W-h0）：按 `entry.taskId` 把派单 / task-card / 回执 / 进展折成一张卡。
  // 纯函数在 `lib/workCard.ts`（根测试直接跑），这里只管画：组内第一条画卡，其余不再单独成行。
  const workCards = useMemo(() => buildWorkCardLayout(shownEntries, tasks), [shownEntries, tasks]);
  /**
   * 定时汇报的归并（S-a §2.1）：同一 `scheduleId` 的连续汇报，中间只隔着工具卡 / 分隔线，收成一叠。
   * 纯函数只给「哪条画卡、哪些跳过」，entries 不动 —— 未读计数与分页仍按原始 entry 算。
   * 下标口径跟 `workCards` 一样取 `shownEntries`（G-27 的补丁只换内容、不增删、不改 `role`，
   * 见 `applyDecisionPatches`），这样和行模型的下标对得上。
   */
  const reportStacks = useMemo(() => stackScheduledReports(shownEntries), [shownEntries]);
  const processGroups = useMemo(() => {
    // 工作卡锚点、定时汇报叠的头、以及已经被它们折掉的行都是「屏障」：既不进过程组，也会把过程组切开。
    const preHidden = new Set<number>([
      ...workCards.hidden,
      ...workCards.anchors.keys(),
      ...reportStacks.folded,
      ...reportStacks.stacks.keys(),
    ]);
    return buildProcessGroupLayout(shownEntries, preHidden, { showThinking, showTools });
  }, [shownEntries, workCards.hidden, reportStacks.folded, showThinking, showTools]);
  /**
   * 行模型（W-c 第三刀）：哪一行画成什么，全在这个纯函数里算好 —— 父组件的 map 里只剩拼 props。
   * `entries` 是原始数组：派单折叠要看「上一条」，而补丁只换内容不增删，两个数组下标一一对应。
   */
  const rows: ChatEntryRowModel[] = buildChatEntryRows({
    entries: alignedEntries,
    shownEntries,
    workCards,
    reportStacks,
    processGroups,
    showThinking,
  });

  const findTaskForEntry = (entry: ThreadEntry): BoardTask | undefined => {
    // 判定只认结构化字段（W-w）：「有 `taskId` 就禁止再扫正文」，否则正文里一句长得像表头的话就会
    // 把这张卡 / 这个「详情」按钮指到另一条工单上。
    if (entry.taskId) return taskMap.get(entry.taskId);
    // 没有 `taskId` 的旧数据（C7-14）才需要从表头认工单号，规则在 `lib/legacyTaskRef`。
    const legacyId = legacyTaskRefId(entry.text);
    return legacyId ? taskMap.get(legacyId) : undefined;
  };

  // 选哪条压缩、说什么话都在 `lib/compactionHint` 里（纯函数，根测试直接跑）：
  // running 期间不再隐藏非阻塞（后台）压缩 —— 用户发消息时压缩还在跑，提示不该消失（D128）。
  const compaction = pickCompactionHint(liveState);
  const compactionFailure = liveState?.compactionFailure ?? null;
  const compactionFailed = compaction !== undefined && compactionFailure != null;
  const failureDismissed = compactionFailure !== null && compactionFailure.error === dismissedCompactionError;
  const compactionText = compactionHintText(compaction, {
    failed: compactionFailed,
    running: liveState?.running,
  });

  // 这一轮还在跑（且未阻塞在压缩上）时，把末尾的过程组交还给 `LiveBubble` 与流式思考/工具合成同一组，
  // 不在这里提前画出一块「已完成…」，避免上下两段割裂。
  const deferTrailingProcess = Boolean(liveState?.running) && compaction?.blocking !== true;
  const trailingProcessIdx = deferTrailingProcess
    ? findTrailingProcessRowIndex(rows, { showThinking, showTools })
    : null;

  const hasVisibleRow = rows.some(
    (row) => !row.hidden && (row.entry.role !== 'divider' || row.entry.kind === 'app.compaction'),
  );

  if (!hasVisibleRow && (!liveState || !liveState.running)) {
    return (
      <div className="h-full flex flex-col items-center justify-center text-center p-8 select-none">
        {activeBot && (
          <div className="mb-4">
            <BotAvatarIcon
              avatar={activeBot.avatar}
              name={activeBot.name}
              size="xl"
            />
          </div>
        )}
        <h3 className="font-semibold text-[var(--text-primary)] text-sm mb-1.5 tracking-tight">
          {allBots.length === 0 ? '还没有 Bot' : `向 ${activeBot?.name || '智能体'} 发起对话`}
        </h3>
        <p className="text-xs text-[var(--text-muted)] max-w-sm leading-relaxed">
          {allBots.length === 0
            ? '先在左侧创建一个 Bot，再开始对话。'
            : `这是与 ${activeBot?.name || '智能体'} 的对话，还没有消息。它执行的协作任务会记录在下方。`}
        </p>
        {recentBotTasks.length > 0 && (
          <div className="max-w-md w-full mt-6 space-y-1.5 text-left">
            <div className="text-[11px] font-medium text-[var(--text-muted)] px-1">最近协作任务</div>
            {recentBotTasks.map((task) => {
              return (
                <Hint key={task.id} label={task.title}>
                  <button
                    aria-label={task.title}
                    type="button"
                    onClick={() => onSelectTask?.(task)}
                    className="w-full flex items-center gap-2 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] px-3 py-2 text-xs transition-colors cursor-pointer shadow-xs"
                  >
                    <StatusBadge status={task.status} />
                    <span className="flex-1 min-w-0 truncate text-[var(--text-primary)]">{task.title}</span>
                    <span className="flex-shrink-0 text-[10px] text-[var(--text-muted)] tabular-nums">
                      {formatEntryTimestamp(task.createdAt)}
                    </span>
                  </button>
                </Hint>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      {transcriptTruncated && (
        <div className="text-center text-[11px] text-[var(--text-muted)] select-none" role="note">
          更早的消息未加载（只显示当前话题最近的消息）
        </div>
      )}
      {rows.map((row, idx) => (
        <ChatEntryRow
          key={row.rowKey}
          entry={row.entry}
          rowKey={row.rowKey}
          workCard={row.workCard}
          processGroup={row.processGroup}
          hidden={row.hidden || idx === trailingProcessIdx}
          reportStack={row.reportStack}
          collapsedIntoPrev={row.collapsedIntoPrev}
          showTurnHeader={row.showTurnHeader}
          turnStreaming={
            !deferTrailingProcess &&
            Boolean(row.showTurnHeader && liveState?.running) &&
            !rows.slice(idx + 1).some((later) => !later.hidden)
          }
          hideBubbleHeader={row.hideBubbleHeader}
          thinkingFolded={row.thinkingFolded}
          displayTs={row.displayTs}
          // 工作卡看的是看板行（卡片自己已经按 `tasks` 合并过状态）；其余分支按 `entry.taskId` 找，
          // 没有 `taskId` 的旧数据才退回表头（`lib/legacyTaskRef`）。
          task={row.workCard ? taskMap.get(row.workCard.taskId) : findTaskForEntry(row.entry)}
          schedule={row.entry.scheduleId ? scheduleMap.get(row.entry.scheduleId) : undefined}
          activeBot={activeBot}
          allBots={allBots}
          showThinking={showThinking}
          showTools={showTools}
          workCardExpanded={row.workCard ? expandedWorkCards[row.workCard.taskId] ?? false : undefined}
          reportExpanded={expandedReports[row.rowKey] ?? false}
          continuePending={row.workCard ? continuingWork[row.workCard.taskId] ?? false : undefined}
          continueError={row.workCard ? continueError[row.workCard.taskId] : undefined}
          stopPending={row.workCard ? stoppingWork[row.workCard.taskId] ?? false : undefined}
          stopError={row.workCard ? stopError[row.workCard.taskId] : undefined}
          decisionPending={answeringDecisions}
          decisionNotices={decisionNotices}
          onSelectBot={onSelectBot}
          onSelectTask={onSelectTask}
          onOpenHandoff={onOpenHandoff}
          onOpenRunsDialog={onOpenRunsDialog}
          onOpenLightbox={onOpenLightbox}
          onOpenBotMessage={onOpenBotMessage}
          onOpenCompaction={onOpenCompaction}
          onToggleReport={toggleReport}
          onToggleWorkCard={toggleWorkCard}
          onContinueWork={continueWork}
          onStopWork={stopWork}
          onAnswerDecision={answerDecision}
        />
      ))}

      {compaction && !failureDismissed && (
        <Hint
          label={
            compactionFailed
              ? `压缩失败：${liveState?.compactionFailure?.error || compaction.error || '未知原因'}${
                  compaction.attempt && compaction.attempt > 1 ? `（第 ${compaction.attempt} 次重试）` : ''
                }`
              : compactionText
          }
        >
          <div
            className={`flex items-center gap-2 rounded-[var(--radius-lg)] border px-3 py-2 text-xs select-none ${
              compactionFailed
                ? 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                : 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300'
            }`}
          >
            {compactionFailed ? (
              <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
            ) : (
              <Zap className="w-3.5 h-3.5 flex-shrink-0 animate-pulse" />
            )}
            <span className="truncate">{compactionText}</span>
            {compaction.attempt && compaction.attempt > 1 && (
              <span className="flex-shrink-0 opacity-70">第 {compaction.attempt} 次</span>
            )}
            {compactionFailed && onDismissCompactionError && compactionFailure && (
              <button
                type="button"
                onClick={() => onDismissCompactionError(compactionFailure.error)}
                aria-label="忽略这条压缩失败"
                className="ml-auto flex-shrink-0 rounded p-0.5 text-rose-500 hover:text-rose-700 dark:hover:text-rose-200 hover:bg-rose-500/15 transition-colors cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        </Hint>
      )}

      {activeBotPendingApprovals.length > 0 && (
        <div className="space-y-2 pt-1">
          {activeBotPendingApprovals.map((approval) => (
            <SafetyApprovalCard
              key={approval.id}
              approval={approval}
              botName={allBots.find((bot) => bot.id === approval.botId)?.name}
              onDecide={onDecideApproval || (async () => {})}
            />
          ))}
        </div>
      )}
    </>
  );
});

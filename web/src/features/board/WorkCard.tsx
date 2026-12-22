/**
 * 工作卡：一项工作 = 一张卡（W-h0，07-web-ux §3.1 的过渡版）。
 *
 * 折叠态：状态徽标 + 谁在干 + 标题 + 最新一条 + 「N 条记录」/「打开详情」。
 * 展开态：这条工作的各个阶段（派单 / 状态更新 / 回执 / 进展），按时间线顺序。
 *
 * **展开由 prop 控制**（`expanded` + `onToggle`）：本仓库的渲染测试是 `react-dom/server` 的静态渲染
 * （不跑 effect、不处理点击，见 `test/helpers/web.ts`），受控组件让测试能直接断言两种形态。
 * 状态文案与颜色分别来自 `copy/status.ts` 与 `ui/StatusBadge`，不在这里另写一套。
 */
import React from 'react';
import { ChevronDown, Bot, Cpu, Sparkles, Gauge, Globe } from 'lucide-react';
import { isExternalMcpSourceId } from '../../lib/externalSource';
import type { BoardTask, BotConfig, ModelInfo, SubagentRun } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { useSlice } from '../../store/useStore';
import { formatThinkingLabel, getThinkingLabel } from '../../lib/modelThinking';
import { MessageRenderer } from '../chat/MessageRenderer';
import { InlineMarkdown } from '../../components/InlineMarkdown';
import { DecisionCard } from './DecisionCard';
import { StatusBadge } from '../../ui/StatusBadge';
import type { DecisionAnswerInput } from '../../lib/decisionAnswer';
import type { WorkCardView } from '../../lib/workCard';
import { splitGestureLabel, workAffordance } from '../../lib/workGesture';
import { cardStopAffordance } from '../../lib/workStop';
import {
  formatWorkContext,
  resolveWorkContextWindow,
  resolveWorkElapsedStart,
  resolveWorkModelLabel,
  workContextBadgeToneClass,
} from '../chat/handoff/handoffDescribe';
import { useWorkElapsedLabel } from '../chat/handoff/useWorkElapsedLabel';
import { useI18n } from '../../lib/i18n';

export interface WorkCardProps {
  card: WorkCardView;
  /** 看板行：有的话「打开详情」打开真工单，标题与状态也以它为准（`lib/workCard` 已处理）。 */
  task?: BoardTask;
  /** 私有分身运行行：提供模型、思考等级与上下文大小展示；不改变详情打开路径。 */
  subagentRun?: SubagentRun;
  /** 可选模型目录，缺省读全局 store。 */
  availableModels?: ModelInfo[];
  /** 对方 Bot（派给谁 / 谁派来的），用来显示名字与头像。 */
  peerBot?: BotConfig;
  allBots?: BotConfig[];
  onSelectBot?: (botId: string) => void;
  /** 展开态开关（受控）。 */
  expanded?: boolean;
  onToggle?: () => void;
  onOpenDetail?: () => void;
  /** 点卡片标题直接打开执行详情（与右下「打开详情 →」同一入口）。 */
  onOpenCard?: () => void;
  /**
   * 「继续交代」/「重试」：停住的工单从同一会话接着跑（D146 / D263）。
   *
   * 渲染与否**只看 `continueAffordance()`**（D190 / R-06）：那是这个判据的唯一来源，别再在这里写一份
   * `status === …`。文案同样来自它（`CONTINUE_LABELS`），两种可续跑的动作共用这一个回调和一条路由：
   * 轮次上限显示「继续交代」，供应商报错（配额 / 限流 / 配置）显示「重试」。D140 不做的是**自动**重试；
   * 用户点的重试走同一路由、不重开会话（D263）。
   */
  onContinue?: () => void;
  /** 这一轮的继续请求在飞：按钮置灰，连点不会开两轮（真正的幂等在后端那条同步 UPDATE）。 */
  continuePending?: boolean;
  /** 继续没开起来时的一句话（来自 `POST /api/tasks/:id/continue` 的 400）。 */
  continueError?: string;
  /**
   * 「停止这一条」（R-12）：只停这一项 —— 同一个会话里别的在跑的工作一行都不碰。
   *
   * 渲染与否**只看 `cardStopAffordance()`**（`lib/workStop`）：那是这个判据的唯一来源，别再在这里写一份
   * `status === …`。「全部停止」是另一档（`stopAllWork`），不从这张卡走。
   */
  onStop?: () => void;
  /** 这一条的停止请求在飞：按钮置灰（连点只有一次请求 —— 闸在 `lib/workStop`）。 */
  stopPending?: boolean;
  /** 没停下来时的一句话（服务端原话）。 */
  stopError?: string;
  /** 开发者视图：显示 `#taskId`。用户视图不出现内部 id（07-web §5）。 */
  showId?: boolean;
  showThinking?: boolean;
  /**
   * 回答这张卡下面的决定卡（C1-d / D148）。`workId` 由调用方绑定（就是 `card.taskId`）。
   * 幂等在两层：组件里的 `shouldSubmitDecision` 不发重复请求，后端一行 `BEGIN IMMEDIATE` 只答一次。
   */
  onAnswerDecision?: (progressId: string, answer: DecisionAnswerInput) => void;
  /** 正在送出的决定卡（`progressId → true`）：按钮置灰。 */
  decisionPending?: Record<string, boolean>;
  /** 决定卡上的结果话（`progressId → 一行字`）：409「已经回答过」/「没送出」（G-27）。 */
  decisionNotices?: Record<string, string>;
  /** 测试用：锁住「已进行 / 耗时」的计算时刻；生产不传，按墙钟刷新。 */
  nowMs?: number;
}

/** 时钟：卡片里的阶段时间只到分钟（同 ChatMessageList 的格式，等 `copy/time.ts` 统一）。 */
function clock(at: number): string {
  if (!at || at <= 0) return '';
  const date = new Date(at);
  return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`;
}

export const WorkCard: React.FC<WorkCardProps> = ({
  card,
  task,
  subagentRun,
  availableModels,
  peerBot,
  allBots,
  onSelectBot,
  expanded = false,
  onToggle,
  onOpenDetail,
  onOpenCard,
  onContinue,
  continuePending = false,
  continueError,
  onStop,
  stopPending = false,
  stopError,
  showId = false,
  showThinking,
  onAnswerDecision,
  decisionPending,
  decisionNotices,
  nowMs,
}) => {
  const { t } = useI18n();
  const storeModels = useSlice((state) => state.session.models);
  const acpAgents = useSlice((state) => state.session.acpAgents);
  const catalogModels = availableModels ?? storeModels;
  const subagent = card.direction === 'subagent';
  const runtimeMeta = task ?? subagentRun;
  const modelLabel = resolveWorkModelLabel(runtimeMeta?.model, catalogModels, acpAgents);
  const contextView = formatWorkContext(
    runtimeMeta?.contextTokens,
    resolveWorkContextWindow(runtimeMeta?.model, runtimeMeta?.contextWindow, catalogModels),
  );
  const hasRuntimeMeta = Boolean((modelLabel && runtimeMeta?.model) || runtimeMeta?.thinkingLevel || contextView);
  const elapsedStart = resolveWorkElapsedStart(
    runtimeMeta,
    card.stages.map((stage) => stage.at),
  );
  const elapsedLabel = useWorkElapsedLabel({
    status: card.status ?? runtimeMeta?.status,
    createdAt: elapsedStart,
    startedAt: runtimeMeta?.startedAt,
    updatedAt: runtimeMeta?.updatedAt,
    completedAt: runtimeMeta?.completedAt,
    now: nowMs,
  });
  const lead = card.direction === 'inbound' ? t('ws.work.dirFrom') : t('ws.work.dirTo');
  const peerIsExternal = isExternalMcpSourceId(card.peerBotId);
  const peerName = peerIsExternal ? t('common.externalAccess') : peerBot?.name ?? card.peerBotId;
  // 「插话 / 继续交代 / 重试」的**唯一来源**是 `continueAffordance()`（D190 / R-06 / D263）：这里只把回调接上，
  // 不再自己判 status —— 以前那行 `status === 'failed' && failureReason === '…'` 就是同一个判据的第二份。
  const affordance = workAffordance(card, task);
  const gesture = affordance ? splitGestureLabel(affordance.label) : null;
  // 一个按钮、一条路由：`interject` 不在这里（它要有话可说），所以两种动作都收。
  const canContinue =
    (affordance?.action === 'continue' || affordance?.action === 'retry') && Boolean(onContinue);
  // 「停止」的判定同样来自 lib（`cardStopAffordance`）：这里只把回调接上。
  const stop = cardStopAffordance(card, task);
  const canStop = Boolean(stop && onStop);
  // The named failure (D146) is shown as text, not only in the badge's tooltip: a provider quota / rate-limit
  // message has to be readable at a glance, and 「运行未产出结果」 is exactly what this line replaces.
  const failureText =
    !subagent && card.status === 'failed' && (task?.failureReason ?? '') !== '' ? (task?.error ?? '').trim() : '';

  const accentBar =
    card.status === 'failed'
      ? 'border-l-[3px] border-l-rose-500'
      : card.status === 'timeout'
        ? 'border-l-[3px] border-l-amber-500'
        : card.status === 'completed'
          ? 'border-l-[3px] border-l-emerald-500'
          : card.status === 'running' || card.status === 'queued'
            ? 'border-l-[3px] border-l-sky-500'
            : 'border-l-[3px] border-l-[var(--border-strong)]';

  return (
    <>
      <div className="my-2 pl-11 flex justify-start max-w-full min-w-0" data-work-card="">
      <div className={`border border-[var(--border-subtle)] ${accentBar} bg-[var(--bg-elevated)] shadow-xs overflow-hidden max-w-xl max-w-full min-w-0 rounded-[var(--radius-lg)] w-full transition-[border-color,box-shadow] duration-200`}>
        <div className="p-3">
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <div className="flex items-center gap-1.5 min-w-0">
              {subagent ? (
                <span className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--text-primary)] truncate">
                  <Bot className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                  <span>{t('ws.work.subagentTag')}</span>
                </span>
              ) : (
                <>
                  <span className="text-[11px] font-medium text-[var(--text-muted)] flex-shrink-0">{lead}</span>
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--text-primary)] truncate">
                    {peerName ? (
                      <>
                        {peerIsExternal ? (
                          <Globe className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                        ) : (
                          <BotAvatarIcon avatar={peerBot?.avatar} name={peerName} size="xs" />
                        )}
                        <span>{peerName}</span>
                      </>
                    ) : (
                      <span>{t('ws.work.unnamed')}</span>
                    )}
                  </span>
                </>
              )}
            </div>
            {/* 不知道状态就不画徽标（D189）：以前这里落到 StatusBadge 的 `?? running`，凭空一个「进行中」。 */}
            {card.status ? <StatusBadge status={card.status} hint={task?.error || undefined} /> : null}
          </div>

          <div className="text-xs font-medium text-[var(--text-primary)] truncate mb-1">
            {onOpenCard ? (
              <button
                type="button"
                onClick={onOpenCard}
                data-work-open=""
                title={t('ws.work.openTitle')}
                className="max-w-full truncate text-left hover:text-[var(--text-secondary)] transition-colors cursor-pointer"
              >
                {card.title}
              </button>
            ) : (
              card.title
            )}
          </div>
          {hasRuntimeMeta ? (
            <div className="flex items-center flex-wrap gap-x-2.5 gap-y-1 mb-1 min-w-0 text-[11px] text-[var(--text-muted)]">
              {modelLabel && runtimeMeta?.model ? (
                <span
                  data-testid="work-card-model-badge"
                  title={`${runtimeMeta.model.provider}/${runtimeMeta.model.modelId}`}
                  className="text-[var(--text-secondary)] inline-flex items-center gap-1 min-w-0 max-w-[180px]"
                >
                  <Cpu className="w-3 h-3 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                  <span className="truncate">{modelLabel}</span>
                </span>
              ) : null}
              {runtimeMeta?.thinkingLevel ? (
                <span
                  data-testid="work-card-thinking-badge"
                  title={t('ws.work.thinkingTitle', { level: getThinkingLabel(runtimeMeta.thinkingLevel) })}
                  className="text-[var(--text-secondary)] inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                >
                  <Sparkles className="w-3 h-3 text-[var(--accent-brand)] shrink-0" aria-hidden="true" />
                  <span>{formatThinkingLabel(runtimeMeta.thinkingLevel)}</span>
                </span>
              ) : null}
              {contextView ? (
                <span
                  data-testid="work-card-context-badge"
                  title={contextView.title}
                  className={`inline-flex items-center gap-1 whitespace-nowrap tabular-nums shrink-0 ${workContextBadgeToneClass(contextView.tone)}`}
                >
                  <Gauge className="w-3 h-3 shrink-0" aria-hidden="true" />
                  <span>{contextView.label}</span>
                </span>
              ) : null}
            </div>
          ) : null}
          {/* 最新一条是**单行预览**：走行内模式（段落不隔块），`line-clamp-2` 才能按行数截；内容里的 markdown
              照样渲染，不再把 `**` / 反引号原样喷在折叠卡上。 */}
          {card.latest ? (
            <div className="mb-1 text-[11px] text-[var(--text-secondary)] line-clamp-2">
              <InlineMarkdown text={card.latest} inline />
            </div>
          ) : null}
          {failureText ? (
            <p className="text-[11px] text-rose-600 dark:text-rose-400 line-clamp-3 break-words mb-1" data-work-failure="">
              {failureText}
            </p>
          ) : null}

          <div className="flex items-center justify-between gap-2 flex-wrap text-[11px] text-[var(--text-muted)]">
            <div className="flex items-center gap-1.5 min-w-0">
              <button
                type="button"
                onClick={onToggle}
                aria-expanded={expanded}
                className="flex items-center gap-0.5 hover:text-[var(--text-primary)] transition-colors cursor-pointer select-none"
              >
                <ChevronDown
                  className={`w-3 h-3 transition-transform duration-150 ${expanded ? 'rotate-0' : '-rotate-90'}`}
                />
                <span>{expanded ? t('ws.work.collapse') : t('ws.work.recordsCount', { count: card.stages.length })}</span>
              </button>
              {elapsedLabel ? (
                <span data-testid="work-card-elapsed" className="tabular-nums whitespace-nowrap">
                  · {elapsedLabel}
                </span>
              ) : null}
            </div>

            <span className="flex items-center gap-1.5 min-w-0">
              {showId ? <span className="truncate text-[var(--text-muted)] font-mono">#{card.taskId}</span> : null}
              {canContinue ? (
                <button
                  type="button"
                  onClick={onContinue}
                  disabled={continuePending}
                  data-work-continue=""
                  title={
                    continueError ||
                    (affordance?.action === 'retry'
                      ? t('ws.work.retryTooltip')
                      : t('ws.work.continueTooltip'))
                  }
                  className="px-2 py-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer flex-shrink-0 disabled:opacity-50 disabled:cursor-default"
                >
                  {continuePending ? (
                    affordance?.action === 'retry' ? t('ws.work.retrying') : t('ws.work.continuing')
                  ) : (
                    <>
                      {gesture?.verb}
                      {gesture?.rest ? <span className="text-[var(--text-muted)]">{gesture.rest}</span> : null}
                    </>
                  )}
                </button>
              ) : null}
              {canStop ? (
                <button
                  type="button"
                  onClick={onStop}
                  disabled={stopPending}
                  data-work-stop=""
                  title={stopError || t('ws.work.stopTooltip')}
                  className="px-2 py-0.5 rounded-full border border-rose-300/60 dark:border-rose-700/60 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/20 transition-colors cursor-pointer flex-shrink-0 disabled:opacity-50 disabled:cursor-default"
                >
                  {stopPending ? t('ws.work.stopping') : stop?.label}
                </button>
              ) : null}
              {onOpenDetail ? (
                <button
                  type="button"
                  onClick={onOpenDetail}
                  className="text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors cursor-pointer flex-shrink-0"
                >
                  {t('ws.work.openDetail')}
                </button>
              ) : null}
            </span>
          </div>
          {continueError && canContinue ? (
            <p role="alert" className="mt-1 text-[11px] text-rose-600 dark:text-rose-400 break-words">
              {continueError}
            </p>
          ) : null}
          {stopError && canStop ? (
            <p role="alert" data-work-stop-error="" className="mt-1 text-[11px] text-rose-600 dark:text-rose-400 break-words">
              {stopError}
            </p>
          ) : null}
        </div>

        {expanded && (
          <ol className="border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_60%,transparent)] divide-y divide-[var(--border-subtle)]">
            {card.stages.map((stage) => (
              <li key={stage.entryId} className="px-3 py-2" data-work-stage="">
                <div className="flex items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
                  <span className="font-medium text-[var(--text-secondary)]">{stage.label}</span>
                  {stage.truncated ? (
                    <span
                      className="rounded-[var(--radius-xs)] border border-[var(--border-subtle)] px-1 text-[10px] leading-[1.4] text-[var(--text-muted)]"
                      data-truncated=""
                    >
                      {t('ws.work.truncated')}
                    </span>
                  ) : null}
                  {clock(stage.at) ? <span className="tabular-nums">{clock(stage.at)}</span> : null}
                </div>
                {stage.text ? (
                  stage.kind === 'reply' ? (
                    <div className="mt-0.5 text-[var(--text-primary)]">
                      <MessageRenderer
                        content={stage.text}
                        allBots={allBots}
                        onSelectBot={onSelectBot}
                        showThinking={showThinking}
                      />
                    </div>
                  ) : (
                    <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)] line-clamp-6 break-words [overflow-wrap:anywhere] space-y-1">
                      <InlineMarkdown text={stage.text} />
                    </div>
                  )
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
      {/*
        决定卡挂在工作卡下面，**不进折叠**（交互稿 §3）：未回答的必须一直看得见，回答之后自己变成一行留痕。
        这里放在卡片容器外，所以它不会被「收起」藏掉。
      */}
      {card.decisions?.map((decision) => (
        <DecisionCard
          key={decision.progressId}
          decision={decision}
          onAnswer={onAnswerDecision}
          pending={decisionPending?.[decision.progressId] ?? false}
          notice={decisionNotices?.[decision.progressId]}
          showId={showId}
        />
      ))}
    </>
  );
};

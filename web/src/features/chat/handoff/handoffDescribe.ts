import { AcpAgentStatus, BoardTask, BotConfig, ModelInfo, ModelRef, SubagentRun, ThinkingLevel } from '../../../types';
import { formatTokens } from '../../../components/ContextRing';
import { modelKey, modelLabel } from '../../../lib/modelIdentity';
import { formatShortDateTime, type MessageKey, t as translate } from '../../../lib/i18n';

export type HandoffTask = BoardTask;

/** 任务状态刷新间隔：只用来更新状态标签与执行条目。 */
export const POLL_INTERVAL_MS = 1500;

/** 任务已经不会再变的状态，到了这些就停轮询。 */
export const TERMINAL_STATUSES: BoardTask['status'][] = ['completed', 'failed', 'cancelled', 'timeout'];

const trimmed = (value?: string | null) => (value ?? '').trim();

const GENERIC_RUNNING_PROGRESS = new Set(['执行中', '后台执行中', '派发中']);

/**
 * 派发/建会话/等待接单这些词只说明「单子走到哪一步」，不是任务本身的进展。
 * 整句去掉流程词和标点后不剩任何内容，才判为占位；留下「文件」「测试」「第 3 轮」「你」等具体信息就照常显示。
 * 不枚举整句：后端把「开」换成「创建/准备/启动」，或改成「任务会话已创建，等待执行」，仍然能命中。
 * 内部旧称不进入前端字面量；后端若残留该词，会按保守口径照常显示，宁漏藏不误藏。
 */
const WORKFLOW_WORD =
  /(?:执行方|对方|任务|会话|后台|刚刚|正在|派发|下发|分发|分配|提交|转交|交给|创建|建立|准备|启动|初始化|执行|运行|处理|等待|接单|开始|确认|为你|给你|已|给|至|到|向|于|开|中|为|的|了|新|交)/gu;
const FLOW_MARKER =
  /(?:派发|下发|分发|分配|提交|转交|交给|开|创建|建立|准备|启动|初始化|执行|运行|处理|等待|接单|开始|确认)/;

function isWorkflowOnly(text: string): boolean {
  const rest = text
    .replace(WORKFLOW_WORD, '')
    .replace(/[\s，,。；;！!？?…·:：、\-—/]/gu, '');
  return rest === '' && FLOW_MARKER.test(text);
}

/**
 * 过滤掉没有信息量的通用运行态占位文案：空白、「执行中」这类状态词，以及派发阶段的流程占位
 * （「已派发，正在开任务会话」）。卡片与弹窗顶部已有「进行中」徽标，只有真正具体的进度才值得再占一行。
 */
export function meaningfulProgress(progress?: string | null): string {
  const text = trimmed(progress);
  if (!text || GENERIC_RUNNING_PROGRESS.has(text) || isWorkflowOnly(text)) return '';
  return text;
}

export function isSubagentId(id: string | undefined): boolean {
  return Boolean(id && id.startsWith('sa'));
}

/** The dialog reads a board task. A subagent row is mapped onto that shape so the same console opens. */
export function subagentAsTask(run: SubagentRun): HandoffTask {
  return {
    id: run.id,
    title: run.title,
    spec: run.spec,
    priority: 'normal',
    status: run.status,
    fromBotId: run.botId,
    fromConversationId: run.parentConversationId,
    toBotId: run.botId,
    conversationId: run.parentConversationId,
    taskConversationId: run.subagentConversationId ?? undefined,
    runtimeTaskId: run.runtimeTaskId,
    depth: 1,
    progress: run.progress,
    result: run.result,
    ...(run.specChars !== undefined ? { specChars: run.specChars } : {}),
    ...(run.resultChars !== undefined ? { resultChars: run.resultChars } : {}),
    error: run.error,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    completedAt: run.completedAt,
    startedAt: run.startedAt,
    turns: run.turns,
    cost: run.cost,
    ...(run.model ? { model: run.model } : {}),
    ...(run.thinkingLevel ? { thinkingLevel: run.thinkingLevel } : {}),
    ...(run.contextTokens !== undefined ? { contextTokens: run.contextTokens } : {}),
    ...(run.contextWindow !== undefined ? { contextWindow: run.contextWindow } : {}),
  };
}

function matchCatalogModel(
  model: ModelRef | undefined,
  availableModels: readonly ModelInfo[],
): ModelInfo | undefined {
  if (!model) return undefined;
  const targetKey = modelKey({ provider: model.provider, id: model.modelId });
  return (
    availableModels.find((entry) => modelKey(entry) === targetKey) ??
    availableModels.find((entry) => entry.id === model.modelId)
  );
}

/** 从模型目录或 ACP 探测缓存里解析执行模型的展示名，未命中时退回 `modelId`。 */
export function resolveWorkModelLabel(
  model: ModelRef | undefined,
  availableModels: readonly ModelInfo[],
  acpAgents?: readonly AcpAgentStatus[],
): string {
  if (!model) return '';
  if (model.provider.startsWith('acp:') && acpAgents && acpAgents.length > 0) {
    const agentId = model.provider.slice(4);
    const agent = acpAgents.find((a) => a.id === agentId);
    const choice = agent?.models.find((m) => m.id === model.modelId);
    if (choice) return choice.name || choice.id;
  }
  const matched = matchCatalogModel(model, availableModels);
  return matched ? modelLabel(matched) : model.modelId;
}

export const resolveSubagentModelLabel = resolveWorkModelLabel;

/** 解析上下文窗口上限（优先记录值，其次回落模型目录）。 */
export function resolveWorkContextWindow(
  model: ModelRef | undefined,
  explicitWindow: number | undefined,
  availableModels: readonly ModelInfo[],
): number | undefined {
  if (typeof explicitWindow === 'number' && Number.isFinite(explicitWindow) && explicitWindow > 0) {
    return Math.round(explicitWindow);
  }
  const matched = matchCatalogModel(model, availableModels);
  if (
    matched &&
    typeof matched.contextWindow === 'number' &&
    Number.isFinite(matched.contextWindow) &&
    matched.contextWindow > 0
  ) {
    return Math.round(matched.contextWindow);
  }
  return undefined;
}

export interface WorkContextView {
  label: string;
  title: string;
  tone: 'neutral' | 'warn' | 'danger';
}

/** 格式化分身或任务执行上下文用量；0 或未知时返回 `null`。 */
export function formatWorkContext(
  contextTokens: number | undefined,
  contextWindow: number | undefined,
): WorkContextView | null {
  if (typeof contextTokens !== 'number' || !Number.isFinite(contextTokens) || contextTokens <= 0) {
    return null;
  }
  const tokensText = formatTokens(contextTokens);
  if (typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0) {
    const windowText = formatTokens(contextWindow);
    const ratio = contextTokens / contextWindow;
    const percent = Math.round(ratio * 100);
    const tone: WorkContextView['tone'] = ratio > 0.85 ? 'danger' : ratio >= 0.6 ? 'warn' : 'neutral';
    return {
      label: `${tokensText} / ${windowText}`,
      title: translate('chat.handoff.contextUsedRatio', { tokens: tokensText, window: windowText, pct: percent }),
      tone,
    };
  }
  return {
    label: tokensText,
    title: translate('chat.handoff.contextUsed', { pct: `${tokensText} tokens` }),
    tone: 'neutral',
  };
}

/** 一份运行时元数据快照：模型、思考等级、上下文用量。既可以来自**这张卡自己**的持久化快照，也可以来自会话实时值。 */
export interface WorkRuntimeMeta {
  model?: ModelRef;
  thinkingLevel?: ThinkingLevel;
  contextTokens?: number;
  contextWindow?: number;
}

/**
 * 这张卡此刻该显示哪一份运行时元数据（模型 / 思考等级 / 上下文用量）。
 *
 * - **运行中**（`isActive`）：会话实时值优先 —— 这一轮正在跑，会话当前值就是这一轮的值；缺失时才退回开单落下的快照。
 * - **终态**：**只认这张卡自己的快照**，缺失就当没有。
 *
 * 终态不许借会话当前值（#501）：共享会话会被后续轮次复用（继续分身沿用同一个会话），会话里的 live 值属于**后面那一轮**，
 * 借过来就会把后续轮次的用量 / 模型写在旧卡上。终态快照由服务端持久化（#500 的 runtime meta）负责补拉，不靠会话兜底。
 * 四个字段同一口径 —— 只给用量开口子，模型与窗口就会和用量错配（拿新轮的窗口去除旧轮的 tokens，比例照样是错的）。
 */
export function resolveWorkRuntimeMeta(
  snapshot: WorkRuntimeMeta | null | undefined,
  sessionRuntime: WorkRuntimeMeta | null | undefined,
  isActive: boolean,
): WorkRuntimeMeta {
  const live = isActive ? sessionRuntime : null;
  return {
    model: live?.model ?? snapshot?.model,
    thinkingLevel: live?.thinkingLevel ?? snapshot?.thinkingLevel,
    contextTokens: live?.contextTokens ?? snapshot?.contextTokens,
    contextWindow: live?.contextWindow ?? snapshot?.contextWindow,
  };
}

export function workContextBadgeToneClass(tone: WorkContextView['tone']): string {
  if (tone === 'danger') {
    return 'text-rose-700 dark:text-rose-300';
  }
  if (tone === 'warn') {
    return 'text-amber-700 dark:text-amber-300';
  }
  return 'text-[var(--text-muted)]';
}

/** 格式化时间戳 */
export const formatTime = (ts?: number): string => {
  if (!ts) return '';
  const date = new Date(ts);
  const now = new Date();
  const sameDay =
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear();
  return formatShortDateTime(date, sameDay);
};

/**
 * 工作台卡片（后台分身 / 跨 Bot 协作）底部那个时间：一律**绝对时间**（`formatTime`：今天 HH:mm / M月D日 HH:mm）。
 *
 * 为什么不用「刚刚 / N 分钟前」：卡片是长驻的，而运行中每来一次 progress 都会刷新 `updatedAt`，
 * 相对表述于是永远显示「刚刚」——既像坏了，也读不出这活是什么时候开的（2026-11 修）。
 *
 * 取哪个时间戳，看卡片此刻要回答的问题：
 * - 排队中 / 执行中 → `createdAt`（何时开始）：用 `updatedAt` 只会随进度抖动，读不出意义；
 * - 已归档 → `completedAt`（何时结束），缺失时退回 `updatedAt`（最后一次活动即收尾时刻）。
 *
 * 聊天消息时间线的「刚刚」是另一套语义（有 liveClock 驱动），不要改用这里。
 */
export function workCardTimeLabel(
  task: Pick<HandoffTask, 'status' | 'createdAt' | 'updatedAt' | 'completedAt'>,
): string {
  const active = task.status === 'running' || task.status === 'queued';
  const timestamp = active ? task.createdAt : task.completedAt || task.updatedAt || task.createdAt;
  return formatTime(timestamp || undefined);
}

/** 计算执行耗时 */
export const formatDuration = (start?: number, end?: number | null): string => {
  if (!start) return '';
  const finish = end || Date.now();
  const elapsedSec = Math.max(0, Math.floor((finish - start) / 1000));
  if (elapsedSec < 60) return translate('chat.handoff.durSecs', { s: elapsedSec });
  const minutes = Math.floor(elapsedSec / 60);
  const remainingSec = elapsedSec % 60;
  return translate('chat.handoff.durMinSecs', { m: minutes, s: remainingSec });
};

const TERMINAL_STATUS_SET = new Set<string>(TERMINAL_STATUSES);

function validWorkTs(value?: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * 把毫秒时长收成分钟级中文（「不到 1 分钟」/「8 分钟」/「1 小时 8 分钟」/「2 天 3 小时」）。
 * 给任务卡的进行中刷新用：不落到秒，避免每秒闪动。
 */
export function formatWorkDurationParts(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return translate('chat.handoff.underMinute');
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return translate('chat.handoff.elapsedMins', { m: totalMin });
  const hours = Math.floor(totalMin / 60);
  const minutes = totalMin % 60;
  if (hours < 24) {
    return minutes === 0
      ? translate('chat.handoff.elapsedHours', { h: hours })
      : translate('chat.handoff.elapsedHourMins', { h: hours, m: minutes });
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours === 0
    ? translate('chat.handoff.elapsedDays', { d: days })
    : translate('chat.handoff.elapsedDayHours', { d: days, h: remHours });
}

export interface WorkElapsedInput {
  status?: string;
  createdAt?: number | null;
  /** 本轮实际开始跑的墙钟起点；进行中与终态耗时优先用它，缺了再退 `createdAt`。 */
  startedAt?: number | null;
  updatedAt?: number | null;
  completedAt?: number | null;
  now?: number;
}

export interface WorkTimestamps {
  start: number | null;
  end: number | null;
  active: boolean;
  ended: boolean;
}

/**
 * 耗时口径的起点 / 终点（与检查器卡片 `workCardTimeLabel` 不是同一套：那边 active 仍用 `createdAt`，不要改）。
 *
 * - 排队中：「已等待」从 `createdAt` 起算。
 * - 进行中与终态：从 `startedAt` 起算，缺了再退 `createdAt`（旧行可能没写起点）。
 * - 终态终点：`completedAt`，缺失时退回 `updatedAt`。
 */
export function resolveWorkTimestamps(input: Pick<WorkElapsedInput, 'status' | 'createdAt' | 'startedAt' | 'updatedAt' | 'completedAt'>): WorkTimestamps {
  const status = input.status ?? '';
  const active = status === 'running' || status === 'queued';
  const ended = TERMINAL_STATUS_SET.has(status);
  const createdAt = validWorkTs(input.createdAt);
  const startedAt = validWorkTs(input.startedAt);
  const start = status === 'queued' ? createdAt : (startedAt ?? createdAt);
  const end = ended ? validWorkTs(input.completedAt) ?? validWorkTs(input.updatedAt) : null;
  return { start, end, active, ended };
}

/**
 * 聊天工作卡 / 详情头上的耗时文案。
 *
 * - 进行中：`已进行 8 分钟`；排队中：`已等待 8 分钟`。不满 1 分钟写「不到 1 分钟」，不写「0 分钟」。
 * - 已结束（工作卡）：`耗时 12 分钟 · 今天 14:32`（结束时间用 `completedAt`，缺失时退回 `updatedAt`）。
 *   详情弹窗头部终态不再显示这条，改由结论卡用 `formatDuration` 展示分秒。
 * - 没有可靠起点（缺起点 / 非正数，或进行中起点在未来）→ 空串，不胡编。
 * - 已结束但算不出时长（缺起点，或终点早于起点）：至少显示完成时刻 `completedAt`；再没有才退回起点绝对时间。
 * - 状态未知 → 只显示起点的绝对时间。
 */

function formatVerbDuration(
  subminKey: MessageKey,
  partsKey: MessageKey,
  ms: number,
): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return translate(subminKey);
  return translate(partsKey, { parts: formatWorkDurationParts(ms) });
}

export function formatWorkElapsedLabel(input: WorkElapsedInput): string {
  const { start, end, active, ended } = resolveWorkTimestamps(input);
  const now = input.now ?? Date.now();

  if (active) {
    if (start === null || start > now) return '';
    return input.status === 'queued'
      ? formatVerbDuration('chat.handoff.verbWaitingSubmin', 'chat.handoff.verbWaiting', now - start)
      : formatVerbDuration('chat.handoff.verbRunningSubmin', 'chat.handoff.verbRunning', now - start);
  }

  if (ended) {
    // 缺起点时算不出时长，至少还要显示完成时刻；有起点但终点缺失或早于起点，沿用起点绝对时间。
    if (start === null) return formatTime(validWorkTs(input.completedAt) ?? undefined);
    if (end === null || end < start) return formatTime(start);
    const duration = formatVerbDuration('chat.handoff.verbDurationSubmin', 'chat.handoff.verbDuration', end - start);
    const endedAt = formatTime(end);
    return endedAt ? `${duration} · ${endedAt}` : duration;
  }

  return start !== null ? formatTime(start) : '';
}

/** 看板行优先（排队用 `createdAt`，进行中/终态用 `startedAt` ?? `createdAt`），否则用阶段里最早的一条时间（时间线卡还没有看板行时的兜底）。 */
export function resolveWorkElapsedStart(
  row?: { status?: string; createdAt?: number | null; startedAt?: number | null } | null,
  stageTimes?: readonly number[],
): number | undefined {
  const fromRow = resolveWorkTimestamps({
    status: row?.status,
    createdAt: row?.createdAt,
    startedAt: row?.startedAt,
  }).start;
  if (fromRow !== null) return fromRow;
  let earliest = 0;
  for (const at of stageTimes ?? []) {
    if (typeof at === 'number' && Number.isFinite(at) && at > 0 && (earliest === 0 || at < earliest)) {
      earliest = at;
    }
  }
  return earliest > 0 ? earliest : undefined;
}

/** 解析执行主体 Bot 与显示名 */
export function resolveExecutor(
  current: BoardTask | null,
  fromBot: BotConfig | null,
  toBot: BotConfig | null,
  allBots: BotConfig[],
): { executorBot: BotConfig | null | undefined; executorName: string } {
  const executorBot =
    allBots.find((b) => b.id === current?.toBotId) ||
    toBot ||
    allBots.find((b) => b.id === current?.fromBotId) ||
    fromBot;
  const executorName = executorBot?.name || current?.toBotId || current?.fromBotId || translate('chat.live.agentFallback');
  return { executorBot, executorName };
}

/** 构造供过程组头 / `LiveBubble` 展示的执行者信息（分身显式附带「分身」后缀以免与主对话混淆）。 */
export function resolveExecutorDisplayBot(
  executorBot: BotConfig | null | undefined,
  executorName: string,
  subagent: boolean,
): BotConfig {
  const name = subagent ? `${executorName}${translate('chat.handoff.subagentSuffix')}` : executorName;
  if (executorBot) {
    return executorBot.name === name ? executorBot : { ...executorBot, name };
  }
  return {
    id: 'executor',
    name,
    title: '',
    avatar: { color: 'emerald' },
    createdAt: 0,
    updatedAt: 0,
  };
}

/**
 * 历史辅助函数兼容保留（对外导出，保持旧引用稳健不破裂）
 */
export interface HandoffHeadline {
  mode: 'cross' | 'one' | 'record';
  title: string;
  origin: string | null;
  status: string;
}

const HEADLINE_STATUS_KEY: Record<string, MessageKey> = {
  completed: 'chat.handoff.statusCompleted',
  running: 'chat.handoff.statusRunning',
  queued: 'chat.handoff.statusQueued',
  failed: 'chat.handoff.statusFailed',
  cancelled: 'chat.handoff.statusCancelled',
  timeout: 'chat.handoff.statusTimeout',
};

export function describeHandoff(
  task: { status: BoardTask['status']; conversationId?: string | null },
  names: { from?: string | null; to?: string | null },
): HandoffHeadline {
  const from = trimmed(names.from);
  const to = trimmed(names.to);
  const status = task.status;
  const targetName = to || from || translate('chat.handoff.roundSubLabel');

  return {
    mode: 'record',
    title: `${targetName}${translate('chat.handoff.roundTitleSuffix')}`,
    origin: null,
    status: Object.prototype.hasOwnProperty.call(HEADLINE_STATUS_KEY, status) ? translate(HEADLINE_STATUS_KEY[status]) : status,
  };
}

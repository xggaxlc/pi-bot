import { BoardTask, BotConfig, ModelInfo, ModelRef, SubagentRun, ThinkingLevel } from '../../../types';
import { formatTokens } from '../../../components/ContextRing';
import { modelKey, modelLabel } from '../../../lib/modelIdentity';

export type HandoffTask = BoardTask;

/** 任务状态刷新间隔：只用来更新状态标签与执行条目。 */
export const POLL_INTERVAL_MS = 1500;

/** 任务已经不会再变的状态，到了这些就停轮询。 */
export const TERMINAL_STATUSES: BoardTask['status'][] = ['completed', 'failed', 'cancelled', 'timeout'];

const trimmed = (value?: string | null) => (value ?? '').trim();

const GENERIC_RUNNING_PROGRESS = new Set(['执行中', '后台执行中']);

/**
 * 过滤掉没有信息量的通用运行态占位文案（「执行中」「后台执行中」与空白）。
 * 卡片与弹窗顶部已有「进行中」徽标，只有真正具体的进度文案才值得再占一行。
 */
export function meaningfulProgress(progress?: string | null): string {
  const text = trimmed(progress);
  if (!text || GENERIC_RUNNING_PROGRESS.has(text)) return '';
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
    error: run.error,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    completedAt: run.completedAt,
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

/** 从模型目录里解析执行模型的展示名，未命中目录时退回 `modelId`。 */
export function resolveWorkModelLabel(model: ModelRef | undefined, availableModels: readonly ModelInfo[]): string {
  if (!model) return '';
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
      title: `上下文已用 ${tokensText} / ${windowText}（${percent}%）`,
      tone,
    };
  }
  return {
    label: tokensText,
    title: `上下文已用 ${tokensText} tokens`,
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
    return 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/25';
  }
  if (tone === 'warn') {
    return 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25';
  }
  return 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border-[var(--border-subtle)]';
}

/** 格式化时间戳 */
export const formatTime = (ts?: number): string => {
  if (!ts) return '';
  const date = new Date(ts);
  const now = new Date();
  const hours = date.getHours().toString().padStart(2, '0');
  const minutes = date.getMinutes().toString().padStart(2, '0');
  const sameDay =
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear();
  return sameDay ? `今天 ${hours}:${minutes}` : `${date.getMonth() + 1}月${date.getDate()}日 ${hours}:${minutes}`;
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
  if (elapsedSec < 60) return `${elapsedSec}秒`;
  const minutes = Math.floor(elapsedSec / 60);
  const remainingSec = elapsedSec % 60;
  return `${minutes}分${remainingSec}秒`;
};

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
  const executorName = executorBot?.name || current?.toBotId || current?.fromBotId || '智能体';
  return { executorBot, executorName };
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

const HEADLINE_STATUS_LABEL: Record<string, string> = {
  completed: '已完成',
  running: '执行中',
  queued: '排队中',
  failed: '执行失败',
  cancelled: '已中止',
  timeout: '执行超时',
};

export function describeHandoff(
  task: { status: BoardTask['status']; conversationId?: string | null },
  names: { from?: string | null; to?: string | null },
): HandoffHeadline {
  const from = trimmed(names.from);
  const to = trimmed(names.to);
  const status = task.status;
  const targetName = to || from || '任务执行';

  return {
    mode: 'record',
    title: `${targetName} · 任务执行`,
    origin: null,
    status: Object.prototype.hasOwnProperty.call(HEADLINE_STATUS_LABEL, status) ? HEADLINE_STATUS_LABEL[status] : status,
  };
}

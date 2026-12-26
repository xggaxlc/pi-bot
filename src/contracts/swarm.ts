/**
 * Swarm 协作房间共享契约（前后端共用，零服务端运行时依赖）。
 */

export type SwarmStatus = 'active' | 'paused' | 'closing' | 'completed' | 'cancelled';

export type SwarmMemberRole = 'worker' | 'verifier';

export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed';

export type SwarmMemberActivityKind =
  | 'thinking'
  | 'reading'
  | 'editing'
  | 'testing'
  | 'command'
  | 'messaging';

/** 成员实时动作（纯内存派生，不落库；label 仅限读写文件的文件名）。 */
export interface SwarmMemberActivity {
  kind: SwarmMemberActivityKind;
  label?: string;
  at: number;
}

export type SwarmVerdict = 'pass' | 'fail';

export type SwarmReviewState = 'rejected' | 'pending_review' | 'passed';

/** Server-computed review summary for a member (derived from ALL messages, never frontend slice). */
export interface SwarmMemberReviewSummary {
  state?: SwarmReviewState;
  rejectCount: number;
  /** Per-verifier (lowercased author name) fail verdict counts targeting this worker. */
  rejectCountByVerifier?: Record<string, number>;
  /** Latest brief seq that cleared a prior `passed` state to start a new review round. */
  lastResetSeq?: number;
  lastVerdictSeq?: number;
  lastVerdictBy?: string;
  /** For verifier members: structured verdict counts authored by this verifier. */
  passCount?: number;
  failCount?: number;
}

export type SwarmMessageKind =
  | 'brief'
  | 'update'
  | 'question'
  | 'handoff'
  | 'verdict'
  | 'model_switch'
  | 'user_note'
  | 'system';

export type SwarmWakeStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export type SwarmOverviewGroupStatus = 'pending' | 'in_progress' | 'done' | 'blocked';

export interface SwarmOverviewGroup {
  id: string;
  title: string;
  status: SwarmOverviewGroupStatus;
  members?: string[];
  note?: string;
}

export interface SwarmOverview {
  summary?: string;
  /** 收口时记录的最终结论（仅在 closeSwarm 传入 summary 时写入；不覆盖运行中 overview.summary）。 */
  closeSummary?: string;
  groups: SwarmOverviewGroup[];
  updatedAt: number;
}

export interface SwarmMemberCounts {
  total: number;
  working: number;
  waiting: number;
  stopped: number;
  killed: number;
}

export interface SwarmMemberView {
  swarmId: string;
  name: string;
  botId: string;
  conversationId: string;
  role: SwarmMemberRole;
  state: SwarmMemberState;
  modelProvider?: string;
  modelId?: string;
  thinkingLevel?: string;
  /** 非空 = 该成员是外部 ACP 智能体成员（如 antigravity / codex / codebuddy）；空/缺省 = 原生模型成员。 */
  acpAgentId?: string;
  forkedFrom?: string;
  /** 拉起该成员的父成员名（空串 = 由主对话协调者拉起）。 */
  parentName?: string;
  /** 成员层级：1 = 顶层 worker（协调者直属），2 = 二级 worker，以此类推。 */
  depth?: number;
  /** 成员当前负责内容的短说明（从最新 brief/handoff 派生，不落库；约 40 字内）。 */
  summary?: string;
  /** 成员此刻正在执行的动作（纯内存派生，不落库；非 working 或 swarm 非 active 时省略）。 */
  activity?: SwarmMemberActivity;
  /** 服务端内存中记录的最近一次流式/工具动静时间（ms，不落库；重启后无记录时省略）。 */
  lastActivityAt?: number;
  /** 该 working 成员当前是否有工具正在运行/待执行（纯内存派生，不落库）。 */
  hasActiveTool?: boolean;
  /** 服务端从全部消息板记录算出的检查状态（不依赖前端分页）。 */
  review?: SwarmMemberReviewSummary;
  lastDeliveredSeq: number;
  lastReadSeq: number;
  activeWakeId?: string;
  wakeCount: number;
  error: string;
  createdAt: number;
  updatedAt: number;
  killedAt?: number;
}

export interface SwarmMessageView {
  swarmId: string;
  seq: number;
  author: string;
  kind: SwarmMessageKind;
  verdict?: SwarmVerdict;
  reviewed?: string[];
  mentions: string[];
  replyToSeq?: number;
  urgent: boolean;
  body: string;
  createdAt: number;
}

export interface SwarmView {
  id: string;
  botId: string;
  coordinatorConversationId: string;
  /** 协调者独立工作会话（非空才输出；空 = 尚未启用/回退主对话）。 */
  coordinatorWorkConversationId?: string;
  /** 协调者运行摘要（由 swarm_wakes 派生；旧数据/无唤醒时可缺省）。 */
  coordinatorStatus?: 'idle' | 'working' | 'failed';
  coordinatorLastError?: string;
  coordinatorWakeCount?: number;
  coordinatorLastDeliveredSeq?: number;
  /** 协调者实际使用的 ACP 智能体 id（仅 ACP Bot 时非空）。 */
  coordinatorAcpAgentId?: string;
  /** 协调者实际使用的模型 provider（未指定由引擎决定时省略）。 */
  coordinatorModelProvider?: string;
  /** 协调者实际使用的模型 id（未指定由引擎决定时省略）。 */
  coordinatorModelId?: string;
  /** 协调者 ACP 模型绑定显示名（可选）。 */
  coordinatorModelName?: string;
  /** 协调者实际使用的思考等级（未指定由引擎决定时省略）。 */
  coordinatorThinkingLevel?: string;
  /** 协调者最近一次流式/工具动静时间（ms，纯内存，仅 active 且 working 时输出）。 */
  coordinatorLastActivityAt?: number;
  /** 协调者当前是否有工具正在运行（纯内存，仅 active 且 working 时输出）。 */
  coordinatorHasActiveTool?: boolean;
  /** 该 Swarm 累计被退回次数（各 worker 退回次数之和；为 0 时省略）。 */
  totalRejectCount?: number;
  /** 该 Swarm 当前未回答的决定卡总数（含 `swarm:` 自动暂停卡与 `swcoord:` 协调者决定卡；为 0 或终态时省略）。 */
  openDecisionCount?: number;
  title: string;
  goal: string;
  envId: string;
  /** 可选的工作目录锚点（复用 `swarms.repo_path` 存储，空串时省略）。 */
  workDir?: string;
  status: SwarmStatus;
  pauseReason: string;
  maxMembers: number;
  maxConcurrent: number;
  maxBoardMessages: number;
  botMessageCount: number;
  maxAutoWakes: number;
  autoWakeCount: number;
  /** 最大成员分裂层级：1 = 仅协调者 → worker，2 = 协调者 → worker → worker2。 */
  maxDepth?: number;
  /** 单个成员最多直接拉起的存活下级数量。 */
  maxChildrenPerMember?: number;
  deadlineAt?: number;
  boardSeq: number;
  overview?: SwarmOverview;
  memberCounts: SwarmMemberCounts;
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
}

export interface SwarmDetailView extends SwarmView {
  members: SwarmMemberView[];
  /** Server clock timestamp (ms) when this detail view was built, for clock-skew-safe idle durations. */
  serverNow?: number;
}

export interface SwarmListCounts {
  total: number;
  active: number;
  archived: number;
}

export interface SwarmListResponse {
  swarms: SwarmView[];
  nextCursor: string | null;
  counts: SwarmListCounts;
}

/** `app.swarm-card` entry 的 `data` 形状：主对话里的 Swarm 锚点卡片。 */
export interface SwarmCardEntryData {
  swarmId: string;
  botId: string;
  title: string;
  goal: string;
  at: number;
}

/** `app.swarm-wake` entry 的 `data` 形状：协调者 / 成员会话收到的板面增量唤醒摘要。 */
export interface SwarmWakeEntryData {
  swarmId: string;
  fromSeq: number;
  toSeq: number;
  count: number;
  authors: string[];
  preview: string;
  at: number;
}

export type SwarmNoticeEvent = 'paused' | 'closed' | 'coordinator_failed' | 'stalled';

/** `app.note` entry 的 `data.swarmNotice` 形状：主对话里的 Swarm 关键节点通知（收口/暂停/协调者失败）。 */
export interface SwarmNoticeEntryData {
  swarmId: string;
  event: SwarmNoticeEvent;
  outcome?: 'completed' | 'cancelled';
  pauseReason?: string;
  summary?: string;
  hasWorkSession?: boolean;
  at?: number;
}

export type SwarmEventPayload = {
  botId: string;
  conversationId: string;
  swarmId: string;
  kind: 'updated' | 'member' | 'message';
  swarm: SwarmView;
  member?: SwarmMemberView;
  message?: SwarmMessageView;
  /** Server clock timestamp (ms) when this event was emitted. */
  serverNow?: number;
};

/** 成员短说明（`swarm add` 的 `title`）推荐上限字数。 */
export const MAX_MEMBER_TITLE_CHARS = 40;

/** 成员实时动作 `label`（仅文件名，不含目录）上限字数。 */
export const MAX_MEMBER_ACTIVITY_LABEL_CHARS = 64;

/** 净化单行内联 Swarm 文本（去 CR/LF/NUL/Unicode 行分隔符并限长），防提示词或摘要注入换行。 */
export function sanitizeSwarmInlineText(raw: string | undefined, maxChars = 200): string {
  const cleaned = (raw ?? '').replace(/[\r\n\v\f\0\u0085\u2028\u2029]+/g, ' ').trim();
  if (!cleaned) return '';
  const chars = Array.from(cleaned);
  return (chars.length > maxChars ? chars.slice(0, maxChars).join('') : cleaned).trim();
}

/** 净化 Swarm 工作目录锚点（读写两端共用）：去除换行与控制分隔符并限长 512 字符。 */
export function sanitizeSwarmWorkDir(raw: string | undefined): string {
  return sanitizeSwarmInlineText(raw, 512);
}

/**
 * 按 Swarm 终态归一化 `overview.groups`（纯函数，不修改入参；非终态或无分组时原样返回）：
 * - `completed`：所有非 `done` 分组（`pending` / `in_progress` / `blocked` / 其它历史值）置为 `done`。
 * - `cancelled`：仅将 `in_progress` 退回 `pending`（保留 `blocked` / `pending` / `done`）。
 */
export function normalizeSwarmOverviewForStatus(
  status: SwarmStatus,
  overview: SwarmOverview | undefined,
): SwarmOverview | undefined {
  if (!overview || !Array.isArray(overview.groups) || overview.groups.length === 0) return overview;
  if (status !== 'completed' && status !== 'cancelled') return overview;
  let changed = false;
  const groups = overview.groups.map((group) => {
    if (status === 'completed') {
      if (group.status === 'done') return group;
      changed = true;
      return { ...group, status: 'done' as const };
    }
    if (group.status === 'in_progress') {
      changed = true;
      return { ...group, status: 'pending' as const };
    }
    return group;
  });
  return changed ? { ...overview, groups } : overview;
}

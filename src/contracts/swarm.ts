/**
 * Swarm 协作房间共享契约（前后端共用，零服务端运行时依赖）。
 */

export type SwarmStatus = 'active' | 'paused' | 'closing' | 'completed' | 'cancelled';

export type SwarmMemberRole = 'worker' | 'verifier';

export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed';

export type SwarmWorkspaceMode = 'inherit' | 'worktree';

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
  workspaceMode: SwarmWorkspaceMode;
  workspacePath: string;
  workspaceBranch: string;
  baseCommit: string;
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
  title: string;
  goal: string;
  envId: string;
  repoPath: string;
  status: SwarmStatus;
  pauseReason: string;
  maxMembers: number;
  maxConcurrent: number;
  maxBoardMessages: number;
  botMessageCount: number;
  maxAutoWakes: number;
  autoWakeCount: number;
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

export interface SwarmMemberWorktreeStatus {
  memberName: string;
  workspacePath: string;
  workspaceBranch: string;
  baseCommit: string;
  exists: boolean;
  dirty: boolean;
  dirtyFiles: string[];
  ahead: number;
  error?: string;
}

export interface SwarmEventPayload {
  botId: string;
  conversationId: string;
  swarmId: string;
  kind: 'updated' | 'member' | 'message';
  swarm: SwarmView;
  member?: SwarmMemberView;
  message?: SwarmMessageView;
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

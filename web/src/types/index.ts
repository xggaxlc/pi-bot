export type BotShape = 'squircle' | 'hexagon' | 'circle' | 'cloud' | 'triangle' | 'star';
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ApprovalMode = 'default' | 'off';
export type SendMode = 'steer' | 'followUp' | 'interrupt';

export interface CompactionPolicy {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
  backgroundTokens: number;
}

export interface BotAvatar {
  shape: BotShape;
  color: string;
}

export interface ModelRef {
  provider: string;
  modelId: string;
}

export interface BotConfig {
  id: string;
  name: string;
  title: string;
  avatar: BotAvatar;
  model?: ModelRef;
  thinkingLevel?: ThinkingLevel;
  team?: string | null;
  group?: string | null;
  workspace?: string | null;
  plugins?: Record<string, unknown>;
  security?: Record<string, unknown>;
  /** `off` skips approval prompts. Unset means follow the security policy. */
  approvalMode?: ApprovalMode;
  concurrency?: number;
  maxDepth?: number;
  createdAt: number;
  updatedAt: number;
  template?: string;
  hidden?: boolean;
}

export interface BotGroup {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

export interface TeamConfig {
  id: string;
  name: string;
  lead: string;
  members: string[];
  workspace?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceConfig {
  id: string;
  name: string;
  path: string;
  description: string;
  createdAt: number;
}

export interface ThreadMeta {
  conversationId: string;
  botId: string;
  teamId: string | null;
  kind: 'dm' | 'task' | 'group';
  taskId: string | null;
  title: string;
  depth: number;
  userMemory: string;
  botMemory: string;
  teamMemory: string;
  createdAt: number;
  archived?: boolean;
}

export interface ThreadAttachment {
  name: string;
  kind: 'image' | 'text';
  url: string;
}

export interface ThreadEntry {
  id: string;
  conversationId: string;
  /** 原始 entry kind：`app.chat` / `app.bot-message` / `pi.reset` …；压缩摘要折行记为 `app.compaction`。 */
  kind: string;
  /**
   * Structured entries: bot-to-bot messages, task cards, context resets and compaction summaries come with
   * their own role instead of being re-parsed from text. `divider` + `kind === 'app.compaction'` is the
   * collapsible compaction summary line.
   */
  role: 'user' | 'assistant' | 'tool' | 'note' | 'system' | 'bot-message' | 'task-card' | 'divider';
  text: string;
  toolName?: string;
  ts: number;
  taskId?: string;
  /** `app.bot-message`: sending / receiving bot id. */
  from?: string;
  to?: string;
  /** `app.bot-message`: 'request' = a task hand-off, 'reply' = the executor's result coming back. */
  direction?: 'request' | 'reply';
  /** `app.task-card`: the task status at the time the card was written. */
  status?: string;
  attachments?: ThreadAttachment[];
}

export interface QueuedSubmission {
  id: string;
  text: string;
  mode: 'steer' | 'followUp';
  /**
   * 来源：`user` 用户在输入框打的、`bot` Bot 间消息（request/reply）、`system` 其它系统写入。
   * 可选以兼容没有该字段的旧快照；缺失时按 `user` 处理。
   * 只有 `user` 项可以被编辑 / 干预 / 取消。
   */
  origin?: 'user' | 'bot' | 'system';
  /** `origin === 'bot'` 时的发送方 botId。 */
  from?: string;
  /** 随该条消息一起发出的附件；仅图片带 url（可直接用于 <img src>）。 */
  attachments?: ThreadAttachment[];
}

export interface LiveStateView {
  conversationId: string;
  running: boolean;
  partial: string;
  failure?: string;
  tools: { callId: string; name: string; status: string; output?: string }[];
  queue?: QueuedSubmission[];
  /** 本次 run 已用的工具轮数，每 run 重置为 0；未运行或未上报时缺省。 */
  turns?: number;
  /** 会话的工具轮次上限；缺省表示无上限。 */
  maxTurns?: number;
  /** 最近一次模型响应的 prompt token 数（input + cacheRead + cacheWrite）≈ 当前上下文已用。 */
  contextTokens?: number;
  /** 该会话模型的上下文窗口；目录不认识该模型时缺省。 */
  contextWindow?: number;
  /** 正在跑的压缩任务；`trigger` 说明为什么压：`threshold` / `overflow` / `manual`。 */
  compactions?: Array<{
    id?: string;
    trigger: 'manual' | 'threshold' | 'overflow' | string;
    blocking?: boolean;
    attempt?: number;
    retryAt?: number;
    error?: string;
  }>;
  /** 最近一次失败的压缩（成功一次后清除），用来解释重试。 */
  compactionFailure?: { id?: string; trigger: string; error: string } | null;
}

export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout';

export interface TeamTask {
  id: string;
  title: string;
  spec: string;
  priority: 'low' | 'normal' | 'high';
  status: TaskStatus;
  fromBotId: string;
  fromConversationId: string;
  toBotId: string;
  teamId: string | null;
  conversationId: string | null;
  runtimeTaskId: string | null;
  depth: number;
  progress: string;
  result: string;
  error: string;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  turns?: number;
  cost?: number;
}

export interface ApprovalRequest {
  id: string;
  botId: string;
  tool: string;
  args: Record<string, unknown>;
  capability: string;
  reason: string;
  status: 'pending' | 'allowed' | 'denied';
  createdAt: number;
}

/** 设置注册表的一项，与 `src/domain/settings.ts` 的 SETTINGS 同形（服务端返回的 `schema`）。 */
export interface SettingSpec {
  key: string;
  /** `context`（上下文）、`limits`（运行限制）…；前端按它分组渲染。 */
  group: string;
  label: string;
  hint?: string;
  type: 'int' | 'boolean' | 'string' | 'enum';
  /** 显示单位：`k` 表示输入框显示千 token，存储仍是原始 token。 */
  unit?: 'k' | 'min' | 'count' | '';
  default: number | boolean | string;
  overridable: boolean;
  min?: number;
  max?: number;
  /** `type === 'enum'` 时的可选值。 */
  options?: Array<{ value: string; label: string }>;
}

/** `GET /api/settings` / `PUT /api/settings` 的响应。 */
export interface SettingsPayload {
  schema: SettingSpec[];
  values: Record<string, number | boolean | string>;
  sources: Record<string, 'default' | 'global'>;
  /** 按模型覆盖的压缩阈值，key 是 `<provider>/<modelId>`，值是 token 数。 */
  modelCompaction: Record<string, number>;
}

export interface BootstrapData {
  bots: BotConfig[];
  teams: TeamConfig[];
  groups: BotGroup[];
  workspaces: WorkspaceConfig[];
  templates: Array<{
    id: string;
    name: string;
    title: string;
    description: string;
    avatar: BotAvatar;
    builtin: boolean;
  }>;
  teamTemplates: unknown[];
  models: Array<{
    id: string;
    name: string;
    provider: string;
    reasoning?: boolean;
    contextWindow?: number;
  }>;
  defaultModel: ModelRef;
  plugins: Record<string, unknown>;
  security: Record<string, unknown>;
  securityPresets: Record<string, unknown>;
  settings?: { compaction: CompactionPolicy };
  statuses: Record<string, string>;
  limits: Record<string, unknown>;
}

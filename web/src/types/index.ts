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
  shape?: BotShape;
  icon?: string;
  color: string;
}

export interface ModelRef {
  provider: string;
  modelId: string;
}

/** One catalog entry, as `GET /api/models` (and `bootstrap.models`) returns it. */
export interface ModelInfo {
  id: string;
  name: string;
  provider: string;
  reasoning?: boolean;
  input?: ('text' | 'image')[];
  contextWindow?: number;
  /**
   * Thinking levels this model really accepts, in the server's order. Required: `GET /api/models` always
   * sends it (DECISIONS D30) — the picker shows exactly this list and never invents one.
   */
  thinkingLevels: ThinkingLevel[];
}

export interface BotConfig {
  id: string;
  name: string;
  title: string;
  avatar: BotAvatar;
  model?: ModelRef;
  /**
   * 备用模型（R-14 / G-8）：主模型服务不可用时新会话改用它。存的是模型引用字符串 —— `<provider>/<modelId>`，
   * 形如 `home/opencode-go/deepseek-v4.1-flash`。缺省 = 不启用（`bot.yaml` 里没有这个键）。
   */
  fallbackModel?: string;
  thinkingLevel?: ThinkingLevel;
  group?: string | null;
  workspace?: string | null;
  plugins?: Record<string, unknown>;
  security?: Record<string, unknown>;
  /** `off` skips approval prompts. Unset means follow the security policy. */
  approvalMode?: ApprovalMode;
  overrides?: Record<string, unknown>;
  // 并发上限已经收进设置层（`runtime.concurrency`，Bot 可覆盖）；老 bot.yaml 里的 `concurrency:` 读到即忽略（D24）。
  maxDepth?: number;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
  hidden?: boolean;
}

export interface BotGroup {
  id: string;
  name: string;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ThreadAttachment {
  name: string;
  kind: 'image' | 'text' | 'file';
  url: string;
  /** 字节数（`send_file` 写入；用户上传的历史条目没有）。只用于显示可读大小。 */
  bytes?: number;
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
  role:
    | 'user'
    | 'assistant'
    | 'tool'
    | 'note'
    | 'system'
    | 'bot-message'
    | 'task-card'
    | 'scheduled-report'
    | 'divider'
    | 'bot-file'
    | 'work-progress';
  text: string;
  toolName?: string;
  /**
   * `tool` only: 这是两个 Bot 之间的派单（`assign_task`）。**由服务端写**（`src/runtime/live-view.ts` 是唯一的工具名对照），
   * 前端只读这个字段，不再自己比对 `toolName`（W-w，07-spec-web-batch2 §3 第 4 条）。缺省 = false。
   */
  isDispatch?: boolean;
  /** Wall-clock ms, or `0` when the entry carries no time (old data, harness-written entries). Display only. */
  ts: number;
  /**
   * Ordering key: `Number(entry.id)`, allocated from a strictly increasing counter, so it survives a
   * restart where `ts` does not. Merge and sort transcripts by `seq`, never by `ts`.
   */
  seq: number;
  /**
   * `app.compaction` only: the `seq` of the first entry the compaction kept. The summary is appended at the
   * tail, so the UI draws it at this key instead — see `lib/entryOrder.ts` and D39.
   */
  anchorSeq?: number;
  taskId?: string;
  /**
   * `tool` only: the tool result's own verdict (`isError`). The only failure signal the UI may use — a missing
   * board row means `tasks` has not caught up yet, which is a race, not a failure (D44).
   */
  failed?: boolean;
  /** `tool` / `app.scheduled-report`: dispatched task or schedule title, from structured fields (never parsed from text). */
  title?: string;
  /** `app.bot-message`: sending / receiving bot id. */
  from?: string;
  to?: string;
  /**
   * `app.bot-message`: which way the message goes. `'reply' = the executor's result coming back; `'request' = a
   * message *to* this bot — a hand-off **or** a plain `send_message`. Whether it creates work is `handoff` (D189).
   */
  direction?: 'request' | 'reply';
  /**
   * `app.bot-message` only: this request is a **hand-off** — it names the work it creates (`data.taskId`).
   * Written by the server; a plain `send_message` has no flag and must never become a work card (D189).
   */
  handoff?: boolean;
  /**
   * `app.bot-message` only: a platform notice rather than a message between two bots.
   *
   * `'worker-round'` = a historical 「后台回合结束」 wake-up. `'subagent-done'` = a private subagent posting its
   * result back to the parent (D131). Classify on this field, never on the text prefix (D123).
   */
  notice?: 'worker-round' | 'subagent-done';
  /** How a worker-round or a subagent run ended. */
  roundStatus?: 'done' | 'unanswered' | 'cancelled';
  /** `app.task-card` / `app.scheduled-report`: status at write time or run outcome. */
  status?: string;
  /** `app.task-card`: `outbound` on the delegator, `inbound` on the executor. */
  cardDirection?: 'inbound' | 'outbound';
  /** `app.task-card`: `delivered` marks the executor's completion card. */
  phase?: string;
  /** `app.task-card`: short conclusion on a delivery card. */
  summary?: string;
  /** `app.scheduled-report`: structured metadata for scheduled task completion notifications. */
  scheduleId?: string;
  runId?: string;
  scheduleSummary?: string;
  trigger?: 'scheduled' | 'manual';
  /**
   * `app.scheduled-report`: 这次**实际怎么送的** —— `card` 只送到聊天，`wake` 送到聊天后又叫醒了 Bot 跟进，
   * `if_needed`（D220，有问题才通知）这次有问题，所以送到聊天并叫醒了 Bot。
   * 缺省 = 这次写入时还没有直投（旧 entry），不渲染送达那一行，也不给跟进按钮。
   */
  deliver?: 'card' | 'wake' | 'if_needed';
  /**
   * `app.scheduled-report`: 计划触发时间（手动触发是开始时间）。缺省用 `ts`。
   * 卡片标题的时间用它，按计划时区显示；不要在正文里写「今天 / 明天」（服务器时区不可靠）。
   */
  runAt?: number;
  workerConversationId?: string;
  error?: string;
  attachments?: ThreadAttachment[];
  /**
   * `work-progress` only: 这项工作（工单 id / 分身 `sa…` / 定时运行 id，主会话里的决定是 `dm:<会话 id>`）。
   * 聚合键：有 `workId` 时优先用它，否则退回 `taskId`（07-web 交互稿 §1.1）。
   */
  workId?: string;
  /**
   * `work-progress` only: 这条进展是什么。缺省 = 写入方存了一个本版本不认识的 kind，
   * 当作普通 procgress 行展示，不丢。
   */
  progressKind?: 'progress' | 'result' | 'decision' | 'blocked' | 'plan_change';
  /** `work-progress` + `decision`：2–4 个选项（id 已由平台补齐，最多一个推荐）。 */
  options?: Array<{ id: string; label: string; recommended?: boolean }>;
  /** `work-progress` + `decision`：平台另加「其他…」，恒为 true。 */
  allowCustom?: boolean;
  /** `work-progress` + `decision`：已回答时的留痕（投影字段，不在 entry 里）。 */
  answeredWith?: { optionId?: string; text?: string; at: number };
  /** `work-progress` + `decision`：不能再答的原因。缺省 = 还能答。 */
  closedReason?: 'stopped' | 'failed' | 'timeout' | 'superseded';
  /**
   * `assistant` only：模型返回的结构化思考（pi-ai `type: 'thinking'` block，按出现顺序拼接）。
   * 与 `text` 分开传输，不与正文混淆；`redacted` 的 block 已被后端跳过，签名也不下发。
   */
  thinking?: string;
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
  /**
   * 本次流式回复的结构化思考（与 `ThreadEntry.thinking` 同一条提取规则）；正文还没开始时靠它显示思考卡片。
   * 无思考或未运行时为空/缺省。
   */
  partialThinking?: string;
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

/**
 * 开发者视图的「本轮提示词」（T-i / R-18）：服务端从转录里读回的、最近一轮实际发给模型的正文。
 *
 * 前端**只显示**这一个字段，不拼、不裁、不修饰 —— 逐字对拍靠的就是这一条（`test/prompt-preview.test.ts`）。
 */
export interface PromptPreviewView {
  conversationId: string;
  /** 空态：`no-round` = 这个会话还没有跑过任何一轮；`unavailable` = 会话不可读。此时 `text` 缺省。 */
  empty?: 'no-round' | 'unavailable';
  /** 那一轮发给模型的正文（原样）。 */
  text?: string;
  /** 那一轮的时间（ms）；`0` = 记录里没有时间。 */
  at: number;
  /** 那一轮在会话里的 entry 序号（严格递增）。 */
  seq?: number;
  /** 谁发起的：用户 / 另一个 Bot / 平台注入。 */
  origin?: 'user' | 'bot' | 'system';
}

export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout';

export interface BoardTask {
  id: string;
  title: string;
  spec: string;
  priority: 'low' | 'normal' | 'high';
  status: TaskStatus;
  fromBotId: string;
  fromConversationId: string;
  toBotId: string;
  conversationId: string | null;
  /** The work-order session. Empty until `open` creates it. */
  taskConversationId?: string;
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
  /**
   * 为什么这一轮没有交付（D146）。`'turn_limit'` = 撞上工具轮次上限（可「继续」）；`'provider_error'` = 供应商拒绝
   * 了这一轮（限流 / 配额 / 配置错），原文在 `error` 里；`'unknown'` = 其它原因的失败。
   *
   * 看板行的状态仍是 `failed`，能续的只有 `turn_limit`（规格 §4：不加 `turn_exhausted` 状态）。
   * 空串 = 这一行不是失败结算（完成 / 超时 / 取消）。
   */
  failureReason?: string;
  /** 这个工单被「继续」过几次（D146）。0 = 没撞过上限；每开一轮 +1，也是那一轮回执的 request id 后缀。 */
  resumeRound?: number;
}

/** One private subagent (`GET /api/subagents`). Not a board task. */
export interface SubagentRun {
  id: string;
  botId: string;
  parentConversationId: string;
  subagentConversationId: string | null;
  runtimeTaskId: string | null;
  title: string;
  spec: string;
  status: TaskStatus;
  progress: string;
  result: string;
  error: string;
  turns?: number;
  cost?: number;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface ApprovalRequest {
  id: string;
  botId: string;
  tool: string;
  args: Record<string, unknown>;
  capability: string;
  reason: string;
  /**
   * `expired` 是服务端也会返回的终态（600 秒超时没人处理，`approvals.ts` 的超时分支），旧类型漏了它。
   * 界面只显示 `pending`，这里补全只是为了类型不骗人。
   */
  status: 'pending' | 'allowed' | 'denied' | 'expired';
  createdAt: number;
}

export type SettingValue = number | boolean | string;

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
  default: SettingValue;
  overridable: boolean;
  min?: number;
  max?: number;
  /** `type === 'enum'` 时的可选值。 */
  options?: Array<{ value: string; label: string }>;
}

/** `GET /api/settings` / `PUT /api/settings` 的响应。 */
export interface SettingsPayload {
  schema: SettingSpec[];
  values: Record<string, SettingValue>;
  defaults?: Record<string, SettingValue>;
  sources: Record<string, 'default' | 'global'>;
  /** 按模型覆盖的压缩阈值，key 是 `<provider>/<modelId>`，值是 token 数。 */
  modelCompaction: Record<string, number>;
}

/** `GET /api/uploads/usage`：`bots/<id>/uploads` 的只读占用统（D116）。 */
export interface UploadsUsagePayload {
  bots: Array<{ botId: string; files: number; bytes: number }>;
  totalFiles: number;
  totalBytes: number;
  quotaMb: number;
  quotaBytes: number;
  retentionDays: number;
  /** 回收站（P-e 后半 / D180）：从 `uploads/` 移出来、还没物理删的文件数与字节数。 */
  trashFiles: number;
  trashBytes: number;
  /** 回收站留多少天（到期才物理删）。 */
  trashRetentionDays: number;
}

/** `GET /api/system/backup`（G-5 / D152）：最近一次每日备份。`at` 是最后一次**成功**的时间。 */
export interface BackupStatusPayload {
  at: number | null;
  ok: boolean | null;
  attemptAt: number | null;
  includesUploads: boolean | null;
  note: string | null;
  retention: { keep: number; keepDays: number };
}

/** `GET /api/trash` 的一行。**没有绝对路径**：只有目录名、Bot id 和删除时间。 */
export interface TrashEntryPayload {
  dirname: string;
  botId: string;
  deletedAt: number;
  /** 这个 id 又被占了：不能恢复，前端直接禁用按钮。 */
  idTaken: boolean;
}

export interface TrashPayload {
  entries: TrashEntryPayload[];
  retentionDays: number;
}

/** `GET /api/bots/:id/settings` / `PUT /api/bots/:id/settings` 的响应。 */export interface BotSettingsPayload {
  schema: SettingSpec[];
  values: Record<string, SettingValue>;
  overrides: Record<string, number | boolean | string>;
  defaults?: Record<string, number | boolean | string>;
  sources: Record<string, 'default' | 'global' | 'bot'>;
}
/**
 * A bot template as the API lists it (`GET /api/templates` / `bootstrap.templates`).
 */
export interface BotTemplateSummary {
  id: string;
  name: string;
  title: string;
  description: string;
  avatar: BotAvatar;
}

/**
 * Full template detail as returned by `GET /api/templates/:id` and saved via `PUT`.
 */
export interface BotTemplateDetail extends BotTemplateSummary {
  thinkingLevel?: ThinkingLevel;
  plugins?: Record<string, unknown>;
  security?: Record<string, unknown>;
  soul: string;
}

export type ScheduleKind = 'cron' | 'every' | 'at';
/**
 * `skipped` = 这一档**没有跑**（上一次还在跑 / 停机太久不补跑），不是失败。它没有卡片、没有通知，
 * 只留一行历史，所以运行记录里要单独一个词（`lib/scheduleRun.ts` 的 `skipReasonLabel`）。
 */
export type ScheduledRunStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timeout'
  | 'skipped';

export interface ScheduledTask {
  id: string;
  botId: string;
  title: string;
  prompt: string;
  kind: ScheduleKind;
  cronExpr: string;
  everyMs: number | null;
  atMs: number | null;
  timezone: string;
  scheduleSummary: string;
  enabled: boolean;
  deleteAfterRun: boolean;
  /**
   * 跑完的结果怎么送（D220 三档）：`if_needed` 有问题才通知（新建计划默认），`wake` 写完卡片再叫醒 Bot 让它跟进，
   * `card` 只写一张卡片。已有计划不迁移。读到不认识的值按 `wake` 处理。
   */
  deliver: 'card' | 'wake' | 'if_needed';
  runningRunId: string | null;
  runtimeTaskId: string | null;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: ScheduledRunStatus | null;
  lastResult: string;
  lastError: string;
  runCount: number;
  consecutiveFailures: number;
  createdBy: 'user' | 'bot';
  createdAt: number;
  updatedAt: number;
}

export interface ScheduledTaskRun {
  id: string;
  scheduleId: string;
  botId: string;
  trigger: 'scheduled' | 'manual';
  status: ScheduledRunStatus;
  /**
   * 「这一档本该跑的时间」= 被认领的那个 `next_run_at`，手动触发为 null。
   * 和 `startedAt` 不是一回事（停机补跑会晚很多），运行记录里优先显示它。旧行没有这个字段。
   */
  scheduledAt?: number | null;
  /** `skipped` 才有：`overlap`（上一次还在跑）/ `restart-miss`（停机超过宽限期，不补跑）。 */
  skipReason?: string | null;
  /** 叫醒 Bot 的时间（`deliver: 'wake'` / `'if_needed'` 且真的发出去过）；null = 没有叫醒过。 */
  wokenAt?: number | null;
  /** D220：巡检用 `routine_complete` 收尾时说的「要不要找人」。缺席 = 没调收尾工具。 */
  notify?: boolean;
  /** D220：本该通知，但上一次叫醒的跟进（这个 run id）还在进行，所以只记了执行记录。 */
  followUpSuppressedBy?: string;
  workerConversationId: string | null;
  runtimeTaskId: string | null;
  startedAt: number;
  completedAt: number | null;
  turns?: number;
  cost?: number;
  result: string;
  error: string;
  notifiedAt: number | null;
}

export interface BootstrapData {
  version?: string;
  bots: BotConfig[];
  groups: BotGroup[];
  templates: BotTemplateSummary[];
  models: ModelInfo[];
  settings?: {
    compaction?: CompactionPolicy;
    values?: Record<string, SettingValue>;
  };
  statuses: Record<string, string>;
  schedules?: ScheduledTask[];
  defaultTimezone?: string;
}

/** `GET /api/skills/:botId` 里的一条技能。`hidden` 只在索引里隐藏，仍可按名读取。 */
export interface SkillEntry {
  name: string;
  description: string;
  /** D219：`bot` 私有 > `shared` 实例共享（{data-dir}/skills）> `agents`（~/.agents/skills，只读）。 */
  source: 'bot' | 'shared' | 'agents';
  hidden: boolean;
  /** 技能目录绝对路径（点击复制）。 */
  dir: string;
  /** frontmatter `origin`：`skill_save` 写的 `bot:<id>`，手写的技能没有。只展示，不进提示词索引。 */
  origin?: string;
  /** frontmatter `updated`：最后一次保存日期 `YYYY-MM-DD`。 */
  updated?: string;
  /** 私有项：覆盖了同名的共享技能。 */
  overridesShared?: boolean;
  /** 共享项：被哪个更高优先级的同名技能覆盖。 */
  overriddenBy?: string;
  /** 与 `overriddenBy` 同时出现：盖住它的是本 Bot 的私有技能（`bot`），还是实例共享技能盖住了 ~/.agents 那份（`shared`）。 */
  overriddenBySource?: 'bot' | 'shared';
}

/** `GET /api/skills/:botId`：两个来源一次给全，两处 UI 各取一半。 */
export interface SkillCatalog {
  botId: string;
  private: SkillEntry[];
  shared: SkillEntry[];
  counts: { private: number; shared: number; indexVisible: number };
  /** 三个来源的根目录（D219），用于展示与复制（即使某个来源为空也能显示路径）。 */
  roots: { private: string; shared: string; agents: string };
}

/** `GET /api/threads/:cid/topics` 里的一段（两次 `pi.reset` 之间）。`id` 是段首 entry id。 */
export interface Topic {
  /** 段首 entry id：`pi.reset` 那条，最老一段是它扫到的最旧 entry。可直接当 `?around=` 用。 */
  id: string;
  /** 从 1 开始，按时间正序（1 = 最老）。 */
  index: number;
  /** 段内最早一条的时间；老数据没有时间戳时为 null（不要编造）。 */
  startedAt: number | null;
  entryCount: number;
  /** 段内第一条非空文本（优先用户消息）的摘要。 */
  preview: string;
  isCurrent: boolean;
}

export interface TopicsPayload {
  topics: Topic[];
  /** 扫描到上限就停了：更早的话题没列出来。 */
  truncated: boolean;
}

/** `GET /api/threads/:cid/entries`：`entries` 恒按时间正序；`nextCursor` 往旧，`prevCursor` 往新。 */
export interface HistoryPage {
  entries: ThreadEntry[];
  nextCursor: string | null;
  prevCursor: string | null;
}

export type Capability =
  | 'fs.read.inside'
  | 'fs.read.outside'
  | 'fs.write.inside'
  | 'fs.write.outside'
  | 'shell'
  | 'shell.dangerous'
  | 'network'
  | 'bot.message'
  | 'memory.write.user'
  | 'platform.write'
  | 'skill.promote';

export type Decision = 'allow' | 'ask' | 'deny';
export type SecurityPreset = 'strict' | 'standard' | 'open';

export interface SecurityPolicy {
  preset: SecurityPreset;
}

export interface SecurityPayload {
  policy: SecurityPolicy;
  effective: {
    preset: SecurityPreset;
    rules: Record<Capability, Decision>;
    dangerousPatterns: string[];
  };
  presets: Record<SecurityPreset, Record<Capability, Decision>>;
}

export interface ProviderSummaryModel {
  id: string;
  name: string;
  contextWindow?: number;
  reasoning?: boolean;
  input?: ('text' | 'image')[];
  thinkingLevels?: string[];
  thinkingLevelMap?: Record<string, string | null>;
}

export interface ProviderSummary {
  id: string;
  name: string;
  api?: string;
  baseUrl?: string;
  hasKey: boolean;
  apiKeyEnv?: string;
  apiKeyMask?: string;
  headers?: Record<string, string>;
  models: ProviderSummaryModel[];
}

export interface ProviderModelInput {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: ('text' | 'image')[];
  thinkingLevels?: string[];
  thinkingLevelMap?: Record<string, string | null>;
}

export interface ProviderInput {
  name?: string;
  api?: string;
  baseUrl?: string;
  apiKey?: string | null;
  headers?: Record<string, string>;
  models?: ProviderModelInput[];
  [key: string]: unknown;
}

export interface ProviderProbeResult {
  ok: boolean;
  status: number;
  error?: string;
}

export interface RemoteEnvironment {
  id: string;
  name: string;
  description?: string;
  host: string;
  port: number;
  user: string;
  cwd: string;
  hasIdentityFile: boolean;
  enabled: boolean;
  /** 人工核对并接受过的主机密钥记录（D138）；可靠性仍以服务端 known_hosts 为准 */
  hostKey?: EnvironmentHostKeyRecord;
}

/** 主机密钥指纹（sha256），用于给人核对的展示串 */
export interface HostKeyFingerprint {
  algorithm: string;
  fingerprint: string;
  bits?: number;
}

/** 人工核对并接受过的指纹记录（含接受时间） */
export interface EnvironmentHostKeyRecord {
  fingerprints: HostKeyFingerprint[];
  acceptedAt: string;
}

/** 未知主机：后端返回的“待人工确认”载荷（lines 要原样回传给接受接口） */
export interface EnvironmentHostKeyChallenge {
  fingerprints: HostKeyFingerprint[];
  lines: string[];
}

export interface RemoteEnvironmentInput {
  name: string;
  description?: string;
  host: string;
  port: number;
  user: string;
  cwd: string;
  identityFile?: string;
  enabled?: boolean;
}

export interface SshConfigHost {
  alias: string;
  host: string;
  port: number;
  user: string;
  identityFile?: string;
}

export interface SshConfigResponse {
  hosts: SshConfigHost[];
  defaultIdentityFile?: string;
}

export interface EnvironmentProbeResult {
  ok: boolean;
  platform?: string;
  arch?: string;
  home?: string;
  warnings?: string[];
  daemonInfo?: {
    version: string;
    pid: number;
    cwd: string;
  };
  error?: string;
  code?: string;
  /** code === 'host_key_unknown' 时才有：待核对的指纹与待接受的 known_hosts 行 */
  hostKey?: EnvironmentHostKeyChallenge;
}

export interface EnvironmentScanResult {
  lines: string[];
  fingerprints: string[];
}

export interface McpServerStatus {
  name: string;
  type: 'stdio' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  connected: boolean;
  error?: string;
  tools: Array<{ name: string; description?: string }>;
}

export interface McpServerInput {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface SystemVersionInfo {
  version: string;
  commit: string;
  nodeVersion: string;
  uptime: number;
  uptimeFormatted: string;
  dataDir: string;
  platform: string;
  arch: string;
  pid: number;
  port: number;
}

export interface UpdateCheckResult {
  currentVersion: string;
  currentCommit: string;
  currentCommitMessage?: string;
  latestVersion: string;
  latestCommit: string;
  latestCommitMessage?: string;
  hasUpdate: boolean;
  commitsBehind: number;
  changelog: string[];
  isGitRepo?: boolean;
  error?: string;
}

/** 一件会被升级重启打断的工作（`runUpgrade()` 的在途检查，P-h / D138）。 */
export interface UpgradeInFlightItem {
  /** 用户能操作的 id：工单 id、分身 run id、定时运行 id，或 harness 任务 id。 */
  id: string;
  type: 'task' | 'subagent' | 'schedule' | 'turn' | 'runtime';
  /** `type` 的中文名（任务 / 分身 / 定时运行 / 对话回合 / 运行时任务）。 */
  label: string;
  /** harness 状态：running / waiting / sleeping / pending / completing。 */
  status: string;
  botId: string | null;
  botName: string | null;
  title: string;
  createdAt: number | null;
}

export interface UpgradeResult {
  ok: boolean;
  message: string;
  version?: string;
  /** 被拒时的在途清单：`ok:false` + `inFlight.blocked:true`，清单可能被截到 20 条（`total` 是真实总数）。 */
  inFlight?: {
    blocked: boolean;
    total: number;
    items: UpgradeInFlightItem[];
    message: string;
  };
  /** 已经走过的步骤，`step` 是稳定 id（preflight / backup / pull / deps / typecheck / build / sync / restart / probe / rollback）。 */
  steps?: { step: string; ok: boolean; message: string }[];
  finished?: boolean;
  backup?: {
    dir: string;
    files: { target: string; file: string; bytes: number }[];
    removed: string[];
    kept: number;
  };
  rollback?: { attempted: boolean; ok: boolean; commit: string; restored: string[]; message: string };
}

/**
 * 一条「看板说在跑、但已经没人能推进」的行（G-31，`GET /api/system/stale-work`）。
 *
 * 它占着并发名额但永远不会有结果：判据是 harness 那边还能不能推进（见服务端 `src/runtime/stale-work.ts`），
 * `ageMs` 只是「多久没动过」，不是判据本身。
 */
export interface StaleWorkItem {
  kind: 'task' | 'subagent' | 'schedule';
  id: string;
  title: string;
  botId: string;
  botName: string | null;
  runtimeTaskId: string | null;
  /** 这张行最后一次看板写入的时刻。 */
  at: number;
  ageMs: number;
  status: 'running';
  /** `no_runtime_task` / `runtime_missing` / `runtime_blocked` / `sleep_overdue`。 */
  reason: string;
  /** 一句人话证据（为什么判它卡住）。 */
  detail: string;
  /** 怎么清（与回滚闸门同一句）。 */
  action: string;
}

/** `GET /api/system/stale-work` 的正文；`ok:false` 是「这次没查成」，不是「没有」。 */
export interface StaleWorkReport {
  ok: boolean;
  /** 这一轮的时钟；`null` = 进程刚起、还没扫过。 */
  checkedAt: number | null;
  minAgeMs: number;
  total: number;
  truncated: boolean;
  items: StaleWorkItem[];
  error?: string;
}





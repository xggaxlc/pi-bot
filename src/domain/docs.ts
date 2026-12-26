import type { JsonValue } from '@earendil-works/chord/json';
import { defineDoc } from '@earendil-works/pi-durable';
import type { ThinkingLevel } from './types.js';

/** Plain object alias satisfying `JsonObject` under strict mode (`ModelRef` is an `interface`). */
export type ThreadModelRef = { provider: string; modelId: string };

/** Document payloads must be plain JSON objects, so every one of them carries an index signature. */
interface JsonDoc {
  [key: string]: JsonValue;
}

/**
 * Identity of one conversation: whose thread it is, why it exists, and the memory snapshot frozen
 * when it was opened. Written for every conversation by `conversationCreated`, then refined by the
 * creator in the same commit.
 */
// Declared as a `type` (same pattern as pi-durable's `LiveState`) so `env?: string` satisfies `JsonObject` under strict mode.
export type ThreadDoc = {
  botId: string;
  kind: 'dm' | 'task' | 'group';
  taskId: string;
  title: string;
  depth: number;
  createdAt: number;
  archived: boolean;
  /**
   * When this thread's `pi.agent.instructions` were last rendered from the live sources, and the volatile facts they
   * were rendered from — the rendered peers / machines / MCP blocks (P-c / T-j, D168). `0` and `''` mean "never
   * frozen by this build", so `ensureAgentChange` re-freezes once (a doc written before the fields existed).
   *
   * Why a copy: those three sources change while the process runs (a bot is created, `environments.yaml` is edited, an
   * MCP server drops). Reading them on every run start rewrote the system prompt mid-conversation and broke the
   * provider's prefix cache. Only freeze points — thread create, reset, compaction, a saved bot change — read them.
   */
  frozenAt: number;
  frozenPeers: string;
  frozenRemote: string;
  /** 冻结点记录的已配置 MCP 服务摘要（可选，旧版文档无此键视为空串）。 */
  frozenMcp?: string;
  /** 冻结点记录的已启用外部 ACP 智能体摘要（可选，旧版文档缺省 `undefined` 时触发一次补冻）。 */
  frozenAcp?: string;
  /** 冻结点记录的已启用功能扩展摘要（可选，旧版文档无此键视为空串）。 */
  frozenExtensions?: string;
  /** ACP 直连智能体会话对应的外部 sessionId（可选）。 */
  acpSessionId?: string;
  /** 当前 ACP 会话已经收到的动态插件提示词段快照（按 section id 索引；版本保持 1）。 */
  acpPromptSnapshots?: Record<string, string>;
  /**
   * Which machine this conversation's tools run on (R-d, D169): an id from `environments.yaml`, or `''` to follow
   * the bot's `defaultEnv` (and then `local`). Set from the UI (W-r2), read at the next tool call — there is no tool
   * that switches it mid-turn.
   *
   * Optional on purpose, and version 1 stays version 1: `materializeDocumentValue` returns a stored value as it is,
   * so a document written before this field existed simply has no key and reads as `undefined` — the same "no
   * choice" an old `bot.yaml` means. Bumping the version would have made every existing conversation unreadable
   * (`checkRecordVersion` throws for `version < definition.version` without a `migrate`), for a field whose absence
   * already means the right thing. Measured on a real `runtime.db`, see D169.
   */
  env?: string;
  /**
   * Optional per-thread working directory override (e.g. a Swarm member bound to an isolated git worktree).
   * Version 1 stays version 1 (`undefined` = use the bot default cwd or remote environment cwd).
   */
  cwd?: string;
  /**
   * Optional per-thread model override (e.g. a subagent started with `spawn_subagent({ model })`).
   * Version 1 stays version 1 for existing docs (`undefined` = inherit the bot's own model).
   */
  model?: ThreadModelRef;
  /**
   * Optional display name recorded with an ACP model override (so the selected model can be found again when the
   * agent's id list shifts). Version 1 stays version 1 for existing docs (`undefined` = match by id only).
   */
  modelName?: string;
  /**
   * Optional per-thread thinking level override (e.g. a subagent started with `spawn_subagent({ thinkingLevel })`).
   * Version 1 stays version 1 for existing docs (`undefined` = inherit the bot's own thinking level).
   */
  thinkingLevel?: ThinkingLevel;
  /**
   * Optional direct parent member name for Swarm member sessions ('' = top-level member reporting to coordinator;
   * undefined = legacy / unknown, prompt tells the member to check swarm_status). Version 1 stays version 1.
   */
  parentName?: string;
  /**
   * Whether the dedicated Swarm coordinator cold-start kickoff context was successfully delivered
   * to this conversation (`true` only after a wake settles `done`). Version 1 stays version 1.
   */
  swarmKickoffDelivered?: boolean;
};

export const AppThread = defineDoc<ThreadDoc>({
  kind: 'app.thread',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'current',
  initial: () => ({
    botId: '',
    kind: 'dm',
    taskId: '',
    title: '',
    depth: 0,
    createdAt: 0,
    archived: false,
    frozenAt: 0,
    frozenPeers: '',
    frozenRemote: '',
    env: '',
  }),
  checkpointWhen: () => true,
});

/**
 * The frozen memory snapshot of one conversation (`app.memory.snapshot`). Taken when the thread is
 * created and refreshed on reset/compaction/manual refresh; memory written mid-run lands on disk
 * only, which keeps the system prompt stable so provider prompt caches keep hitting.
 */
export interface MemorySnapshotDoc extends JsonDoc {
  user: string;
  bot: string;
  takenAt: number;
}

export const AppMemory = defineDoc<MemorySnapshotDoc>({
  kind: 'app.memory.snapshot',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'current',
  initial: () => ({ user: '', bot: '', takenAt: 0 }),
  checkpointWhen: () => true,
});

/**
 * The frozen skills index of one conversation (`app.skills.snapshot`, K-f). It holds the **rendered** section
 * text, not the skill list: `skills` section returns it verbatim and never scans the skill directories, so the
 * prompt prefix stays byte-identical between two turns (that is what keeps the provider prompt cache hitting).
 *
 * Written in the same commit as `app.memory.snapshot` — when the thread is created (`ThreadService.applyThread`)
 * and when it is re-frozen (`refreshMemory`: reset, compaction, a settings/persona change, before a dispatch).
 * A skill added to the disk mid-conversation does not reach the prompt until one of those moments; `skill_list`
 * and `skill_read` stay live, so the model can still ask.
 */
export interface SkillsSnapshotDoc extends JsonDoc {
  /** The ready-to-render section text; `''` means this conversation has no skills section at all. */
  text: string;
  /** How many non-hidden skills it lists (0 with `text: ''`). */
  count: number;
  /** A **names-only** index (more than 30 visible skills, K-g) rather than name + clipped description. */
  namesOnly: boolean;
  /** When it was rendered. `0` = never frozen yet (a conversation from before K-f); kept as-is on a read failure. */
  takenAt: number;
}

export const AppSkills = defineDoc<SkillsSnapshotDoc>({
  kind: 'app.skills.snapshot',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'current',
  initial: () => ({ text: '', count: 0, namesOnly: false, takenAt: 0 }),
  checkpointWhen: () => true,
});

export interface ThreadIndexEntry extends JsonDoc {
  conversationId: string;
  botId: string;
  kind: 'dm' | 'task' | 'group';
  taskId: string;
  title: string;
  depth: number;
  createdAt: number;
  archived: boolean;
}

/** Index of every thread this process knows, so the UI can list them without scanning storage. */
export interface ThreadIndexDoc extends JsonDoc {
  threads: Record<string, ThreadIndexEntry>;
}

export const AppThreadIndex = defineDoc<ThreadIndexDoc>({
  kind: 'app.thread-index',
  version: 1,
  scope: 'session',
  initial: () => ({ threads: {} }),
  checkpointWhen: () => true,
});

export interface TodoItem extends JsonDoc {
  id: string;
  text: string;
  status: 'pending' | 'in_progress' | 'completed';
}

/** 留底里的一个附件引用（`ThreadAttachment` 的 JSON 形状；接口类型不满足 `JsonValue` 索引签名）。 */
export type QueueEditDraftAttachment = {
  name: string;
  kind: 'image' | 'video' | 'text' | 'file';
  url: string;
  bytes?: number;
};

export type QueueEditDraftReply = { entryId: string; preview: string };
export type QueueEditDraftAnchor = { leadingIds: string[]; trailingIds: string[] };

/**
 * 一条**已从队列撤出、正在输入框里编辑**的消息在服务端的留底（N1）。
 *
 * `begin-edit` 是「撤出 + 交给前端」的两步操作，只有乐观的前端状态没有账本：响应丢失、编辑中关页面、
 * 换设备时，消息已经从 `pi.inbox` 消失，而输入框里的文本/附件只活在那个页面里 —— 用户的消息就此永久丢失。
 * 所以撤出的同时把整条记录写进这份文档，保存 / 取消 / 明确放弃时再清掉：
 *
 * - `item` 是撤出时那条 inbox 项的原样快照（`content` / `entry` / `requestId`），用于**无损放回队列**
 *   （另一次 begin-edit 顶掉这份留底时走这条路，不能让后来的编辑把前一条消息吃掉）；
 * - `text` / `attachments` / `reply` / `anchor` 是「重新打开会话 → 回填输入框」要的东西；
 * - 附件在编辑期间靠 `queue-edit-draft.ts` 的 pin 排除在上传 GC 之外，否则一条被撤出的消息让文件变成
 *   谁也引用不到的孤儿，扫描一到就被回收。
 */
// 与 `ThreadDoc` 同理声明成 `type`：可选属性（`attachments?` 等）在 `interface ... extends JsonDoc`
// 下会被 `[key: string]: JsonValue` 的索引签名拒掉（`undefined` 不在 `JsonValue` 里）。
export type QueueEditDraftDoc = {
  /** 正在编辑的 submission id；`''` = 没有留底。 */
  submissionId: string;
  text: string;
  mode: 'steer' | 'followUp';
  /** 撤出时的附件引用，恢复时直接回填输入框。 */
  attachments?: QueueEditDraftAttachment[];
  reply?: QueueEditDraftReply;
  anchor: QueueEditDraftAnchor;
  /** 撤出时那条 inbox 项的原样快照，用来无损放回队列（见上面的说明）。 */
  item?: {
    content: JsonValue;
    entry?: { kind: string; data?: JsonValue };
  };
  /** 撤出时间，`0` = 没有留底。前端用它区分「同一条消息的两次编辑」。 */
  startedAt: number;
};

export const AppQueueEditDraft = defineDoc<QueueEditDraftDoc>({
  kind: 'app.queue-edit',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  // 草稿不属于任何一段话题：reset / 压缩之后仍然指向同一条待编辑消息。
  fork: 'current',
  initial: () => ({
    submissionId: '',
    text: '',
    mode: 'followUp',
    anchor: { leadingIds: [], trailingIds: [] },
    startedAt: 0,
  }),
  checkpointWhen: () => true,
});

/** Per-conversation todo list; state lives in the session, not in a file. */
export interface TodosDoc extends JsonDoc {
  items: TodoItem[];
}

export const AppTodos = defineDoc<TodosDoc>({
  kind: 'app.todos',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

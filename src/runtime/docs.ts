import type { JsonValue } from '@earendil-works/chord/json';
import { defineDoc } from '@earendil-works/pi-durable';
import type { ThinkingLevel } from '../domain/types.js';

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
  /**
   * Which machine this conversation's tools run on (R-d, D169): an id from `environments.yaml`, or `''` to follow
   * the bot's `defaultEnv` (and then `local`). Set from the UI (W-r2), read at the next tool call — there is no tool
   * that switches it mid-turn.
   *
   * Optional on purpose, and version 1 stays version 1: `materializeDocumentValue` returns a stored value as it is,
   * so a document written before this field existed simply has no key and reads as `undefined` — the same "no
   * choice" an old `bot.yaml` means. Bumping the version would have made every existing conversation unreadable
   * (`checkRecordVersion` throws for `version < definition.version` without a `migrate`), for a field whose absence
   * already means the right thing. Measured on a real `runtime.db`, see docs/decisions D169.
   */
  env?: string;
  /**
   * Optional per-thread model override (e.g. a subagent started with `spawn_subagent({ model })`).
   * Version 1 stays version 1 for existing docs (`undefined` = inherit the bot's own model).
   */
  model?: ThreadModelRef;
  /**
   * Optional per-thread thinking level override (e.g. a subagent started with `spawn_subagent({ thinkingLevel })`).
   * Version 1 stays version 1 for existing docs (`undefined` = inherit the bot's own thinking level).
   */
  thinkingLevel?: ThinkingLevel;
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

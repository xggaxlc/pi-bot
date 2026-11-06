/** Domain model: Bot, Team, Workspace, Thread, Task. Nothing here is a "project". */
import type { CompactionOverride } from './compaction.js';
import type { SecurityOverride } from './security.js';

/** `default` follows the security policy. `off` turns `ask` into `allow`; `deny` still blocks. */
export type ApprovalMode = 'default' | 'off';

export type BotShape = 'squircle' | 'hexagon' | 'circle' | 'cloud' | 'triangle' | 'star';

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface BotAvatar {
  shape: BotShape;
  color: string;
}

export interface ModelRef {
  provider: string;
  modelId: string;
}

/** Per-bot plugin override, applied on top of `data/plugins.json`. */
export interface PluginOverride {
  /** Plugin ids forced on for this bot, whatever the global scope says. */
  add?: string[];
  /** Plugin ids switched off for this bot. */
  remove?: string[];
  /** Per-plugin config overrides, merged over the global plugin config. */
  config?: Record<string, Record<string, unknown>>;
}

export interface BotConfig {
  id: string;
  name: string;
  title: string;
  avatar: BotAvatar;
  model?: ModelRef;
  thinkingLevel?: ThinkingLevel;
  /** At most one team. `null` for a standalone bot. */
  team?: string | null;
  /**
   * Sidebar folder. A group is only a name: it does not share memory or assign tasks.
   * `null` means the bot sits in no group.
   */
  group?: string | null;
  /** Default mount; when absent the bot's own `home/` is the cwd. */
  workspace?: string | null;
  plugins?: PluginOverride;
  security?: SecurityOverride;
  /**
   * `default` (or unset): ask when the security policy says ask.
   * `off`: do not ask; calls that would have asked are allowed. `deny` is unchanged.
   */
  approvalMode?: ApprovalMode;
  /** Unset fields inherit `data/settings.yaml`. */
  compaction?: CompactionOverride;
  /**
   * Bot-level settings overrides, layered over `<data>/settings.yaml` by `domain/settings.ts`.
   * Stored as written (nested groups or flat dotted keys), so no shape is lost on a round trip.
   */
  overrides?: Record<string, unknown>;
  /** Caps, falling back to `DEFAULTS`. */
  maxTurns?: number;
  concurrency?: number;
  maxDepth?: number;
  createdAt: number;
  updatedAt: number;
  /** Template this bot was created from, if any. */
  template?: string;
}

/** A named folder in the bot list. Membership lives on the bot (`BotConfig.group`). */
export interface BotGroup {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

export interface TeamConfig {
  id: string;
  name: string;
  /** The lead is the default conversation partner and the only one who assigns tasks. */
  lead: string;
  members: string[];
  workspace?: string | null;
  plugins?: PluginOverride;
  memoryProposals?: 'review' | 'auto';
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

export type ThreadKind = 'dm' | 'task' | 'group';

/** What one conversation is: whose it is, and why it exists. Stored in the `app.thread` document. */
export interface ThreadMeta {
  conversationId: string;
  botId: string;
  teamId: string | null;
  kind: ThreadKind;
  /** Team task this thread runs, for `kind: "task"`. */
  taskId: string | null;
  title: string;
  /** How deep in a delegation chain this thread sits: 0 for a DM. */
  depth: number;
  /** Memory snapshot frozen at thread creation (L1), so the system prompt stays stable. */
  userMemory: string;
  botMemory: string;
  teamMemory: string;
  createdAt: number;
  /** `true` once the thread was archived by the user; hidden from the default listing. */
  archived?: boolean;
}

export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout';

/** One unit of work a bot hands to another bot. */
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
  /** Conversation the task runs in, once the worker opened it. */
  conversationId: string | null;
  /** pi-durable task id of the worker state machine. */
  runtimeTaskId: string | null;
  depth: number;
  progress: string;
  result: string;
  error: string;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  /** Turns used and spend reported by the runtime, when known. */
  turns?: number;
  cost?: number;
}

export interface ModelInfo {
  id: string;
  name: string;
  provider: string;
  reasoning?: boolean;
  contextWindow?: number;
}

export const THINKING_LEVELS: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

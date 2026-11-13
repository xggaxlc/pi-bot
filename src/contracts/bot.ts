import type { SecurityOverride } from './settings.js';

/** `default` follows the security policy. `off` turns `ask` into `allow`; `deny` still blocks. */
export type ApprovalMode = 'default' | 'off';

export type BotShape = 'squircle' | 'hexagon' | 'circle' | 'cloud' | 'triangle' | 'star';

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const THINKING_LEVELS: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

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
   * Thinking levels this model really accepts, in pi-ai's order (`getSupportedThinkingLevels`).
   * A model without `reasoning` supports exactly `['off']`; `xhigh` / `max` only exist when the model
   * maps them in `thinkingLevelMap`. The UI must render this list, not a fixed one.
   */
  thinkingLevels: ThinkingLevel[];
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

/**
 * D233：`allowSsh: true` 时，这个 Bot 的本机 shell 拿得到 `SSH_AUTH_SOCK`，沙箱和硬禁区都放行 `~/.ssh`，SSH 方式的
 * `git push` / `git pull` / `ssh` 可以用。代价是这个 Bot 能以用户的 SSH 身份登录别的机器。只能在网页 Bot 设置里改，
 * `platform` 工具改不了。
 */
export interface BotSandboxConfig {
  allowSsh?: boolean;
}

export interface BotConfig {
  id: string;
  name: string;
  title: string;
  avatar: BotAvatar;
  model?: ModelRef;
  /**
   * 备用模型（R-14 / G-8 第 1 段）：主模型不可用时（重试耗尽的 503 一类错误）新会话改用它。存的是模型引用
   * 字符串 —— `<provider>/<modelId>`，或目录里的裸 id，解析交给 `ModelManager.resolve()`。
   * 不配 = 不启用备用模型；`bot.yaml` 里没有这个键时**不要凭空写一个默认值**。
   */
  fallbackModel?: string;
  thinkingLevel?: ThinkingLevel;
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
  /** 本机命令沙箱与硬禁区的 Bot 级开关（D233）。缺省 = 全部关。 */
  sandbox?: BotSandboxConfig;
  /**
   * Bot-level settings overrides, layered over `<data>/settings.yaml` by `domain/settings.ts`.
   * Stored as written (nested groups or flat dotted keys), so no shape is lost on a round trip.
   */
  overrides?: Record<string, unknown>;
  /**
   * The machine this bot's conversations run in when the conversation itself does not name one (R-d, D169):
   * a remote environment id from `environments.yaml`, or `local`. Absent = `local`, so an old `bot.yaml` is
   * unchanged. Whether the tool call reaches that machine is the *conversation's* `app.thread.env` decision, not
   * this one's: the order is 会话 env ?? defaultEnv ?? local.
   */
  defaultEnv?: string;
  // 并发上限已经收进设置层（`runtime.concurrency`，Bot 可覆盖）；老 bot.yaml 里的 `concurrency:` 读到即忽略（D24）。
  maxDepth?: number;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
  hidden?: boolean;
}

/** What may have changed for **other** windows (D45). Coarse on purpose: the client just refetches bootstrap. */
export type GlobalChange = 'bots' | 'groups' | 'settings';

/** A named folder in the bot list. Membership lives on the bot (`BotConfig.group`). */
export interface BotGroup {
  id: string;
  name: string;
  pinned?: boolean;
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
  plugins?: PluginOverride;
  security?: SecurityOverride;
  soul: string;
}

export type BotTemplate = BotTemplateDetail;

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

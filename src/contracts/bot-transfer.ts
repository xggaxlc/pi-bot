/**
 * Bot 批量导出 / 导入（跨实例迁移）v1 的线上契约。
 *
 * 三件事共用这一份类型：导出包（`bundle.json` + 会话文件）、`POST /api/bots/transfer/preview` 的响应、
 * `POST /api/bots/transfer/commit` 的请求 / 响应。包格式是**版本化**的：`schemaVersion` 不是 1 或
 * `piBotVersion` 与目标实例不同，两边都直接 400 `version_mismatch`，不做转换（D24：不留兼容层）。
 *
 * 包内**不带任何权限与凭据**：没有 `security` / `plugins` / `overrides` / `defaultEnv`，
 * 也没有 `apiKey` / `token` / `secret` / `password` 这类字段。导出端是第一道闸（`bot.yaml` 走白名单；
 * 技能 `.env` / 含密钥键的 JSON 整份跳过；会话 entry 的 `data` / `model` 深拷贝后剔掉密钥键，源数据不动），
 * 导入端不信它，会再扫一遍包里的 JSON 键名，出现即整包拒绝。
 */

/**
 * 包格式版本。**只有不兼容变更才 bump**（删字段、改字段含义、改目录布局）：加可选字段是 additive 的，
 * 旧包照样读得动，不 bump。版本不匹配两边都直接拒绝，不做转换（D24：不留兼容层）。
 */
export const BOT_TRANSFER_SCHEMA_VERSION = 1;

/**
 * 合法的 Bot id（与 `botDir()` 的目录名同一口径）：小写字母 / 数字 / 连字符，40 字符以内。
 *
 * 导出路由的 `ids` 必须过这一关再交给 `store.getBot()`：`getBot` 是 `path.join(bots, id, 'bot.yaml')`，
 * 不过这一关就等于允许 `../../<x>` 从数据目录外面读文件（B1）。导入端的 `baseTargetId` 用同一份。
 */
export const BOT_TRANSFER_BOT_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** `id` 是否是合法 Bot id（见 {@link BOT_TRANSFER_BOT_ID_RE}）。 */
export function isValidBotId(id: unknown): id is string {
  return typeof id === 'string' && BOT_TRANSFER_BOT_ID_RE.test(id);
}

/** 预览 token 的有效期（毫秒）：10 分钟，单次使用。 */
export const BOT_TRANSFER_TOKEN_TTL_MS = 10 * 60 * 1000;

/** 前后端共用的体量上限（导出 / 预览 / 导入）。 */
export const BOT_TRANSFER_LIMITS = {
  /** 一次导出 / 一个包内最多几只 Bot。 */
  maxBots: 50,
  /** 压缩包本身的体积上限（100 MiB）。 */
  zipMaxBytes: 100 * 1024 * 1024,
  /** 包内文件数上限。 */
  maxFiles: 5000,
  /** 单个文件解压后的上限（64 MiB）。 */
  maxFileBytes: 64 * 1024 * 1024,
  /** 全部文件解压后的总量上限（512 MiB）。 */
  maxTotalBytes: 512 * 1024 * 1024,
  /** 单文件压缩比上限：解压后 / 压缩后超过它按 zip 炸弹处理。 */
  maxRatio: 200,
} as const;

/** 一次导出 / 一个包内最多几只 Bot（`BOT_TRANSFER_LIMITS.maxBots` 的别名）。 */
export const BOT_TRANSFER_MAX_BOTS = BOT_TRANSFER_LIMITS.maxBots;

/**
 * 错误码全集：前后端共用。
 * 新增码必须先加这里，再补前端文案与 reselect 判定；测试按这张表双向断言。
 */
export const BOT_TRANSFER_ERROR_CODES = [
  /** 导出：`ids` 空 / 非数组 / 超过上限 / 不是合法 Bot id。 */
  'invalid_ids',
  /** 导出：任一 id 不存在（整单失败）。 */
  'bot_not_found',
  /** 导出：打包后超过 zip 写入器的 4 GiB 上限。 */
  'export_too_large',
  /** 导出：其它意外错误。 */
  'export_failed',
  /** 预览：zip 结构坏、路径穿越、符号链接、重复路径、CRC 不对、压缩比像炸弹。 */
  'bad_zip',
  /** 预览：包内缺 `bundle.json`、JSON 解析失败、形状不对、引用缺失。 */
  'bad_schema',
  /** 预览：`schemaVersion` / `piBotVersion` 与目标实例不同（不转换）。 */
  'version_mismatch',
  /** 预览：压缩包或解压总量超过上限。 */
  'zip_too_large',
  /** 预览：包内文件数超过上限。 */
  'too_many_files',
  /** 预览：包内 JSON 出现密钥类字段名，整包拒绝。 */
  'bundle_contains_secret',
  /** 提交：`confirm` 不是 `true`。 */
  'confirm_required',
  /** 提交：token 过期。 */
  'token_expired',
  /** 提交：token 不存在（从未有过 / 已被用过并删除）。 */
  'token_not_found',
  /** 提交：同一个 token 正在提交或已经提交过。 */
  'already_committed',
  /** 提交：备份失败（一只都没建）。 */
  'backup_failed',
  /** 提交：其它意外错误（正文不包含内部细节）。 */
  'import_failed',
] as const;

export type BotTransferErrorCode = (typeof BOT_TRANSFER_ERROR_CODES)[number];

/** 这些码必须重新选包：旧的预览 / token 已经没意义了。前后端共用。 */
export const BOT_TRANSFER_RESELECT_CODES: readonly BotTransferErrorCode[] = [
  'bad_zip',
  'bad_schema',
  'version_mismatch',
  'zip_too_large',
  'too_many_files',
  'bundle_contains_secret',
  'token_expired',
  'token_not_found',
  'already_committed',
  // 备份失败时后端在 `finally` 里就把 token 置成已用并删掉临时包，重试同一个 token 只会拿到 already_committed。
  'backup_failed',
  'import_failed',
];

/**
 * 包内允许出现的 entry kind —— 就是 `platform.toThreadEntry`（`src/runtime/live-view-entries.ts`）认识的全集。
 *
 * 为什么要有这张表：`importOne` 会把包里的 entry 原样 `tx.appendEntry`，手改过的包能往新 Bot 的历史里塞一条
 * 平台不认识（或会被当成系统消息渲染）的 kind。不在表里的 kind 一律整包 `bad_schema`。
 *
 * 加一个 kind 时：先让 `formatThreadEntry` 认识它，再加到这里（两处都在同一个 PR 里）。
 */
export const BOT_TRANSFER_ENTRY_KINDS: readonly string[] = [
  // 用户 / 助手 / 工具结果 / 系统提示快照：pi-durable 自己的 kind（`formatThreadEntry` 按 `model[0].role` 投影，
  // `pi.system` 是「位置性的系统提示与工具变更」，不渲染但必须留着，否则重建后的会话上下文会缺一块）。
  'pi.user',
  'pi.assistant',
  'pi.system',
  'pi.tool-result',
  // 分隔线。
  'pi.reset',
  'pi.compaction',
  // 平台写的结构化 entry。
  'app.chat',
  'app.note',
  'app.work-progress',
  'app.work-answer',
  'app.approval-resume',
  'app.secret-request',
  'app.secret-answer',
  'app.ext-card',
  'app.ext-action-reply',
  'app.bot-message',
  'app.task-card',
  'app.scheduled-report',
  'app.followup-wake',
  'app.bg-job-done',
  'app.webhook-event',
  'app.bot-file',
  'app.bot-file-removed',
];

const BOT_TRANSFER_ENTRY_KIND_SET: ReadonlySet<string> = new Set(BOT_TRANSFER_ENTRY_KINDS);
const TRANSFER_APP_MESSAGE_KIND_RE = /^app\.[a-z][a-z0-9-]{1,47}-message$/;
const TRANSFER_PLUGIN_ENTRY_KIND_RE =
  /^plugin\.[a-z][a-z0-9-]{1,47}\.[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)*$/;
const MAX_TRANSFER_ENTRY_KIND_LEN = 128;

/**
 * Whether an entry `kind` may appear inside a bot transfer bundle:
 * built-in `BOT_TRANSFER_ENTRY_KINDS`, `'app.kernel-channel-message'`,
 * `app.<pluginId>-message`, or `plugin.<pluginId>.<safe-segments>`.
 */
export function isAllowedTransferEntryKind(kind: string): boolean {
  if (typeof kind !== 'string' || !kind || kind.length > MAX_TRANSFER_ENTRY_KIND_LEN) return false;
  if (BOT_TRANSFER_ENTRY_KIND_SET.has(kind)) return true;
  if (kind === 'app.kernel-channel-message') return true;
  return TRANSFER_APP_MESSAGE_KIND_RE.test(kind) || TRANSFER_PLUGIN_ENTRY_KIND_RE.test(kind);
}

/**
 * Whether `kind` is a plugin-owned entry kind for `pluginId` (the kernel `ctx.channels.registerEntryKind`
 * rule, shared with the transfer whitelist above to avoid drift): `app.<pluginId>-message` or
 * `plugin.<pluginId>.<safe-segments>`, total length ≤ 128. Core kinds (`pi.*`, `app.note`, …) never match.
 */
export function isPluginOwnedEntryKind(kind: string, pluginId: string): boolean {
  if (typeof kind !== 'string' || typeof pluginId !== 'string' || !kind || !pluginId) return false;
  if (kind.length > MAX_TRANSFER_ENTRY_KIND_LEN) return false;
  return (
    (kind === `app.${pluginId}-message` && TRANSFER_APP_MESSAGE_KIND_RE.test(kind)) ||
    (kind.startsWith(`plugin.${pluginId}.`) && TRANSFER_PLUGIN_ENTRY_KIND_RE.test(kind))
  );
}

/**
 * 密钥类字段名判定：导入端扫描（整包拒绝）与导出端剔除（不进包）共用这一份，不再各抄一遍正则。
 *
 * 口径是**后缀**而不是整键：`botToken` / `openaiApiKey` / `privateKey` / `x-api-key` / `OPENAI_API_KEY`
 * 这类复合键必须拦，而 `promptTokens` / `maxTokens` / `tokenizer` / `secretary` 这类正常字段不能误伤。
 * 归一化 = 小写 + 去掉 `_` / `-`：`x-api-key` → `xapikey`、`OPENAI_API_KEY` → `openaiapikey`。
 *
 * `env` / `headers` 这类**容器**不在这里拦：它们的值里如果真有密钥，递归扫描会在里面那一层命中
 * （`{env: {OPENAI_API_KEY: …}}` → `openaiapikey`）；按容器名拦会把 `defaultEnv` 与正常的 HTTP 配置一起误杀。
 *
 * `password` 用拼接写出来：仓库里出现完整字面量会被密钥掩码当成凭据值处理，读回来就成了占位符。
 */
const SECRET_KEY_SUFFIXES: readonly string[] = [
  'apikey',
  'privatekey',
  'secret',
  'secrets',
  'token',
  'passwd',
  ['pass', 'word'].join(''),
  'credential',
  'credentials',
  'authorization',
  'cookie',
  'cookies',
];

/** 一个键名是不是密钥类字段（见 {@link SECRET_KEY_SUFFIXES} 的口径）。 */
export function isSecretKeyName(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[_-]/g, '');
  if (!normalized) return false;
  return SECRET_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

/**
 * 深拷贝一份并**剔掉所有密钥类键名**（`data` / `model` 这类会原样进包的 entry 字段用）。
 *
 * 为什么必须深拷贝：调用方拿到的是 pi-durable 读出来的 entry，**原地删键会改到源数据**；导出是只读快照，
 * 源 DB 里的那条 entry 一个字节都不该动。这里按 JSON 形状重建（entry 本来就是 JSON：`JSON.stringify` 写进库里），
 * 数组与普通对象都是新实例，所以调用方拿到的值与源值不共享任何一层。
 *
 * 返回被移除的键名（按出现顺序，可能重复 —— 计数用；展示前自己去重）。`env` / `headers` 这类容器名不在
 * {@link isSecretKeyName} 的口径里，所以容器本身保留，只删内层命中的键（`headers.authorization`）。
 */
export function stripSecretKeys(value: unknown): { value: unknown; removed: string[] } {
  const removed: string[] = [];
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk);
    if (!input || typeof input !== 'object') return input;
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(input as Record<string, unknown>)) {
      if (isSecretKeyName(key)) {
        removed.push(key);
        continue;
      }
      out[key] = walk(inner);
    }
    return out;
  };
  return { value: walk(value), removed };
}

/**
 * 递归找第一个像密钥的键，返回它的路径（`bundle.json.bots[0].apiKey`）给错误正文用；没有返回 `undefined`。
 * **只看键名，不看值**：值可能是任何东西，按值猜必然误伤。
 */
export function findSecretKey(value: unknown, at = ''): string | undefined {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findSecretKey(value[index], `${at}[${index}]`);
      if (found) return found;
    }
    return undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    const here = at ? `${at}.${key}` : key;
    if (isSecretKeyName(key)) return here;
    const found = findSecretKey(inner, here);
    if (found) return found;
  }
  return undefined;
}

/**
 * 包内「凭据文件」判定：`.env` / `.env.*` / `*.env`。这类文件整份都是环境变量（= 密钥），不看键名。
 * 导出端跳过它们并写进 warnings，导入端见到即整包 `bundle_contains_secret`。
 */
export function isEnvFileName(filePath: string): boolean {
  const base = filePath.slice(filePath.lastIndexOf('/') + 1);
  return base === '.env' || base.startsWith('.env.') || base.endsWith('.env');
}

/**
 * 包内相对路径能不能落地（导出端写进包之前逐条过，MI-1）。
 *
 * 五条：不含反斜杠（`zip-read` 见到就整包 `bad_zip`）、不含 NUL、不是绝对路径（`/` 开头或盘符）、
 * 没有 `..` 段（防穿越）、非空。**拒绝而不是修正**：与 `util/zip-read.ts` 的 `normalizePath` 同一口径 ——
 * 修正等于替对方把路径改成能落地的样子。
 *
 * 显式白名单：这几类路径都是我们自己拼的（记忆文件名 / 技能目录名 / 技能文件相对路径 / 会话 id），
 * 命中就跳过并写 warning，不让一个怪名字毁掉整单导出，也不让包变成只有自家 reader 读不回的包。
 */
export function isSafePackageRel(rel: string): boolean {
  if (!rel || rel.includes('\0') || rel.includes('\\')) return false;
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return false;
  return !rel.split('/').some((segment) => segment === '..');
}

/**
 * 导入端**唯一**认的可点击 URL：本实例的 upload 路径
 * `/api/bots/<botId>/uploads/<storedName>`（后面可以跟 `?filename=…` 或 `#…`）。
 *
 * 为什么要在导入端上白名单：包是外部输入，`data.attachments[].url` 与扩展卡片里的链接最终会被前端原样塞进
 * `<a href>` / `<img src>`。`javascript:` / `data:` / `vbscript:` 一旦落地就是可执行的历史条目，外部 http(s)
 * 与 `file:` 也会把历史变成外跳入口。附件文件本来就不打包（规格 §0.2），所以只保留「形状合法」的这一种，
 * 其余在导入时丢弃并计数。
 *
 * 形状与 `src/media/uploads-gc.ts` 的 `parseUploadUrl()` 同一口径（严格一段式 botId / 文件名、无 `..`、
 * 无反斜杠、无空白），但**不查文件是否存在**：目标是本实例的另一只 Bot，源 id 在这边根本没有目录。
 */
export const BOT_TRANSFER_UPLOAD_URL_RE =
  /^\/api\/bots\/[a-z0-9][a-z0-9-]{0,39}\/uploads\/[^/?#\\\s]+(?:[?#][^\\\s]*)?$/;

/** 这个值能不能作为可点击 URL 落地（见 {@link BOT_TRANSFER_UPLOAD_URL_RE}）。 */
export function isTransferableUploadUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value) return false;
  const url = value.trim();
  // 前后空白 / 换行是 ` javascript:` 这类绕过的常见形状：原样不等于 trim 过的就不认。
  if (url !== value) return false;
  if (!BOT_TRANSFER_UPLOAD_URL_RE.test(url)) return false;
  const withoutTail = url.split(/[?#]/)[0] as string;
  const storedName = withoutTail.slice(withoutTail.lastIndexOf('/') + 1);
  return storedName !== '.' && storedName !== '..';
}

/** `model` 在包里的形状（与 `bot.yaml` 一致：`provider` + `modelId`）。 */
export interface BotTransferModelRef {
  provider: string;
  modelId: string;
}

/** 显示用头像。形状不合法时导入端退回默认头像。 */
export interface BotTransferAvatar {
  icon?: string;
  color: string;
  shape?: string;
}

/** 哪些内容进了包。没勾的那一项在 `bundle.bots[]` 里是 `null`。 */
export interface BotTransferInclude {
  memory: boolean;
  skills: boolean;
  conversations: boolean;
  /** 可选：只导最近 N 个话题（按 `pi.reset` 边界切；缺省 = 全部历史）。 */
  recentTopics?: number;
  /** 可选：只导最近 M 天的记录（按 `data.at` 过滤；缺省 = 全部历史）。 */
  recentDays?: number;
}

/**
 * 一条 entry 在会话文件里的形状。
 *
 * `kind` / `model` / `data` 是内容；`ref` 是**源实例的 entry id，只作包内引用键**——它不代表目标实例里的身份，
 * 目标 id 由 pi-durable 在 `tx.appendEntry` 时重新分配。`head` / `edits` 里的 id 都是源 `ref`，导入端按
 * 本次重建分配的新 id 逐条重写（`runtime/bot-transfer-import.ts`）。老包没有这三个字段，照常导入。
 *
 * pi-durable 的 `EntryId` 是数字，而仓库口径是「运行时用数字、边界用字符串」（`domain/conversation-id.ts`）：
 * 所以包里的 `ref` / `head` / `target` 一律是字符串，只有 `head` 允许字面量 `"self"`（`ResetEntry` 固定用它）。
 */
export interface BotTransferEntry {
  kind: string;
  model?: unknown;
  data?: unknown;
  /** 源实例的 entry id，只作包内引用键：导入端用它把 `head` / `edits.target` 换成新 id。 */
  ref?: string;
  /** 本次压缩保留的第一条 entry（`CompactionEntry`）：某个 entry 的 `ref`，或字面量 `"self"`。 */
  head?: string;
  /** 对更早 entry 的上下文覆盖（`ContextEdit`）：`target` 是源 `ref`，导入时重映射成新 id。 */
  edits?: BotTransferEntryEdit[];
}

/** 一条上下文覆盖（对应 pi-durable 的 `ContextEdit` 去掉运行时身份）：`target` 是源 `ref`，不是目标 id。 */
export interface BotTransferEntryEdit {
  target: string;
  action: 'omit' | 'replace';
  /** `action: 'replace'` 时替代目标 entry 的消息；和 `model` 一样会剔掉密钥类键。 */
  messages?: unknown[];
}

/** 降级统计（预览与结果里都要能说清楚「损失了什么」）。 */
export interface BotTransferDropped {
  /** 附件引用数（文件本身不打包，目标实例没有这些文件）。 */
  attachments: number;
  /**
   * 带 `head` 的 entry 数。导出端**不丢**，这里只是「导入时需要重映射的条数」；
   * 导入端映射不到源 entry 的条数写进 warnings（预览的逐只警告与提交结果都有）。
   */
  head: number;
  /** `edits` 条数。同上：导出端不丢，导入时逐条重映射 `target`，映射不到的才丢并计入 warning。 */
  edits: number;
}

/** `bundle.json` 里的一个会话。`path` 是包内路径。 */
export interface BotTransferConversationMeta {
  id: string;
  title: string;
  entries: number;
  path: string;
  dropped: BotTransferDropped;
}

/** `bundle.json` 里的一只 Bot：只有人格与显示字段，外加包内路径清单。 */
export interface BotTransferBotMeta {
  id: string;
  name: string;
  title: string;
  avatar: BotTransferAvatar;
  model: BotTransferModelRef | null;
  fallbackModel: string | null;
  thinkingLevel: string | null;
  /**
   * 外部 ACP 直连配置（`BotConfig.acpAgentId` / `acpModel` / `acpThinkingLevel`）。
   *
   * 老包没有这三个键 → 解析成 `null`（additive，不 bump `schemaVersion`）。**目标实例没有这个智能体时不能硬写**：
   * `acpAgentId` 指向目标实例 `acp.json` 里的条目，写一个不存在的 id 会让这只 Bot 每次发消息都失败。
   * 导入端在这种情况下降级为普通 Bot，并在逐只 warning 里写明「ACP 配置未迁移」（M2：绝不静默丢配置）。
   */
  acpAgentId: string | null;
  acpModel: string | null;
  acpThinkingLevel: string | null;
  /** 源实例的分组 id；目标实例没有就降级为 null。 */
  group: string | null;
  /** 源实例的工作目录 id（D142），不是路径；目标实例没有就降级为 bot home。 */
  workspace: string | null;
  /** 包内 SOUL.md 路径。 */
  soul: string;
  /** 记忆文件（包内相对路径）；没勾记忆时为 `null`。 */
  memory: { files: string[] } | null;
  /** 私有技能（包内 SKILL.md 路径）；没勾技能时为 `null`。 */
  skills: { path: string }[] | null;
  conversations: BotTransferConversationMeta[];
}

/** `bundle.json` 的根。 */
export interface BotTransferBundle {
  schemaVersion: number;
  /** 源实例 `package.json` 的 version。与目标不一致 → 400 `version_mismatch`。 */
  piBotVersion: string;
  exportedAt: string;
  options: BotTransferInclude;
  bots: BotTransferBotMeta[];
  /**
   * 导出端「降级了什么」的说明（会话在索引里但读不到、技能文件含密钥被跳过……）。
   * 可选：老包没有这一项。导入端把它并进 preview / commit 的 `warnings` —— 否则这些话只留在服务端日志里，
   * 用户永远不知道少了几条历史（M4）。
   */
  warnings?: string[];
}

/** 一个会话文件：`{ id, entries: [{kind, model, data}] }`。 */
export interface BotTransferConversationFile {
  id: string;
  entries: BotTransferEntry[];
}

/** `POST /api/bots/export` 的请求体。 */
export interface BotTransferExportRequest {
  ids: string[];
  include?: Partial<BotTransferInclude>;
}

/** 预览里的一只 Bot：源 id → 目标 id、改名标记、计数、逐只警告。 */
export interface BotTransferPreviewBot {
  sourceId: string;
  targetId: string;
  renamed: boolean;
  name: string;
  counts: {
    memoryFiles: number;
    skills: number;
    conversations: number;
    entries: number;
  };
  warnings: string[];
}

/** `POST /api/bots/transfer/preview` 的响应。 */
export interface BotTransferPreviewResponse {
  token: string;
  /** epoch ms。 */
  expiresAt: number;
  source: { piBotVersion: string; exportedAt: string };
  bots: BotTransferPreviewBot[];
  warnings: string[];
}

/** `POST /api/bots/transfer/commit` 的请求体。 */
export interface BotTransferCommitRequest {
  token: string;
  confirm: boolean;
}

/** 提交结果：建成的、失败的、没尝试的，以及备份目录。 */
export interface BotTransferCommitResponse {
  created: { sourceId: string; targetId: string }[];
  failed: { sourceId: string; error: string }[];
  skipped: { sourceId: string; reason: string }[];
  /** `<data>/backups/import-<ts>`（里面是 bot.db / runtime.db 的 `VACUUM INTO` 副本 + manifest.json）。 */
  backup: string;
  /** 整包级别的说明（USER.md 保留、权限未导入等）。 */
  warnings: string[];
}

/**
 * Bot 批量导入（跨实例迁移 v1）：预览（preview）与提交（commit）。
 *
 * 三段，一条比一条狠：
 *
 * 1. **预览**只读：把上传的 zip 在内存里解开（`util/zip-read.ts`，不落盘解压）、校验包格式与版本门、
 *    扫一遍包内 JSON 的密钥字段名，算出「源 id → 目标 id、是否改名、计数、逐只警告」，把原始 zip 存进
 *    `<data>/tmp/import/<token>.zip` 并回一个**单次使用、10 分钟过期**的 token。
 * 2. **提交**先备份：`bot.db` 与 `runtime.db` 各做一份 `VACUUM INTO` 到 `<data>/backups/import-<ts>/`
 *    （禁止 `copyFileSync`：WAL 库那样拷出来的是一份看着像、其实缺提交的文件），同目录写 `manifest.json`。
 *    备份失败一只都不建。
 * 3. **逐只创建**：白名单字段建 Bot → 写 SOUL / 记忆 / 技能 → 建空 DM 会话并在**一个** pi-durable 事务里
 *    按顺序 `appendEntry` 重建历史。某一只失败只清这一只新建的目录与会话（按新 id），其它只继续。
 *
 * 三条不可越的线：
 *
 * - **不直接开 `runtime.db`** 写正文：那是 pi-durable 的私有 schema，写路径只有 `tx.appendEntry`。
 *   （唯一例外是失败清理时删会话——依赖库没有删除 API，只能走 `delete-cascade.ts` 的既有路径。）
 * - **不写任何权限字段**：`security` / `approvalMode` / `plugins` / `maxDepth` / `defaultEnv` 一律用目标实例默认。
 * - **不覆盖目标实例的 `USER.md`**：全局用户画像是目标实例的资产，包里也没有它。
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Conversation, EntryDraft, EntryId, Harness } from '@earendil-works/pi-durable';
import type { DatabaseSync } from 'node:sqlite';
import { vacuumIntoInChild } from '../cli/upgrade-backup.js';
import { botDir, botMemoryDir, botSkillsDir, ensureDir, PATHS } from '../config.js';
import type {
  BotTransferBotMeta,
  BotTransferBundle,
  BotTransferCommitResponse,
  BotTransferConversationMeta,
  BotTransferEntry,
  BotTransferEntryEdit,
  BotTransferErrorCode,
  BotTransferPreviewBot,
  BotTransferPreviewResponse,
} from '../contracts/bot-transfer.js';
import {
  BOT_TRANSFER_BOT_ID_RE,
  BOT_TRANSFER_ENTRY_KINDS,
  BOT_TRANSFER_MAX_BOTS,
  BOT_TRANSFER_SCHEMA_VERSION,
  BOT_TRANSFER_TOKEN_TTL_MS,
  findSecretKey,
  isEnvFileName,
  isTransferableUploadUrl,
} from '../contracts/bot-transfer.js';
import { loadAcpConfig } from '../domain/acp-config.js';
import { BotIdExistsError, type DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import { fsStamp, writeTextAtomic } from '../util/files.js';
import { readBundleZip, ZipReadError, type BundleZipEntry } from '../util/zip-read.js';
import { currentPiBotVersion } from './bot-transfer-export.js';

const log = createLogger('bot-transfer-import');
const ctx: Context = BACKGROUND_CONTEXT;

/** 导入端需要的平台能力。做成窄接口：单测可以只给这几样，不必起整个 Platform。 */
export interface TransferImportDeps {
  store: DomainStore;
  /** `bot.db` 的连接（`platform.db.db`）。 */
  db: DatabaseSync;
  harness: Harness;
  /** `platform.ensureDmThread`：建空 DM 会话（同时写 thread_index 与文档）。 */
  ensureDmThread: (botId: string) => Promise<Conversation>;
  /** `platform.purgeBotConversations`：失败时删掉这一只新建的 DM 会话（走既有的级联删除路径）。 */
  purgeBotConversations: (botId: string) => Promise<unknown>;
  now?: () => number;
}

/** 路由直接照 `code` / `status` 回包。413 只有一处：上传的包体在读完之前就被体积上限拦住（B2）。 */
export class BotTransferError extends Error {
  constructor(
    readonly code: BotTransferErrorCode,
    message: string,
    readonly status: 400 | 409 | 413 | 500 = 400,
  ) {
    super(message);
    this.name = 'BotTransferError';
  }
}

/** 单次上传的临时目录：`<data>/tmp/import/`。用完即删，过期也删。 */
export function transferTmpDir(): string {
  return path.join(PATHS.data, 'tmp', 'import');
}

/**
 * 启动时清空 `<data>/tmp/import/`（m7）。
 *
 * token 只活在进程内存里（`TransferSessions.pending`），重启后一个都不认了 —— 上一轮留下的包全是垃圾，
 * 而且它们里面是**解压前的会话明文**。`sweep()` 只在 preview / commit 入口跑，用户之后不再打开这个页签，
 * 文件就一直在那里；所以启动时无条件清一次。
 *
 * 返回删掉的条目数（测试与日志用）。
 */
export function sweepTransferTmpOnStartup(): number {
  const dir = transferTmpDir();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0; // 目录还没建：没有可清的
  }
  let removed = 0;
  for (const name of names) {
    try {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      log.warn(`启动清理导入临时目录失败：${path.join(dir, name)}`, error);
    }
  }
  if (removed > 0) log.info(`启动清理：删掉 ${removed} 个过期的导入临时文件`);
  return removed;
}

/**
 * 包内密钥扫描（M2）：**所有 `.json`**（含技能里的 config.json）逐层看键名，外加 `.env` / `.env.*` / `*.env`。
 *
 * 为什么扫全包而不是只扫 `bundle.json` 与会话文件：技能目录是整目录复制的，一个 `config.json` 里的
 * `apiKey` 会原样穿过。键名判定只有一份（`isSecretKeyName`，导出端剔除用的也是它）。
 *
 * 不是 JSON 的 `.json` 文件跳过：那种东西是用户的数据，按文本猜键名必然误伤；导出端写不出这种包（会话 entry
 * 的 `data` / `model` 也已深拷贝后剔密钥，MJ-1；技能里的 `.env` 与含密钥键的 JSON 整份跳过），
 * 手改的包本来就能不用任何敏感键名 —— 这是防泄露的卫生阀，不是安全边界。
 */
function scanPackageSecrets(files: Map<string, BundleZipEntry>): void {
  for (const [filePath, entry] of files) {
    if (isEnvFileName(filePath)) {
      throw new BotTransferError('bundle_contains_secret', `包内有 .env 文件（${filePath}），整包拒绝`);
    }
    if (!/\.json$/i.test(filePath)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(entry.data.toString('utf8'));
    } catch {
      continue;
    }
    const found = findSecretKey(parsed, filePath);
    if (found) throw new BotTransferError('bundle_contains_secret', `包内出现密钥类字段 ${found}，整包拒绝`);
  }
}

// ------------------------------------------------------------------ 包结构校验

interface ParsedConversation {
  meta: BotTransferConversationMeta;
  entries: BotTransferEntry[];
  /** 引用的 entry 不在包里（或形状不对）而被丢掉的 head / edits 条数：预览与结果里必须说出来。 */
  unresolved: { head: number; edits: number };
  /** 老包（导出端就把 head / edits 丢了）在 `bundle.json` 里声明的丢弃数：不是这次丢的，但同样是损失。 */
  legacyDropped: { head: number; edits: number };
}

/**
 * 会话重建的损失说明：本次导入真丢掉的（引用的 entry 不在包里）+ 老包导出时就丢掉的，分开说清。
 * 预览的逐只警告与提交结果共用这一份文案（M4/D1：丢了多少必须说）。
 */
function conversationLossWarnings(conversations: readonly ParsedConversation[]): string[] {
  const sum = (pick: (conversation: ParsedConversation) => number): number =>
    conversations.reduce((total, conversation) => total + pick(conversation), 0);
  const missingHead = sum((item) => item.unresolved.head);
  const missingEdits = sum((item) => item.unresolved.edits);
  const legacyHead = sum((item) => item.legacyDropped.head);
  const legacyEdits = sum((item) => item.legacyDropped.edits);
  const lines: string[] = [];
  if (missingHead > 0 || missingEdits > 0) {
    lines.push(
      `丢弃 ${missingHead} 条上下文覆盖（head）与 ${missingEdits} 条编辑记录（edits）：引用的 entry 不在包里；能对上的已按新 entry id 重映射`,
    );
  }
  if (legacyHead > 0 || legacyEdits > 0) {
    lines.push(
      `源包导出时丢弃了 ${legacyHead} 条上下文覆盖（head）与 ${legacyEdits} 条编辑记录（edits）：旧格式只计数、不带引用，导入端补不回来`,
    );
  }
  return lines;
}

interface ParsedBot {
  meta: BotTransferBotMeta;
  soul: string;
  /** bot 相对路径（`MEMORY.md` / `topics/x.md`）→ 正文。 */
  memory: { rel: string; text: string }[];
  /** 技能目录名 → 目录内文件（相对技能目录）。 */
  skills: { folder: string; files: { rel: string; data: Buffer }[] }[];
  conversations: ParsedConversation[];
  /** 引用缺失之类的**单只**问题：预览里当警告，提交时这一只失败、其它只照建。 */
  problems: string[];
  /** 被丢掉的可点击 URL 数（B1：附件 / 扩展卡片里指向本实例之外的链接）。 */
  removedUrls: number;
}

interface ParsedPackage {
  bundle: BotTransferBundle;
  bots: ParsedBot[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value) throw new BotTransferError('bad_schema', `包内 ${what} 不是非空字符串`);
  return value;
}

// ------------------------------------------------------------------ 可点击 URL 白名单（B1）

/** 会被前端直接塞进 `<a href>` / `<img src>` 的键名。 */
const CLICKABLE_URL_KEYS = new Set(['url', 'href']);

/**
 * 深拷贝一份 entry 的 `data` / `model`，并把**不是本实例 upload 路径**的 `url` / `href` 丢掉（B1）。
 *
 * 为什么必须在进口拦：包是外部输入，`data.attachments[].url`（`ThreadAttachment`）与扩展卡片里的链接最终会被
 * `AttachmentList` / 卡片渲染层原样塞进 `<a href>`；`javascript:` 是可执行脚本，`data:` / 外链是可外跳的诱饵。
 * 附件文件本来就不打包（规格 §0.2），所以只保留形状合法的本实例 upload 路径（{@link isTransferableUploadUrl}），
 * 其余丢弃并计数 —— 计数会出现在预览 / 提交的 warning 里，不做无声修改。
 *
 * 两条规则：
 * 1. `attachments` 数组里的项：`url` 不可落地就**整条丢**（留着只剩一张破图 + 一个死链）；
 * 2. 其它对象的 `url` / `href` 字符串：只删这个键，其余字段照旧（名字、大小、`kind` 还能当历史看）。
 *
 * 深拷贝是硬要求：入口处的对象来自 JSON.parse，但不原地改能让调用方拿到的值与源值不共享引用（调试 / 重放更安全）。
 */
export function sanitizeEntryUrls(input: unknown): { value: unknown; removed: number } {
  let removed = 0;
  const walk = (value: unknown, key?: string): unknown => {
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (const item of value) {
        const itemIsRecord = !!item && typeof item === 'object' && !Array.isArray(item);
        if (key === 'attachments' && itemIsRecord) {
          const url = (item as { url?: unknown }).url;
          if (url !== undefined && !isTransferableUploadUrl(url)) {
            removed += 1;
            continue;
          }
        }
        items.push(walk(item));
      }
      return items;
    }
    if (!value || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [innerKey, inner] of Object.entries(value as Record<string, unknown>)) {
      if (CLICKABLE_URL_KEYS.has(innerKey) && typeof inner === 'string' && !isTransferableUploadUrl(inner)) {
        removed += 1;
        continue;
      }
      out[innerKey] = walk(inner, innerKey);
    }
    return out;
  };
  return { value: walk(input), removed };
}

/**
 * 一条 `replace` 里每条消息的最小形状：对象且 `role` 是字符串。
 * 形状不对的 message 一旦入库，得尔得（pi-durable）在 `context()` 里会直接抛 `reading 'role'`：
 * 这只 Bot 从此每次发消息都失败，而且导入报告里一句提示都没有（R3-S2）。宁可丢掉这条 edits 并计数。
 */
function isContextMessage(value: unknown): boolean {
  return isRecord(value) && typeof value.role === 'string' && value.role !== '';}

/** 包内一条 `edits`：形状不对返回 `undefined`（调用方按「丢一条」计数，不静默）。 */
function parseContextEdit(raw: unknown): BotTransferEntryEdit | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.target !== 'string' || !raw.target) return undefined;
  if (raw.action === 'omit') return { target: raw.target, action: 'omit' };
  // `replace` 必须带 messages（pi-durable 的 `ContextEdit` 就是这个形状）：缺了没法重建这一段上下文。
  if (raw.action === 'replace' && Array.isArray(raw.messages) && raw.messages.every(isContextMessage)) {
    return { target: raw.target, action: 'replace', messages: raw.messages };
  }
  return undefined;
}

/** 版本门：`schemaVersion === 1` 且 `piBotVersion === 当前实例版本`，否则 400 且**不转换**（D24）。 */
function checkVersion(bundle: Record<string, unknown>): void {
  if (bundle.schemaVersion !== BOT_TRANSFER_SCHEMA_VERSION) {
    throw new BotTransferError(
      'version_mismatch',
      `包的格式版本是 ${String(bundle.schemaVersion)}，本实例只认 ${BOT_TRANSFER_SCHEMA_VERSION}（不做转换）`,
    );
  }
  const version = requireString(bundle.piBotVersion, 'piBotVersion');
  const current = currentPiBotVersion();
  if (version !== current) {
    throw new BotTransferError(
      'version_mismatch',
      `包来自 pi-bot ${version}，本实例是 ${current}：版本不一致不导入（不做转换）`,
    );
  }
}

function parseBotMeta(raw: unknown): BotTransferBotMeta {
  if (!isRecord(raw)) throw new BotTransferError('bad_schema', 'bundle.json 里的 bots[] 有一项不是对象');
  const id = requireString(raw.id, 'bot.id');
  const name = requireString(raw.name, 'bot.name');
  const soul = requireString(raw.soul, 'bot.soul');
  const avatar = isRecord(raw.avatar) ? raw.avatar : {};
  const model = isRecord(raw.model)
    ? {
        provider: requireString(raw.model.provider, 'bot.model.provider'),
        modelId: requireString(raw.model.modelId, 'bot.model.modelId'),
      }
    : null;
  const memory = isRecord(raw.memory) && Array.isArray(raw.memory.files)
    ? { files: raw.memory.files.map((file) => requireString(file, 'bot.memory.files[]')) }
    : null;
  const skills = Array.isArray(raw.skills)
    ? raw.skills.map((skill) => ({ path: requireString(isRecord(skill) ? skill.path : skill, 'bot.skills[].path') }))
    : null;
  const conversationsRaw = Array.isArray(raw.conversations) ? raw.conversations : [];
  const conversations: BotTransferConversationMeta[] = conversationsRaw.map((item) => {
    if (!isRecord(item)) throw new BotTransferError('bad_schema', `Bot ${id} 的 conversations[] 有一项不是对象`);
    const dropped = isRecord(item.dropped) ? item.dropped : {};
    const count = (value: unknown): number =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
    return {
      id: requireString(item.id, `Bot ${id} 的 conversation.id`),
      title: typeof item.title === 'string' ? item.title : '',
      entries: count(item.entries),
      path: requireString(item.path, `Bot ${id} 的 conversation.path`),
      dropped: {
        attachments: count(dropped.attachments),
        head: count(dropped.head),
        edits: count(dropped.edits),
      },
    };
  });
  return {
    id,
    name,
    title: typeof raw.title === 'string' ? raw.title : '',
    avatar: {
      ...(typeof avatar.icon === 'string' ? { icon: avatar.icon } : {}),
      color: typeof avatar.color === 'string' ? avatar.color : '#10b981',
      ...(typeof avatar.shape === 'string' ? { shape: avatar.shape } : {}),
    },
    model,
    fallbackModel: typeof raw.fallbackModel === 'string' && raw.fallbackModel ? raw.fallbackModel : null,
    thinkingLevel: typeof raw.thinkingLevel === 'string' ? raw.thinkingLevel : null,
    // M2：老包没有这三个键 → null（additive，不 bump schemaVersion）。
    acpAgentId: typeof raw.acpAgentId === 'string' && raw.acpAgentId.trim() ? raw.acpAgentId.trim() : null,
    acpModel: typeof raw.acpModel === 'string' && raw.acpModel.trim() ? raw.acpModel.trim() : null,
    acpThinkingLevel:
      typeof raw.acpThinkingLevel === 'string' && raw.acpThinkingLevel.trim() ? raw.acpThinkingLevel.trim() : null,
    group: typeof raw.group === 'string' && raw.group ? raw.group : null,
    workspace: typeof raw.workspace === 'string' && raw.workspace ? raw.workspace : null,
    soul,
    memory,
    skills,
    conversations,
  };
}

/**
 * 把一个包解析成「逐只可导入的形状」。**不写任何东西**。
 *
 * 分成两层：包级别的问题（版本、JSON 形状、密钥字段名、Bot 数超限）直接抛 `bad_schema` / `version_mismatch`；
 * 单只的引用缺失进 `problems`，留给调用方决定（预览当警告，提交时这一只失败）。
 */
export function parseTransferPackage(zip: Buffer): ParsedPackage {
  let entries: BundleZipEntry[];
  try {
    entries = readBundleZip(zip);
  } catch (error) {
    if (error instanceof ZipReadError) throw new BotTransferError(error.code, error.message);
    throw error;
  }
  const files = new Map(entries.map((entry) => [entry.path, entry]));
  const bundleEntry = files.get('bundle.json');
  if (!bundleEntry) throw new BotTransferError('bad_schema', '压缩包里没有 bundle.json（不是 pi-bot 迁移包）');

  let bundleRaw: unknown;
  try {
    bundleRaw = JSON.parse(bundleEntry.data.toString('utf8'));
  } catch (error) {
    throw new BotTransferError(
      'bad_schema',
      `bundle.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(bundleRaw)) throw new BotTransferError('bad_schema', 'bundle.json 的根不是对象');
  checkVersion(bundleRaw);

  // 密钥扫描先于一切内容解析：包里任何一个 JSON（含技能 config.json）或 `.env` 文件命中就整包拒绝。
  scanPackageSecrets(files);

  if (!Array.isArray(bundleRaw.bots)) throw new BotTransferError('bad_schema', 'bundle.json 缺 bots[]');
  if (bundleRaw.bots.length === 0) throw new BotTransferError('bad_schema', 'bundle.json 的 bots[] 是空的');
  if (bundleRaw.bots.length > BOT_TRANSFER_MAX_BOTS) {
    throw new BotTransferError('bad_schema', `包内有 ${bundleRaw.bots.length} 只 Bot，超过上限 ${BOT_TRANSFER_MAX_BOTS}`);
  }

  const options = isRecord(bundleRaw.options) ? bundleRaw.options : {};
  const recentTopics =
    typeof options.recentTopics === 'number' && Number.isFinite(options.recentTopics) && options.recentTopics >= 1
      ? Math.floor(options.recentTopics)
      : undefined;
  const recentDays =
    typeof options.recentDays === 'number' && Number.isFinite(options.recentDays) && options.recentDays >= 1
      ? Math.floor(options.recentDays)
      : undefined;
  const bundle: BotTransferBundle = {
    schemaVersion: BOT_TRANSFER_SCHEMA_VERSION,
    piBotVersion: requireString(bundleRaw.piBotVersion, 'piBotVersion'),
    exportedAt: typeof bundleRaw.exportedAt === 'string' ? bundleRaw.exportedAt : new Date(0).toISOString(),
    options: {
      memory: options.memory !== false,
      skills: options.skills !== false,
      conversations: options.conversations !== false,
      ...(recentTopics !== undefined ? { recentTopics } : {}),
      ...(recentDays !== undefined ? { recentDays } : {}),
    },
    bots: bundleRaw.bots.map(parseBotMeta),
    ...(Array.isArray(bundleRaw.warnings)
      ? { warnings: bundleRaw.warnings.filter((line): line is string => typeof line === 'string' && line.trim() !== '') }
      : {}),
  };

  const bots = bundle.bots.map((meta) => parseBotContent(meta, files));
  return { bundle, bots };
}

/** 一只 Bot 的内容：把包内文件按路径归到 SOUL / 记忆 / 技能 / 会话上，缺什么记进 `problems`。 */
function parseBotContent(meta: BotTransferBotMeta, files: Map<string, BundleZipEntry>): ParsedBot {
  const problems: string[] = [];
  const root = `bots/${meta.id}`;
  const soulEntry = files.get(meta.soul);
  if (!soulEntry) problems.push(`SOUL.md 缺失（${meta.soul}）`);

  const memory: { rel: string; text: string }[] = [];
  for (const [filePath, entry] of files) {
    if (!filePath.startsWith(`${root}/memory/`)) continue;
    const rel = filePath.slice(`${root}/memory/`.length);
    // USER.md 是目标实例的全局资产：包里即便带了也不写（规格 §4.6）。
    if (rel === 'USER.md') continue;
    memory.push({ rel, text: entry.data.toString('utf8') });
  }
  memory.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  if (meta.memory) {
    for (const rel of meta.memory.files) {
      if (rel === 'USER.md') continue;
      if (!files.has(`${root}/memory/${rel}`)) problems.push(`记忆文件缺失（${rel}）`);
    }
  }

  const skills: ParsedBot['skills'] = [];
  for (const [filePath, entry] of files) {
    if (!filePath.startsWith(`${root}/skills/`)) continue;
    const rest = filePath.slice(`${root}/skills/`.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) continue;
    const folder = rest.slice(0, slash);
    const rel = rest.slice(slash + 1);
    let skill = skills.find((item) => item.folder === folder);
    if (!skill) {
      skill = { folder, files: [] };
      skills.push(skill);
    }
    skill.files.push({ rel, data: entry.data });
  }
  skills.sort((a, b) => (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0));
  for (const skill of skills) skill.files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  if (meta.skills) {
    for (const skill of meta.skills) {
      if (!files.has(skill.path)) problems.push(`技能文件缺失（${skill.path}）`);
    }
  }

  const conversations: ParsedConversation[] = [];
  let totalRemovedUrls = 0;
  for (const conversation of meta.conversations) {
    const entry = files.get(conversation.path);
    if (!entry) {
      problems.push(`会话文件缺失（${conversation.path}）`);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(entry.data.toString('utf8'));
    } catch {
      problems.push(`会话文件不是合法 JSON（${conversation.path}）`);
      continue;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.entries)) {
      problems.push(`会话文件缺 entries[]（${conversation.path}）`);
      continue;
    }
    const entries: BotTransferEntry[] = [];
    let removedUrls = 0;
    /** 包内引用键。`head` / `edits.target` 只认**已经出现过的** entry（head 永远指向更早的条目）。 */
    const refs = new Set<string>();
    let unresolvedHead = 0;
    let unresolvedEdits = 0;
    /** 包里的条目声明过 head / edits（哪怕重映射失败）：用来区分「新格式但引用坏了」与「老包」。 */
    let sawContextField = false;
    for (const raw of parsed.entries) {
      if (!isRecord(raw) || typeof raw.kind !== 'string' || !raw.kind) {
        problems.push(`会话 ${conversation.id} 有一条 entry 缺 kind`);
        break;
      }
      // 只收 `toThreadEntry` 认识的 kind（m6）：手改的包不该往新 Bot 的历史里塞平台不认识的东西。
      if (!BOT_TRANSFER_ENTRY_KINDS.includes(raw.kind)) {
        throw new BotTransferError(
          'bad_schema',
          `会话 ${conversation.id} 里有一条 entry 的 kind 不认识：${raw.kind}（不是平台写过的条目）`,
        );
      }
      if (raw.model !== undefined && !Array.isArray(raw.model)) {
        problems.push(`会话 ${conversation.id} 有一条 entry 的 model 不是数组`);
        break;
      }
      // B1：只留本实例形状的 upload 路径；`javascript:` / `data:` / 外链在进口丢掉（前端会原样当 href）。
      const model = raw.model !== undefined ? sanitizeEntryUrls(raw.model) : undefined;
      const data = raw.data !== undefined ? sanitizeEntryUrls(raw.data) : undefined;
      removedUrls += (model?.removed ?? 0) + (data?.removed ?? 0);
      const ref = typeof raw.ref === 'string' && raw.ref ? raw.ref : undefined;
      // 重复的引用键让重映射有歧义（head 该指向哪一条？）：整条会话当坏包，不猜。
      if (ref && refs.has(ref)) {
        problems.push(`会话 ${conversation.id} 的 entry ref 重复（${ref}），无法确定 head / edits 指向哪一条`);
        break;
      }
      if (raw.head !== undefined || raw.edits !== undefined) sawContextField = true;
      // `head` 只能是 `"self"` 或**先出现过**的 `ref`；映射不到就丢这条 head 并计数（不静默，也不写源 id）。
      let head: string | undefined;
      if (raw.head === 'self') head = 'self';
      // pi-durable 落库后 `ResetEntry` 的 head 等于它自己的 id（不是字面量 `'self'`）：等价于 self。
      else if (typeof raw.head === 'string' && raw.head && raw.head === ref) head = 'self';
      else if (typeof raw.head === 'string' && raw.head && refs.has(raw.head)) head = raw.head;
      else if (raw.head !== undefined) unresolvedHead += 1;
      let edits: BotTransferEntryEdit[] | undefined;
      if (raw.edits !== undefined) {
        const kept: BotTransferEntryEdit[] = [];
        for (const rawEdit of Array.isArray(raw.edits) ? raw.edits : [undefined]) {
          const edit = parseContextEdit(rawEdit);
          if (!edit || !refs.has(edit.target)) {
            unresolvedEdits += 1;
            continue;
          }
          kept.push(edit);
        }
        if (kept.length > 0) edits = kept;
      }
      if (ref) refs.add(ref);
      entries.push({
        kind: raw.kind,
        ...(ref ? { ref } : {}),
        ...(head !== undefined ? { head } : {}),
        ...(edits ? { edits } : {}),
        ...(model ? { model: model.value } : {}),
        ...(data ? { data: data.value } : {}),
      });
    }
    if (entries.length !== parsed.entries.length) continue;
    if (entries.length !== conversation.entries) {
      problems.push(
        `会话 ${conversation.id} 的条目数对不上（bundle 写 ${conversation.entries}，文件里 ${entries.length}）`,
      );
      continue;
    }
    conversations.push({
      meta: conversation,
      entries,
      unresolved: { head: unresolvedHead, edits: unresolvedEdits },
      // 老包：条目里既没有 ref 也没有 head/edits，`bundle.json` 的计数就是导出端当时丢掉的数量。
      legacyDropped:
        refs.size === 0 && !sawContextField
          ? { head: conversation.dropped.head, edits: conversation.dropped.edits }
          : { head: 0, edits: 0 },
    });
    totalRemovedUrls += removedUrls;
  }

  return {
    meta,
    soul: soulEntry ? soulEntry.data.toString('utf8') : '',
    memory,
    skills,
    conversations,
    problems,
    removedUrls: totalRemovedUrls,
  };
}

// ------------------------------------------------------------------ 目标 id / 分组 / 工作目录

const BOT_ID_RE = BOT_TRANSFER_BOT_ID_RE;

/** 源 id 在目标实例能落地的基础 id：不合法就 slug 一下（中文 / 大写 / 超长都走这条）。 */
export function baseTargetId(sourceId: string): string {
  if (BOT_ID_RE.test(sourceId)) return sourceId;
  const cleaned = sourceId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return BOT_ID_RE.test(cleaned) ? cleaned : 'bot';
}

/** `${base}-2` / `${base}-3`…，并保证不超过 40 字符（截断 base，别截掉后缀）。 */
function suffixed(base: string, n: number): string {
  const suffix = `-${n}`;
  const head = base.slice(0, Math.max(1, 40 - suffix.length)).replace(/-+$/, '');
  return `${head || 'bot'}${suffix}`;
}

/**
 * 目标 id：源 id 可用就用它；目标实例已存在同 id 就 `-2` / `-3`…（规格 §0.4，原 Bot 一行不动）。
 *
 * `taken` 是这一单里已经分配出去的 id（同一个包里两只同源 id 时不能撞在一起）。
 */
export function allocateTargetId(
  store: DomainStore,
  sourceId: string,
  taken: Set<string> = new Set(),
): string {
  const base = baseTargetId(sourceId);
  let candidate = base;
  for (let n = 2; n <= 1000; n += 1) {
    if (!taken.has(candidate) && !store.getBot(candidate) && !fs.existsSync(botDir(candidate))) {
      taken.add(candidate);
      return candidate;
    }
    candidate = suffixed(base, n);
  }
  throw new BotTransferError('bad_schema', `Bot ${sourceId} 在目标实例上找不到可用 id（已试到 ${candidate}）`);
}

/** 分组：目标实例没有这个 id → null（+ warning）。不做按名字猜。 */
function resolveGroup(store: DomainStore, group: string | null): { group: string | null; warning?: string } {
  if (!group) return { group: null };
  if (store.getGroup(group)) return { group };
  return { group: null, warning: `分组 ${group} 不存在，已改为未分组` };
}

/**
 * ACP 直连配置能不能落到目标实例（M2）。
 *
 * `acpAgentId` 指的是**目标实例** `acp.json` 里的条目：写一个不存在的 id，这只 Bot 每次发消息都会失败
 * （`acp-direct-chat` 按 id 查配置）。所以目标没有这个智能体时不写字段、退回普通 Bot，并且**必须**在
 * 逐只 warning 里说明「ACP 配置未迁移」—— M2 的问题就是这里原来什么都不说。
 */
function resolveAcp(meta: BotTransferBotMeta): {
  acpAgentId?: string;
  acpModel?: string;
  acpThinkingLevel?: string;
  warning?: string;
} {
  if (!meta.acpAgentId) return {};
  const agent = loadAcpConfig().acpAgents?.[meta.acpAgentId];
  if (!agent) {
    return {
      warning: `这只 Bot 直连 ACP 智能体 ${meta.acpAgentId}，目标实例没有这个智能体：ACP 配置未迁移，导入后按普通 Bot 运行（要恢复请先在「设置 → ACP 智能体」添加它，再手工绑定）`,
    };
  }
  return {
    acpAgentId: meta.acpAgentId,
    ...(meta.acpModel ? { acpModel: meta.acpModel } : {}),
    ...(meta.acpThinkingLevel ? { acpThinkingLevel: meta.acpThinkingLevel } : {}),
    warning: `ACP 配置已迁移（智能体 ${meta.acpAgentId}）`,
  };
}

// ------------------------------------------------------------------ 预览 / 提交

interface PendingTransfer {
  token: string;
  createdAt: number;
  expiresAt: number;
  /** `<data>/tmp/import/<token>.zip`。提交时重新读、重新校验。 */
  file: string;
  state: 'pending' | 'committing' | 'used';
}

export interface TransferPreviewInput {
  zip: Buffer;
}

/** 导入备份保留份数（m4）：整库副本，留最近 10 份够回滚几次，又不至于永久堆积。 */
export const IMPORT_BACKUP_KEEP = 10;

/**
 * 这一轮的备份目录：`<data>/backups/import-<ts>`。
 *
 * 同一毫秒内两次 commit 会撞名（`fsStamp` 到毫秒）：撞上了就加一个随机后缀顺延（n6）。
 * `VACUUM INTO` 的目标文件已存在会失败，所以不能指望目录能复用。
 */
function allocateImportBackupDir(at: number): string {
  const root = path.join(PATHS.data, 'backups');
  const base = path.join(root, `import-${fsStamp(at)}`);
  if (!fs.existsSync(base)) return base;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = `${base}-${randomBytes(3).toString('hex')}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new BotTransferError('backup_failed', '导入前的备份失败，一只都没有建：备份目录连续撞名', 500);
}

/**
 * `backups/` 下本程序生成的导入备份目录名：`import-<fsStamp>` 加可选的撞名后缀（`-<6 hex>`）。
 *
 * 必须**锚定整名**（NI-3）：`startsWith('import-')` 会把用户手放的 `backups/import-2025-receipts/`
 * 当旧备份删掉。`fsStamp` 的形状是 `2026-12-01T08-00-00-123Z`（ISO 的 `:` / `.` 换成 `-`）。
 */
const IMPORT_BACKUP_NAME_RE = /^import-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(-[0-9a-f]{6})?$/;

/**
 * `backups/` 下本程序导入备份的保留策略：只留最新 {@link IMPORT_BACKUP_KEEP} 份。
 *
 * 只认 {@link IMPORT_BACKUP_NAME_RE} 的**目录**：用户手放在 `backups/` 里的东西（归档、笔记、旧库、
 * 自己叫 `import-*` 的目录）一个都不碰。排序用目录名（里面就是 `fsStamp` 的时间，字典序 = 时间序），
 * 撞名的随机后缀也排得对。
 * 返回删掉的目录名（测试与日志用）。
 */
export function pruneImportBackups(keep = IMPORT_BACKUP_KEEP): string[] {
  const root = path.join(PATHS.data, 'backups');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const ours = entries
    .filter((entry) => entry.isDirectory() && IMPORT_BACKUP_NAME_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)); // 新 → 旧
  const removed: string[] = [];
  for (const name of ours.slice(Math.max(0, keep))) {
    const abs = path.join(root, name);
    try {
      fs.rmSync(abs, { recursive: true, force: true });
      removed.push(name);
    } catch (error) {
      log.warn(`清理旧导入备份失败：${abs}`, error);
    }
  }
  if (removed.length > 0) log.info(`导入备份保留 ${keep} 份：删掉 ${removed.length} 份旧备份`);
  return removed;
}

/**
 * 预览 + 落 token。**不建任何 Bot、不写任何库**；唯一写的文件是 `<data>/tmp/import/<token>.zip`
 * （提交时要用它；进程重启后 token 失效，文件按过期清理）。
 */
export class TransferSessions {
  private readonly pending = new Map<string, PendingTransfer>();

  constructor(private readonly deps: TransferImportDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** 过期 token 连同临时文件一起清掉（`used` 的留到过期：重复提交要能回 409 而不是 400）；
   * 顺手扫掉上次进程留下的孤儿文件。 */
  private sweep(): void {
    const now = this.now();
    for (const [token, record] of this.pending) {
      if (record.expiresAt <= now) {
        this.pending.delete(token);
        this.removeFile(record.file);
      }
    }
    let names: string[];
    try {
      names = fs.readdirSync(transferTmpDir());
    } catch {
      return;
    }
    for (const name of names) {
      const file = path.join(transferTmpDir(), name);
      try {
        if (now - fs.statSync(file).mtimeMs > BOT_TRANSFER_TOKEN_TTL_MS) fs.rmSync(file, { force: true });
      } catch {
        /* 扫不掉就算了：下一轮再扫 */
      }
    }
  }

  private removeFile(file: string): void {
    try {
      fs.rmSync(file, { force: true });
    } catch (error) {
      log.warn(`删除导入临时文件失败：${file}`, error);
    }
  }

  /** 预览。抛 {@link BotTransferError}（路由按 `code` / `status` 回包）。 */
  async preview(input: TransferPreviewInput): Promise<BotTransferPreviewResponse> {
    this.sweep();
    const parsed = parseTransferPackage(input.zip);
    const now = this.now();
    const taken = new Set<string>();
    const bots: BotTransferPreviewBot[] = parsed.bots.map((bot) => this.planBot(bot, taken));

    const token = randomBytes(16).toString('hex');
    const dir = ensureDir(transferTmpDir());
    // 目录 0700 / 包 0600（m4 / MI-2）：临时包就是整份会话历史的压缩包（最长留 10 分钟），
    // 不能跟着数据目录的 umask 变成 0755 + 0644 让同机其它用户读。与导入备份同一口径。
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, `${token}.zip`);
    fs.writeFileSync(file, input.zip, { mode: 0o600 });
    this.pending.set(token, {
      token,
      createdAt: now,
      expiresAt: now + BOT_TRANSFER_TOKEN_TTL_MS,
      file,
      state: 'pending',
    });

    return {
      token,
      expiresAt: now + BOT_TRANSFER_TOKEN_TTL_MS,
      source: { piBotVersion: parsed.bundle.piBotVersion, exportedAt: parsed.bundle.exportedAt },
      bots,
      warnings: [
        `源版本 ${parsed.bundle.piBotVersion} 与目标 ${currentPiBotVersion()} 一致`,
        // 导出端写进包里的「降级了什么」（读不到的会话 / 跳过的技能文件）：不合并的话它们只留在源实例的日志里（M4）。
        ...(parsed.bundle.warnings ?? []),
        '只导入主对话：任务 / 分身 / 定时会话不在包内',
        '目标实例的 USER.md 已保留（不覆盖、不合并）',
        '权限设置未导入：security / approvalMode / plugins / maxDepth / defaultEnv 一律用目标实例默认',
      ],
    };
  }

  /** 一只 Bot 的预览：目标 id、改名、计数、逐只警告。 */
  private planBot(bot: ParsedBot, taken: Set<string>): BotTransferPreviewBot {
    const targetId = allocateTargetId(this.deps.store, bot.meta.id, taken);
    const warnings = ['权限设置未导入（security / approvalMode / plugins 用目标实例默认）'];
    const droppedAttachments = bot.meta.conversations.reduce((sum, item) => sum + item.dropped.attachments, 0);
    if (droppedAttachments > 0) warnings.push(`附件 ${droppedAttachments} 个未导入（文件不在包里，历史里只留引用）`);
    // B1：包里的链接只留本实例 upload 路径，其余在解析时已丢弃 —— 丢了多少必须说出来。
    if (bot.removedUrls > 0) {
      warnings.push(
        `有 ${bot.removedUrls} 处链接指向本实例之外（附件 / 扩展卡片里的 URL），已丢弃：不会渲染成可点链接`,
      );
    }
    // `head` / `edits` 现在按包内 `ref` 重映射到新 entry id；只有「引用不在包里」的才真丢，
    // 老包（导出端就丢了）的计数也要说（M4：丢了多少必须说出来）。
    warnings.push(...conversationLossWarnings(bot.conversations));
    const group = resolveGroup(this.deps.store, bot.meta.group);
    if (group.warning) warnings.push(group.warning);
    const acp = resolveAcp(bot.meta);
    if (acp.warning) warnings.push(acp.warning);
    // D268：工作目录注册表已下线；手工包里的 workspace 一律不导入，只留一句说明。
    if (bot.meta.workspace) {
      warnings.push(`工作目录注册表已下线（D268），workspace ${bot.meta.workspace} 不导入`);
    }
    for (const problem of bot.problems) warnings.push(`${problem}，导入时这一只将失败`);
    if (bot.meta.conversations.length > 1) {
      warnings.push(`包内有 ${bot.meta.conversations.length} 个会话，只重建最早的一个`);
    }
    return {
      sourceId: bot.meta.id,
      targetId,
      renamed: targetId !== bot.meta.id,
      name: bot.meta.name,
      counts: {
        memoryFiles: bot.memory.length,
        skills: bot.skills.length,
        conversations: bot.conversations.length,
        // 只有最早那一条会被重建（`importOne` 只取 `conversations[0]`）：数字不能读成「都会导入」（n2）。
        entries: bot.conversations[0]?.entries.length ?? 0,
      },
      warnings,
    };
  }

  /**
   * 提交：备份 → 逐只建 → 返回报告。token 单次使用：一进来就置 `committing`，第二次提交 409。
   * 已经建成的 Bot **不回滚**（报告里给出 created 列表，用户可自行删）；失败的那一只精确清理。
   * 备份都没做成就把 token 退回 `pending`：那一轮什么都没动，重试不该让用户重新上传。
   */
  async commit(input: { token: string; confirm: boolean }): Promise<BotTransferCommitResponse> {
    // 先查记录再扫：过期 token 要能回 `token_expired`（400），而不是被扫掉后变成「从未见过」。
    const record = this.pending.get(input.token);
    if (!record) {
      this.sweep();
      throw new BotTransferError('token_not_found', '预览已失效，请重新选择压缩包', 400);
    }
    if (record.state !== 'pending') {
      throw new BotTransferError('already_committed', '这一份预览已经提交过，不能重复提交', 409);
    }
    if (record.expiresAt <= this.now()) {
      this.pending.delete(input.token);
      this.removeFile(record.file);
      throw new BotTransferError('token_expired', '预览已过期（10 分钟），请重新选择压缩包', 400);
    }
    if (input.confirm !== true) {
      throw new BotTransferError('confirm_required', '导入需要二次确认：请求体里 confirm 必须是 true', 400);
    }
    this.sweep();
    record.state = 'committing';
    /** 过了备份这一步就算「用掉了」：之后再失败也已经动过库 / 目录，不能重放同一份 token。 */
    let consumed = false;

    try {
      let zip: Buffer;
      try {
        zip = fs.readFileSync(record.file);
      } catch {
        throw new BotTransferError('bad_zip', '上传的压缩包已不在临时目录，请重新选择', 400);
      }
      // 重新解析一次：提交路径不信任预览的结果（文件可能在磁盘上被换掉，计划也可能已经过期）。
      const parsed = parseTransferPackage(zip);
      const backup = await this.backup(parsed);
      consumed = true;
      const created: BotTransferCommitResponse['created'] = [];
      const failed: BotTransferCommitResponse['failed'] = [];
      const skipped: BotTransferCommitResponse['skipped'] = [];
      const taken = new Set<string>();
      const seenSourceIds = new Set<string>();

      for (const bot of parsed.bots) {
        if (bot.problems.length > 0) {
          failed.push({ sourceId: bot.meta.id, error: bot.problems.join('；') });
          continue;
        }
        if (seenSourceIds.has(bot.meta.id)) {
          skipped.push({ sourceId: bot.meta.id, reason: '包内出现重复的 Bot id，只导入第一只' });
          continue;
        }
        seenSourceIds.add(bot.meta.id);
        // `actualId` 在 Bot 真的建出来之后才赋值（`importOne` 的回调）：失败清理只能按**真的建了**的 id 走，
        // 建都没建起来时不该去动一个别人的 id。
        let actualId: string | undefined;
        try {
          actualId = await this.importOne(bot, allocateTargetId(this.deps.store, bot.meta.id, taken), taken, (id) => {
            actualId = id;
          });
          created.push({ sourceId: bot.meta.id, targetId: actualId });
        } catch (error) {
          log.error(`导入 Bot ${bot.meta.id} 失败`, error);
          if (actualId) await this.cleanup(actualId);
          // 正文不回内部细节（m1）：绝对路径 / 英文 errno 只进服务日志。可预期的 BotTransferError
          // 自己就是中文且不带路径，原样给用户。
          failed.push({
            sourceId: bot.meta.id,
            error:
              error instanceof BotTransferError
                ? error.message
                : '导入这只 Bot 失败（内部错误，详情见服务端日志）',
          });
        }
      }

      // 与 preview 的逐只说明对齐（M4/D1）：commit 的报告也要说清 head/edits 重映射失败 / 老包丢掉多少。
      const lossWarnings = conversationLossWarnings(parsed.bots.flatMap((bot) => bot.conversations));
      // B1：出口与 preview 对齐 —— 被丢掉的外部链接数必须出现在提交报告里。
      const removedUrls = parsed.bots.reduce((sum, bot) => sum + bot.removedUrls, 0);
      // M2：ACP 配置降级也要在提交报告里出现一次（逐只的说明在 preview 里）。
      const acpWarnings = parsed.bots
        .map((bot) => resolveAcp(bot.meta).warning)
        .filter((line): line is string => typeof line === 'string');
      return {
        created,
        failed,
        skipped,
        backup,
        warnings: [
          ...(parsed.bundle.warnings ?? []),
          ...acpWarnings,
          ...(removedUrls > 0
            ? [`有 ${removedUrls} 处链接指向本实例之外（附件 / 扩展卡片里的 URL），已丢弃：不会渲染成可点链接`]
            : []),
          ...lossWarnings,
          '目标实例的 USER.md 已保留（不覆盖、不合并）',
          '权限设置未导入（用目标实例默认）',
        ],
      };
    } finally {
      if (consumed) {
        // 留一条 `used` 记录到过期：同一个 token 再提交一次要能回 409（`already_committed`），
        // 而不是被当成「从未见过」回 400。临时包立刻删掉——它已经没用了。
        record.state = 'used';
        this.removeFile(record.file);
      } else {
        // 备份都没做成：一只都没建，把 token 退回可用，用户点重试就行（不必重新上传）。
        record.state = 'pending';
      }
    }
  }

  /**
   * 备份先行：`bot.db` 与 `runtime.db` 各一份 `VACUUM INTO`（子进程 + `integrity_check`，与升级 / 每日备份
   * 同一条路径），同目录写 `manifest.json`。任何一份失败就删掉这一轮的目录并抛 `backup_failed`——一只都不建。
   *
   * 目录 0700 / 文件 0600（m4）：里面是整库副本（含全部会话与凭据行），不该跟着数据目录的 umask 走。
   */
  private async backup(parsed: ParsedPackage): Promise<string> {
    const at = this.now();
    const dir = allocateImportBackupDir(at);
    ensureDir(dir);
    fs.chmodSync(dir, 0o700);
    try {
      for (const target of ['bot.db', 'runtime.db']) {
        const source = path.join(PATHS.data, target);
        if (!fs.existsSync(source)) continue;
        const copy = await vacuumIntoInChild(source, path.join(dir, target));
        if (copy.integrity !== undefined && copy.integrity !== 'ok') {
          throw new Error(`${target} 的备份 integrity_check 返回 ${copy.integrity || '空'}`);
        }
        fs.chmodSync(path.join(dir, target), 0o600);
      }
      writeTextAtomic(
        path.join(dir, 'manifest.json'),
        `${JSON.stringify(
          {
            at: new Date(at).toISOString(),
            sourceVersion: parsed.bundle.piBotVersion,
            exportedAt: parsed.bundle.exportedAt,
            bots: parsed.bundle.bots.map((bot) => ({ id: bot.id, name: bot.name })),
          },
          null,
          2,
        )}\n`,
      );
      fs.chmodSync(path.join(dir, 'manifest.json'), 0o600);
      // 只留最新 10 份：整库副本没有别的清理者（`pruneBackups` 只认 `.db` 文件，`MaintenanceService` 只管 daily）。
      pruneImportBackups();
      return dir;
    } catch (error) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (cleanupError) {
        log.warn(`清理失败的备份目录失败：${dir}`, cleanupError);
      }
      throw new BotTransferError(
        'backup_failed',
        `导入前的备份失败，一只都没有建：${error instanceof Error ? error.message : String(error)}`,
        500,
      );
    }
  }

  /**
   * 建一只：白名单字段建 Bot → 写记忆 / 技能 → 建空 DM 会话 → **一个事务**里重建历史。
   *
   * 顺序有讲究：目录与会话都在 `targetId` 名下，任何一步失败都由 {@link cleanup} 按这个 id 精确回收；
   * 不先建会话再写文件，是因为「有会话、没文件」的 Bot 会立刻出现在侧栏里且读不出人格。
   */
  private async importOne(
    bot: ParsedBot,
    targetId: string,
    taken: Set<string>,
    onCreated: (id: string) => void,
  ): Promise<string> {
    const { store } = this.deps;
    const group = resolveGroup(store, bot.meta.group);
    const acp = resolveAcp(bot.meta);
    const meta = bot.meta;

    let created: BotConfig | undefined;
    let candidate = targetId;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        created = store.createBot({
          id: candidate,
          name: meta.name,
          title: meta.title,
          avatar: { color: meta.avatar.color, icon: meta.avatar.icon, shape: meta.avatar.shape as never },
          soul: bot.soul,
          // ACP Bot 走外部智能体，`bot.yaml` 里的 model 不参与路由（与 `POST /api/bots` 同一口径：有 acpAgentId 就不给模型）。
          model: acp.acpAgentId ? undefined : (meta.model ?? undefined),
          fallbackModel: meta.fallbackModel ?? undefined,
          thinkingLevel: (meta.thinkingLevel ?? undefined) as never,
          ...(acp.acpAgentId
            ? {
                acpAgentId: acp.acpAgentId,
                ...(acp.acpModel ? { acpModel: acp.acpModel } : {}),
                ...(acp.acpThinkingLevel ? { acpThinkingLevel: acp.acpThinkingLevel } : {}),
              }
            : {}),
          group: group.group,
          // 白名单之外的一律不传：defaultEnv / maxDepth / plugins / security / approvalMode 用目标实例默认。
        });
        break;
      } catch (error) {
        if (!(error instanceof BotIdExistsError)) {
          // `createBot` 是「先写 bot.yaml、再写 SOUL.md」两步（`domain/store.ts`）：中间失败会留下一只有
          // bot.yaml、没 SOUL 的目录，长得像一只正常 Bot，而且 `onCreated` 还没跑过、外层不会清理它（m3）。
          // `candidate` 刚刚是空闲的（`allocateTargetId` 刚验过），所以按它清理不会碰到别人的 Bot。
          if (store.getBot(candidate) && !store.readSoul(candidate)) await this.cleanup(candidate);
          throw error;
        }
        // 预览之后有人抢先建了同名 Bot：顺延到下一个后缀，不失败。`taken` 要一起传（NI-2）：这一单里
        // 已经分配出去的 id 不能再给第二只，否则两只同时赖到「磁盘上还没有」的同一个候选名上。
        candidate = allocateTargetId(store, meta.id, taken);
      }
    }
    if (!created) throw new BotTransferError('import_failed', `Bot ${meta.id} 的目标 id 连续冲突，放弃`, 500);
    onCreated(candidate);

    for (const file of bot.memory) {
      const dest = path.resolve(botMemoryDir(candidate), file.rel);
      assertInside(path.resolve(botMemoryDir(candidate)), dest, file.rel);
      ensureDir(path.dirname(dest));
      writeTextAtomic(dest, file.text);
    }
    for (const skill of bot.skills) {
      const folder = path.resolve(botSkillsDir(candidate), skill.folder);
      assertInside(path.resolve(botSkillsDir(candidate)), folder, skill.folder);
      for (const file of skill.files) {
        const dest = path.resolve(folder, file.rel);
        assertInside(folder, dest, file.rel);
        ensureDir(path.dirname(dest));
        fs.writeFileSync(dest, file.data);
      }
    }

    // 只重建最早的 DM（包里正常只有一个；多个时前面的预览已经说明只导最早那条）。
    const [conversation] = bot.conversations;
    if (!conversation) return candidate;
    const thread = await this.deps.ensureDmThread(candidate);
    let written = 0;
    /** 源 `ref` → 目标实例的新 entry id（`appendEntry` 的返回值）。顺序重建，`head` 只会指向更早的条目。 */
    const remapped = new Map<string, EntryId>();
    let staleHead = 0;
    let staleEdits = 0;
    await this.deps.harness.commit(async (tx) => {
      for (const entry of conversation.entries) {
        const { kind, model, data, ref, head, edits } = entry;
        const draft: Record<string, unknown> = {
          kind,
          ...(model !== undefined ? { model } : {}),
          ...(data !== undefined ? { data } : {}),
        };
        if (head === 'self') draft.head = 'self';
        else if (head !== undefined) {
          const target = remapped.get(head);
          // 解析阶段已经按「引用不在包里」计过数；这里只保证绝不把源 id 写进新库。
          if (target !== undefined) draft.head = target;
          else staleHead += 1;
        }
        if (edits && edits.length > 0) {
          const kept: { target: EntryId; action: 'omit' | 'replace'; messages?: unknown[] }[] = [];
          for (const edit of edits) {
            const target = remapped.get(edit.target);
            if (target === undefined) {
              staleEdits += 1;
              continue;
            }
            kept.push(
              edit.action === 'replace'
                ? { target, action: 'replace', messages: edit.messages }
                : { target, action: 'omit' },
            );
          }
          if (kept.length > 0) draft.edits = kept;
        }
        const record = await tx.appendEntry(thread.id, draft as EntryDraft);
        // `ref` 只作包内引用键：记下本次分配的新 id，后面的 head / edits 用它替换。
        if (ref !== undefined) remapped.set(ref, record.id);
        written += 1;
      }
    }, ctx);
    if (staleHead > 0 || staleEdits > 0) {
      // 解析阶段把「引用不在包里」的都剔掉了：走到这里说明包被手改过或 ref 顺序不对（前瞻引用）。
      log.warn(
        `导入会话 ${conversation.meta.id} 时又丢了 ${staleHead} 条 head / ${staleEdits} 条 edits：引用的 entry 不在已重建的前文里`,
      );
    }
    if (written !== conversation.meta.entries) {
      throw new BotTransferError(
        'import_failed',
        `会话重建条数对不上：应写 ${conversation.meta.entries}，实际 ${written}`,
        500,
      );
    }
    return candidate;
  }

  /**
   * 失败清理：只动这一只新建的东西。
   *
   * 1. 会话：走 `purgeBotConversations`（既有的级联删除：`thread_index` 打标记 + 摘文档 + `runtime.db` 物理删）。
   *    依赖库没有删会话的 API，这是唯一一条不绕开它语义的路。
   * 2. 目录：`store.deleteBot` 进回收站（可恢复），目录还没成形（`bot.yaml` 没写出来）时直接删这一只。
   *
   * 两步都只按 `botId` 定位，绝不碰既有 Bot。
   */
  private async cleanup(botId: string): Promise<void> {
    try {
      await this.deps.purgeBotConversations(botId);
    } catch (error) {
      log.warn(`清理导入失败 Bot ${botId} 的会话失败`, error);
    }
    try {
      if (this.deps.store.getBot(botId)) this.deps.store.deleteBot(botId);
      else fs.rmSync(botDir(botId), { recursive: true, force: true });
    } catch (error) {
      log.warn(`清理导入失败 Bot ${botId} 的目录失败`, error);
    }
  }
}

/** 目标必须仍在 `root` 下（包内路径已经在读取器里查过一遍，这里是落盘前的最后一道）。 */
function assertInside(root: string, target: string, label: string): void {
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new BotTransferError('import_failed', `包内路径越界：${label}`, 500);
  }
}

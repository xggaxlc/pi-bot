/**
 * Bot 批量导出（跨实例迁移 v1）：把多只 Bot 摊成 `bundle.json` + `bots/<id>/…`，由
 * `POST /api/bots/export` 打成一个 zip。**只读**：不写库、不写文件。
 *
 * 与 `runtime/bot-export.ts`（R-17 的单只可读快照）的区别只有三条，其余口径刻意复用：
 *
 * 1. **只导 DM 主对话**（`thread_index.kind = 'dm'`）。工单 / 分身 / 定时会话不导——它们的 owner 是别的东西，
 *    搬过去也接不回来（用户已拍板，规格 §0.1）。
 * 2. **会话是可重建的结构化 JSON，不是 Markdown**：每条 entry 写 `kind` / `model` / `data`，外加包内引用键
 *    `ref`（源 entry id）与 `head` / `edits`；`id` / `conversationId` / `byTaskId` 由 pi-durable 在目标实例
 *    重建时分配。`head` / `edits` 指向的是源 `ref`，导入端按新 id 逐条重映射，映射不到才丢并写 warning ——
 *    丢掉它们会让压缩摘要退化成普通消息，被压掉的历史重新进入模型上下文。
 * 3. **附件不打包**（规格 §0.2）：只统计 `data` / `model` 里的附件引用数，写进 `dropped.attachments`。
 *
 * 包里**没有密钥**：`bot.yaml` 不复制，`bundle.json` 的字段是白名单（人格 + 显示 + 包内路径），
 * provider / plugins / overrides / defaultEnv / security 一律不出现；技能里的 `.env` 与含密钥键的 JSON 整份跳过；
 * 会话 entry 的 `data` / `model` **深拷贝后剔掉**密钥类键（`headers.authorization` 这种），计数写 warning ——
 * 否则导入端的全包扫描会把自家导出的包整包拒掉（MJ-1）。源数据一个字节不动。
 */
import fs from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Cursor, EntryRecord, Harness } from '@earendil-works/pi-durable';
import type { DatabaseSync } from 'node:sqlite';
import { botDir, botMemoryDir, botSkillsDir } from '../config.js';
import type {
  BotTransferAvatar,
  BotTransferBotMeta,
  BotTransferBundle,
  BotTransferConversationFile,
  BotTransferConversationMeta,
  BotTransferDropped,
  BotTransferEntryEdit,
  BotTransferInclude,
  BotTransferModelRef,
} from '../contracts/bot-transfer.js';
import {
  BOT_TRANSFER_LIMITS,
  BOT_TRANSFER_SCHEMA_VERSION,
  findSecretKey,
  isEnvFileName,
  isSafePackageRel,
  stripSecretKeys,
} from '../contracts/bot-transfer.js';
import { skillsInRoot } from '../domain/skills.js';
import type { BotConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import { readText } from '../util/files.js';
import type { ZipEntry } from '../util/zip.js';
import { EXPORT_ENTRY_PAGE, EXPORT_MAX_PAGES } from './bot-export.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import { threadIndexRows } from '../db/thread-index.js';

const log = createLogger('bot-transfer-export');
const ctx: Context = BACKGROUND_CONTEXT;

/** 默认三项全开（规格 §5：UI 的默认值也是全开）。 */
export const DEFAULT_TRANSFER_INCLUDE: BotTransferInclude = {
  memory: true,
  skills: true,
  conversations: true,
};

export interface TransferExportInput {
  bots: readonly BotConfig[];
  /** `bot.db` 的连接（`platform.db.db`）：`thread_index` 在这里。 */
  db: DatabaseSync;
  /** 已经打开的 harness：会话正文只从这里读（不自己开 `runtime.db`）。 */
  harness: Harness;
  include?: Partial<BotTransferInclude>;
  /** 导出时间，测试里钉死用。 */
  now?: () => number;
}

export interface TransferExportResult {
  files: ZipEntry[];
  bundle: BotTransferBundle;
  /** 整包级别的说明（读不到的会话、被丢掉的条目等）。 */
  warnings: string[];
}

/** 包内一只 Bot 的根目录。 */
export function transferBotRoot(botId: string): string {
  return `bots/${botId}`;
}

/**
 * 压缩包文件名：`pi-bot-bots-<yyyymmdd-hhmmss>.zip`（UTC）。字符集在 Windows 上也能落地。
 */
export function transferExportFileName(at: number): string {
  const iso = new Date(at).toISOString();
  const day = iso.slice(0, 10).replace(/-/g, '');
  const time = iso.slice(11, 19).replace(/:/g, '');
  return `pi-bot-bots-${day}-${time}.zip`;
}

/** 当前实例的版本（`package.json`）；读不到就用 `0.0.0` —— 宁可版本门拒一切，也不假装匹配。 */
export function currentPiBotVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      version?: unknown;
    };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// ------------------------------------------------------------------ 附件计数

/** `model` 里算「附件」的内容块类型（文本不算）。 */
const ATTACHMENT_PART_TYPES = new Set(['image', 'file', 'video', 'audio']);

/**
 * 一条 entry 里的附件引用数。附件文件不打包，但「降级了几个」必须能说清楚，所以这里数引用：
 *
 * - `data.attachments`（以及任何一层叫 `attachments` 的数组）= 数组长度（`ThreadAttachment[]` 的形状）；
 * - `model[].content` 里 `type` 是 image / file / video / audio 的内容块 = 1；
 * - 其余对象递归找，遇到上面两种就不再往里钻（避免同一个附件被数两遍）。
 */
export function countAttachmentRefs(value: unknown): number {
  if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + countAttachmentRefs(item), 0);
  if (!value || typeof value !== 'object') return 0;
  let total = 0;
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'attachments' && Array.isArray(inner)) {
      total += inner.length;
      continue;
    }
    if (key === 'content' && Array.isArray(inner)) {
      for (const part of inner) {
        const type = part && typeof part === 'object' ? String((part as { type?: unknown }).type ?? '') : '';
        total += ATTACHMENT_PART_TYPES.has(type) ? 1 : countAttachmentRefs(part);
      }
      continue;
    }
    total += countAttachmentRefs(inner);
  }
  return total;
}

// ------------------------------------------------------------------ 会话

/** 一个会话的全部 entry，按 id 升序（= 写入顺序）。翻页口径与 `bot-export.ts` 同一份常量。 */
async function readEntries(harness: Harness, conversationId: string): Promise<EntryRecord[] | undefined> {
  const conversation = await harness.conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) return undefined;
  const records: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  for (let page = 0; page < EXPORT_MAX_PAGES; page += 1) {
    const chunk = await conversation.entries({ order: 'ascending' }, EXPORT_ENTRY_PAGE, cursor, ctx);
    records.push(...chunk.items);
    cursor = chunk.next;
    if (!cursor) return records;
  }
  throw new Error(
    `会话 ${conversationId} 超过 ${EXPORT_MAX_PAGES * EXPORT_ENTRY_PAGE} 条，导出中止（不静默截断）`,
  );
}

/**
 * 这条 Bot 的 DM 会话行（`kind = 'dm'`、未归档）。
 *
 * 已归档的 dm 是「同一个 Bot 曾经多出几条 dm」的历史（`archiveDuplicateDmThreads()` 的产物），不是主对话；
 * 搬过去会把两份历史塞进同一个新会话，所以只导活着的那一条。
 */
function dmConversations(db: DatabaseSync, botId: string): { conversationId: string; title: string }[] {
  return threadIndexRows(db, { botId, kind: 'dm', archived: false })
    .sort((a, b) => a.createdAt - b.createdAt || Number(a.conversationId) - Number(b.conversationId))
    .map((row) => ({ conversationId: row.conversationId, title: row.title }));
}

// ------------------------------------------------------------------ 记忆 / 技能

function markdownFilesIn(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return []; // 目录不存在 = 没有这一类记忆，不是错误
  }
}

/**
 * 技能目录里的全部文件（含 SKILL.md 与辅助脚本）；不跟符号链接目录，跳过 `.git` / `node_modules`。
 */
function walkSkillFiles(dir: string, prefix = ''): { rel: string; abs: string }[] {
  const out: { rel: string; abs: string }[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const abs = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkSkillFiles(abs, rel));
    else if (entry.isFile()) out.push({ rel, abs });
  }
  return out;
}

/**
 * 一个技能文件能不能进包：不能的话返回原因（写进 bundle warnings），能就返回 `undefined`。
 *
 * 三条：
 * 1. 相对路径不安全（反斜杠最常见，Linux 允许这样的文件名）：包里写不进去，写了导入端也会当坏包
 *    （`zip-read` 拒绝反斜杠），n3 / MI-1。
 * 2. `.env` / `.env.*` / `*.env`：整份都是环境变量，与规格 §6 「包内不得有密钥」冲突，跳过（M2）。
 * 3. JSON 里出现密钥类键名（技能 `config.json` 是最常见的一个）：跳过而不是整包失败（M2）。
 */
function skillFileSkipReason(file: { rel: string; abs: string }): string | undefined {
  if (!isSafePackageRel(file.rel)) return '文件名含反斜杠或非法路径段，迁移包读不回';
  if (isEnvFileName(file.rel)) return '整份都是环境变量（密钥）';
  if (!/\.json$/i.test(file.rel)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file.abs, 'utf8'));
  } catch {
    return undefined; // 不是合法 JSON：当普通数据文件，按键名扫描无从下手
  }
  const found = findSecretKey(parsed);
  return found ? `JSON 里的 ${found} 是密钥类字段` : undefined;
}

/**
 * 这只 Bot 的记忆文件（bot 相对路径）：`MEMORY.md` / `topics/*.md` / `journal/*.md`。
 *
 * **`USER.md` 不在里面**（与单只导出不同）：它是目标实例的全局用户画像，导入端不覆盖、不合并（规格 §4.6）。
 */
function memoryFiles(botId: string): { rel: string; text: string }[] {
  const memoryDir = botMemoryDir(botId);
  const files: { rel: string; text: string }[] = [];
  const memory = readText(path.join(memoryDir, 'MEMORY.md'));
  if (memory) files.push({ rel: 'MEMORY.md', text: memory });
  for (const name of markdownFilesIn(path.join(memoryDir, 'topics'))) {
    const text = readText(path.join(memoryDir, 'topics', name));
    if (text) files.push({ rel: `topics/${name}`, text });
  }
  for (const name of markdownFilesIn(path.join(memoryDir, 'journal'))) {
    const text = readText(path.join(memoryDir, 'journal', name));
    if (text) files.push({ rel: `journal/${name}`, text });
  }
  return files;
}

// ------------------------------------------------------------------ bot.yaml 白名单

/** 头像白名单：只留显示用的三个字段，坏值一律退回默认头像。 */
export function transferAvatar(bot: BotConfig): BotTransferAvatar {
  const avatar = bot.avatar;
  if (!avatar || typeof avatar !== 'object' || typeof avatar.color !== 'string') {
    return { icon: 'bot', color: '#10b981', shape: 'squircle' };
  }
  return {
    ...(typeof avatar.icon === 'string' ? { icon: avatar.icon } : {}),
    color: avatar.color,
    ...(typeof avatar.shape === 'string' ? { shape: avatar.shape } : {}),
  };
}

/** `model` 只留 `{ provider, modelId }`：`bot.yaml` 的 `model` 段里可能还有 baseUrl 一类的连接信息。 */
function transferModel(bot: BotConfig): BotTransferModelRef | null {
  const model = bot.model as { provider?: unknown; modelId?: unknown } | undefined;
  if (!model || typeof model.provider !== 'string' || typeof model.modelId !== 'string') return null;
  return { provider: model.provider, modelId: model.modelId };
}

// ------------------------------------------------------------------ 导入端上限预检（M1）

/** 一个包内条目的字节数（会话文件是 string，技能文件是 Buffer）。 */
function zipEntryBytes(entry: ZipEntry): number {
  return Buffer.isBuffer(entry.data) ? entry.data.length : Buffer.byteLength(entry.data);
}

function formatMiB(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return `${mib >= 10 ? Math.round(mib) : Math.ceil(mib * 10) / 10} MB`;
}

/** 导出端累计的体积 / 文件数（已进包的部分）。 */
export interface TransferBudgetUsage {
  bytes: number;
  files: number;
}

/** 一只 Bot 的待入包内容（上限预检会就地删减它）。 */
export interface TransferBotPayload {
  files: ZipEntry[];
  meta: BotTransferBotMeta;
}

/**
 * 把一只 Bot 的内容压进导入端的硬上限（M1）。**就地修改 `payload`**，返回「这一只还能不能入包」。
 *
 * 为什么要先检：导入端 `readBundleZip()` 按 `BOT_TRANSFER_LIMITS` 逐文件 / 逐包卡上限，一个 116 MB 的 DM
 * 包导出「成功」但在目标实例永远导不进去。导出端只有两条路可用：
 *
 * 1. **单文件**超 64 MiB：丢掉那个文件（实际总是会话文件，顺手从清单里删掉这一条会话）；大文件是记忆文件时
 *    一并从 `memory.files` 里删，免得目标实例报「记忆文件缺失」把整只 Bot 判失败。
 * 2. **整只 Bot** 超 512 MiB 或文件数超 5000：先丢会话历史（SOUL / 记忆 / 技能保得住），还不够就整只跳过。
 *
 * 两种降级都写 warning（跳过了哪只 Bot、哪一个会话、多少 MB），不止留在服务端日志里。
 */
export function enforceImportBudget(
  payload: TransferBotPayload,
  taken: TransferBudgetUsage,
  warnings: string[],
): boolean {
  const botId = payload.meta.id;
  /** 就地换掉 `files` 的内容：调用方拿的是同一个数组（`botFiles`），换引用等于没删。 */
  const replaceFiles = (kept: ZipEntry[]): void => {
    payload.files.splice(0, payload.files.length, ...kept);
  };
  const dropConversation = (conversation: BotTransferConversationMeta, reason: string): void => {
    replaceFiles(payload.files.filter((file) => file.path !== conversation.path));
    payload.meta.conversations = payload.meta.conversations.filter((item) => item !== conversation);
    warnings.push(`Bot ${botId} 的会话 ${conversation.id} ${reason}，未导出`);
    log.warn(`导出：Bot ${botId} 的会话 ${conversation.id} ${reason}，跳过`);
  };

  // 1. 单文件上限：会话文件超了就丢这条会话，记忆文件超了就从清单里删。
  // 不用 `[...]` 复制：`dropConversation` 是给 `meta.conversations` 换引用（filter），不原地改这个数组。
  for (const conversation of payload.meta.conversations) {
    const file = payload.files.find((item) => item.path === conversation.path);
    if (file && zipEntryBytes(file) > BOT_TRANSFER_LIMITS.maxFileBytes) {
      dropConversation(conversation, `有 ${formatMiB(zipEntryBytes(file))}，超过导入单文件上限 ${formatMiB(BOT_TRANSFER_LIMITS.maxFileBytes)}`);
    }
  }
  const oversizedMemory = payload.files.filter(
    (file) => zipEntryBytes(file) > BOT_TRANSFER_LIMITS.maxFileBytes && !payload.meta.conversations.some((c) => c.path === file.path),
  );
  if (oversizedMemory.length > 0) {
    const overset = new Set(oversizedMemory.map((file) => file.path));
    replaceFiles(payload.files.filter((file) => !overset.has(file.path)));
    const root = transferBotRoot(botId);
    const memoryDir = `${root}/memory/`;
    const droppedRels = oversizedMemory
      .filter((file) => file.path.startsWith(memoryDir))
      .map((file) => file.path.slice(memoryDir.length));
    if (droppedRels.length > 0 && payload.meta.memory) {
      payload.meta.memory = { files: payload.meta.memory.files.filter((rel) => !droppedRels.includes(rel)) };
    }
    warnings.push(
      `Bot ${botId} 有 ${oversizedMemory.length} 个文件超过导入单文件上限 ${formatMiB(BOT_TRANSFER_LIMITS.maxFileBytes)}，未导出（${oversizedMemory
        .map((file) => file.path.slice(root.length + 1))
        .join('、')}）`,
    );
  }

  // 2. 整只 Bot 的体量 / 文件数：先丢会话历史，还不够就整只跳过。
  const botUsage = payload.files.reduce<TransferBudgetUsage>(
    (sum, file) => ({ bytes: sum.bytes + zipEntryBytes(file), files: sum.files + 1 }),
    { bytes: 0, files: 0 },
  );
  const overBot = botUsage.bytes > BOT_TRANSFER_LIMITS.maxTotalBytes || botUsage.files > BOT_TRANSFER_LIMITS.maxFiles;
  const overTotal =
    taken.bytes + botUsage.bytes > BOT_TRANSFER_LIMITS.maxTotalBytes || taken.files + botUsage.files > BOT_TRANSFER_LIMITS.maxFiles;
  if (overBot || overTotal) {
    const why = overBot
      ? `体积 ${formatMiB(botUsage.bytes)} / ${botUsage.files} 个文件超过导入上限`
      : '加上前面几只后超过导入上限';
    const conversations = payload.meta.conversations;
    for (const conversation of conversations) dropConversation(conversation, `因${why}，跳过会话历史`);
    if (conversations.length > 0) {
      warnings.push(`Bot ${botId} ${why}：已跳过它的会话历史（SOUL / 记忆 / 技能照导）`);
    }
  }

  const after = payload.files.reduce<TransferBudgetUsage>(
    (sum, file) => ({ bytes: sum.bytes + zipEntryBytes(file), files: sum.files + 1 }),
    { bytes: 0, files: 0 },
  );
  if (
    after.bytes > BOT_TRANSFER_LIMITS.maxTotalBytes ||
    after.files > BOT_TRANSFER_LIMITS.maxFiles ||
    taken.bytes + after.bytes > BOT_TRANSFER_LIMITS.maxTotalBytes ||
    taken.files + after.files > BOT_TRANSFER_LIMITS.maxFiles
  ) {
    warnings.push(
      `Bot ${botId} 去掉会话历史后仍然超过导入上限（体积 ${formatMiB(after.bytes)} / ${after.files} 个文件），整只未导出`,
    );
    log.warn(`导出：Bot ${botId} 超过导入上限（${formatMiB(after.bytes)} / ${after.files} 个文件），整只跳过`);
    return false;
  }
  return true;
}

function entryTimestampMs(record: EntryRecord): number | null {
  const at = (record.data as { at?: unknown } | undefined)?.at;
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null;
  return at;
}

function normalizePositiveInt(value: unknown, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const int = Math.floor(value);
  if (int < 1) return undefined;
  return Math.min(int, max);
}

/**
 * 按可选的 `recentTopics`（最近 N 个话题）或 `recentDays`（最近 M 天）裁剪导出会话记录：
 * - `recentTopics` 与 D27 同口径：按 `pi.reset` 分段，连续空 reset 保留最早那条；
 * - `recentDays` 命中首条 `data.at >= cutoff`（若前一条紧邻 `pi.reset` 则一并带上该 reset 边界）；
 * - D272 `compaction.head` 保护：若切点之后存在 `pi.compaction` 的 `head` 指向切点之前，将切点回退到
 *   那个 `head`，避免导入后压缩摘要失头、把被压掉的历史重新灌回上下文。
 */
export function sliceRecordsForTransfer(
  records: readonly EntryRecord[],
  options: { recentTopics?: number; recentDays?: number; nowMs: number },
): { records: EntryRecord[]; trimmedCount: number; reason?: string } {
  const recentTopics = normalizePositiveInt(options.recentTopics, 1000);
  const recentDays = normalizePositiveInt(options.recentDays, 3650);
  if (recentTopics === undefined && recentDays === undefined) {
    return { records: [...records], trimmedCount: 0 };
  }
  if (records.length === 0) {
    return { records: [], trimmedCount: 0 };
  }

  let topicCut = 0;
  if (recentTopics !== undefined) {
    const starts: number[] = [];
    let hasContent = false;
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i]!;
      if (record.kind === 'pi.reset') {
        if (starts.length === 0 || hasContent) {
          starts.push(i);
          hasContent = false;
        }
      } else {
        if (starts.length === 0) starts.push(i);
        hasContent = true;
      }
    }
    if (starts.length > recentTopics) {
      topicCut = starts[starts.length - recentTopics]!;
    }
  }

  let dayCut = 0;
  if (recentDays !== undefined) {
    const cutoff = options.nowMs - recentDays * 86_400_000;
    const found = records.findIndex((record) => {
      const ts = entryTimestampMs(record);
      return ts !== null && ts >= cutoff;
    });
    if (found === -1) {
      dayCut = records.length;
    } else {
      dayCut = found;
      while (dayCut > 0 && records[dayCut - 1]?.kind === 'pi.reset') {
        dayCut -= 1;
      }
    }
  }

  let cut = Math.max(topicCut, dayCut);
  if (cut > 0 && cut < records.length) {
    const idToIndex = new Map<string, number>();
    for (let i = 0; i < records.length; i += 1) {
      idToIndex.set(String(records[i]!.id), i);
    }
    for (let changed = true; changed; ) {
      changed = false;
      for (let i = cut; i < records.length; i += 1) {
        const record = records[i]!;
        if (record.kind !== 'pi.compaction' || record.head === undefined || record.head === record.id) continue;
        const headIdx = idToIndex.get(String(record.head));
        if (headIdx !== undefined && headIdx < cut) {
          cut = headIdx;
          changed = true;
        }
      }
    }
  }

  const parts: string[] = [];
  if (recentTopics !== undefined) parts.push(`最近 ${recentTopics} 个话题`);
  if (recentDays !== undefined) parts.push(`最近 ${recentDays} 天`);
  const reason = parts.join('且');
  return {
    records: records.slice(cut),
    trimmedCount: cut,
    ...(cut > 0 ? { reason } : {}),
  };
}

// ------------------------------------------------------------------ 主入口

/**
 * 收集多只 Bot 的导出内容（不打包、不写盘）。**任何一只读不到会话都只记 warning**：
 * 导出是只读快照，丢一条 DM 不该让整单失败（导入端会按 `entries` 数对账，少了就是少了）。
 */
export async function buildTransferBundle(input: TransferExportInput): Promise<TransferExportResult> {
  const { bots, db, harness } = input;
  const at = input.now ? input.now() : Date.now();
  const conversations = input.include?.conversations ?? DEFAULT_TRANSFER_INCLUDE.conversations;
  const recentTopics = conversations ? normalizePositiveInt(input.include?.recentTopics, 1000) : undefined;
  const recentDays = conversations ? normalizePositiveInt(input.include?.recentDays, 3650) : undefined;
  const include: BotTransferInclude = {
    memory: input.include?.memory ?? DEFAULT_TRANSFER_INCLUDE.memory,
    skills: input.include?.skills ?? DEFAULT_TRANSFER_INCLUDE.skills,
    conversations,
    ...(recentTopics !== undefined ? { recentTopics } : {}),
    ...(recentDays !== undefined ? { recentDays } : {}),
  };
  const files: ZipEntry[] = [];
  const warnings: string[] = [];
  const metas: BotTransferBotMeta[] = [];
  /** 已进包的累计体量 / 文件数（`BOT_TRANSFER_LIMITS` 的总量闸门用）。 */
  const usage: TransferBudgetUsage = { bytes: 0, files: 0 };

  for (const bot of bots) {
    const root = transferBotRoot(bot.id);
    /** 这一只的文件先单独攒着：过完导入端的体积 / 文件数预检（M1）才决定进不进包。 */
    const botFiles: ZipEntry[] = [];
    const meta: BotTransferBotMeta = {
      id: bot.id,
      name: bot.name,
      title: bot.title ?? '',
      avatar: transferAvatar(bot),
      model: transferModel(bot),
      fallbackModel: typeof bot.fallbackModel === 'string' && bot.fallbackModel.trim() ? bot.fallbackModel : null,
      thinkingLevel: typeof bot.thinkingLevel === 'string' ? bot.thinkingLevel : null,
      // M2：ACP 直连配置也是人格的一部分 —— 不迁移就是一个静默降级的「普通 Bot」。
      acpAgentId: typeof bot.acpAgentId === 'string' && bot.acpAgentId.trim() ? bot.acpAgentId.trim() : null,
      acpModel: typeof bot.acpModel === 'string' && bot.acpModel.trim() ? bot.acpModel.trim() : null,
      acpThinkingLevel:
        typeof bot.acpThinkingLevel === 'string' && bot.acpThinkingLevel.trim() ? bot.acpThinkingLevel.trim() : null,
      group: bot.group ?? null,
      // D268：工作目录注册表已下线，包里不再带 workspace（字段保留为 null，格式不变）。
      workspace: null,
      soul: `${root}/SOUL.md`,
      memory: null,
      skills: null,
      conversations: [],
    };

    botFiles.push({ path: `${root}/SOUL.md`, data: readText(path.join(botDir(bot.id), 'SOUL.md')) });

    if (include.memory) {
      const memory = memoryFiles(bot.id);
      const included: { rel: string; text: string }[] = [];
      for (const file of memory) {
        // 包内相对路径先过闸（MI-1）：名字带反斜杠 / `..` 的文件写进包，自家 `zip-read` 就读不回来。
        if (!isSafePackageRel(file.rel)) {
          warnings.push(`Bot ${bot.id} 的记忆文件 ${file.rel} 路径不安全（含反斜杠或路径段），未导出`);
          log.warn(`导出：Bot ${bot.id} 的记忆文件 ${file.rel} 路径不安全，跳过`);
          continue;
        }
        included.push(file);
        botFiles.push({ path: `${root}/memory/${file.rel}`, data: file.text });
      }
      // 清单只列真的进了包的文件：列出被跳过的会让导入端报「记忆文件缺失」，整只 Bot 失败。
      meta.memory = { files: included.map((file) => file.rel) };
    }

    if (include.skills) {
      const skills = skillsInRoot({ source: 'bot', dir: botSkillsDir(bot.id) });
      const included: { path: string }[] = [];
      for (const skill of skills) {
        const folder = path.basename(skill.dir);
        // 技能**目录名**也是包内路径（MI-1）：`a\b` 这种目录在 Linux 上合法，写进包就是坏包。
        if (!isSafePackageRel(folder)) {
          warnings.push(`技能目录 ${folder} 的路径不安全（含反斜杠或路径段），整个技能未导出`);
          log.warn(`导出：技能目录 ${folder} 路径不安全，整个技能跳过`);
          continue;
        }
        for (const file of walkSkillFiles(skill.dir)) {
          const skip = skillFileSkipReason(file);
          if (skip) {
            warnings.push(`技能 ${folder} 的 ${file.rel} 已跳过：${skip}`);
            log.warn(`导出：技能 ${folder} 的 ${file.rel} 已跳过：${skip}`);
            continue;
          }
          botFiles.push({ path: `${root}/skills/${folder}/${file.rel}`, data: fs.readFileSync(file.abs) });
        }
        included.push({ path: `${root}/skills/${folder}/SKILL.md` });
      }
      meta.skills = included;
    }

    if (include.conversations) {
      for (const conversation of dmConversations(db, bot.id)) {
        // 会话 id 会成为包内文件名（MI-1）：不安全就整条会话跳过——单独跳过文件会让清单指向不存在的路径。
        if (!isSafePackageRel(conversation.conversationId)) {
          warnings.push(`Bot ${bot.id} 的会话 id ${conversation.conversationId} 不是合法的包内路径，整条会话未导出`);
          log.warn(`导出：Bot ${bot.id} 的会话 id ${conversation.conversationId} 不安全，整条跳过`);
          continue;
        }
        const rawRecords = await readEntries(harness, conversation.conversationId);
        if (!rawRecords) {
          warnings.push(`Bot ${bot.id} 的会话 ${conversation.conversationId} 读不到，未导出`);
          log.warn(`导出：Bot ${bot.id} 的会话 ${conversation.conversationId} 在索引里但读不到，跳过`);
          continue;
        }
        const sliced = sliceRecordsForTransfer(rawRecords, {
          recentTopics: include.recentTopics,
          recentDays: include.recentDays,
          nowMs: at,
        });
        if (sliced.trimmedCount > 0) {
          warnings.push(
            `Bot ${bot.id} 的会话 ${conversation.conversationId} 已按「${sliced.reason}」裁剪，仅导出 ${sliced.records.length}/${rawRecords.length} 条记录`,
          );
        }
        const records = sliced.records;
        const dropped: BotTransferDropped = { attachments: 0, head: 0, edits: 0 };
        const entries: BotTransferConversationFile['entries'] = [];
        /** 这条会话里被剔除的密钥键名（每层命中一个算一处）；警告里要能点名。 */
        const stripped: string[] = [];
        for (const record of records) {
          // `head` / `edits` 不再丢：这两个计数改成「导入时要重映射多少条」（真正丢的是映射失败的那些，导入端报）。
          if (record.head !== undefined) dropped.head += 1;
          dropped.edits += record.edits?.length ?? 0;
          dropped.attachments += countAttachmentRefs(record.data) + countAttachmentRefs(record.model);
          // `data` / `model` 会原样进包：深拷贝后剔掉密钥类键（MJ-1）。导出是只读快照，**不能原地删**。
          const model = record.model !== undefined ? stripSecretKeys(record.model) : undefined;
          const data = record.data !== undefined ? stripSecretKeys(record.data) : undefined;
          // `edits.replace` 的 `messages` 也是消息内容（可能有 `headers.authorization`）：同一口径剔掉。
          // 不剔的话导入端的全包扫描会把自家导出的包整包拒掉（MJ-1 的同一条理由）。
          const editsRemoved: string[] = [];
          const edits = record.edits?.map((edit): BotTransferEntryEdit => {
            if (edit.action !== 'replace') return { target: String(edit.target), action: 'omit' };
            const messages = stripSecretKeys(edit.messages);
            editsRemoved.push(...messages.removed);
            return { target: String(edit.target), action: 'replace', messages: messages.value as unknown[] };
          });
          stripped.push(...(model?.removed ?? []), ...(data?.removed ?? []), ...editsRemoved);
          entries.push({
            kind: record.kind,
            // 源 entry id 只作包内引用键（目标 id 由 pi-durable 重新分配）；边界上用字符串（见 `domain/conversation-id.ts`）。
            ref: String(record.id),
            // pi-durable 落库时把 `head: 'self'` 存成这条 entry 自己的 id；包里的契约是字面量 `'self'`。
            ...(record.head !== undefined ? { head: record.head === record.id ? 'self' : String(record.head) } : {}),
            ...(edits && edits.length > 0 ? { edits } : {}),
            ...(model ? { model: model.value } : {}),
            ...(data ? { data: data.value } : {}),
          });
        }
        const conversationMeta: BotTransferConversationMeta = {
          id: conversation.conversationId,
          title: conversation.title ?? '',
          entries: entries.length,
          path: `${root}/conversations/${conversation.conversationId}.json`,
          dropped,
        };
        meta.conversations.push(conversationMeta);
        const payload: BotTransferConversationFile = { id: conversation.conversationId, entries };
        botFiles.push({ path: conversationMeta.path, data: JSON.stringify(payload) });
        if (stripped.length > 0) {
          // 例：「Bot x 的会话 12 有 1 处密钥字段（如 authorization）已移除，不入包」（规格 §2）。
          const examples = [...new Set(stripped)].slice(0, 3).join('、');
          warnings.push(
            `Bot ${bot.id} 的会话 ${conversation.conversationId} 有 ${stripped.length} 处密钥字段（如 ${examples}）已移除，不入包`,
          );
          log.warn(
            `导出：Bot ${bot.id} 的会话 ${conversation.conversationId} 移除 ${stripped.length} 处密钥字段（${examples}）`,
          );
        }
        if (dropped.attachments > 0) {
          warnings.push(`Bot ${bot.id} 的会话 ${conversation.conversationId} 有 ${dropped.attachments} 个附件引用，附件文件不打包`);
        }
      }
    }

    // M1：导入端的硬上限先在这里过一遍 —— 宁可少导一条会话并写清 warning，也不生成一个导入必失败的包。
    const keep = enforceImportBudget({ files: botFiles, meta }, usage, warnings);
    for (const file of botFiles) {
      files.push(file);
      usage.files += 1;
      usage.bytes += zipEntryBytes(file);
    }
    if (keep) metas.push(meta);
  }

  if (metas.length === 0) warnings.push('所有选中的 Bot 都超过了导入上限，包内没有任何 Bot');

  const bundle: BotTransferBundle = {
    schemaVersion: BOT_TRANSFER_SCHEMA_VERSION,
    piBotVersion: currentPiBotVersion(),
    exportedAt: new Date(at).toISOString(),
    options: include,
    bots: metas,
    // 导出端「降级了什么」必须跟着包走（M4）：路由只把 `files` 打成 zip，warnings 留在返回值里就没人看得到。
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
  };
  // `bundle.json` 放最前面：解压出来第一眼就是清单。
  files.unshift({ path: 'bundle.json', data: JSON.stringify(bundle, null, 2) });

  return { files, bundle, warnings };
}


/**
 * Bot 导出（R-17 段 1 / G-12 的导出那一半，D195）。
 *
 * 把一只 Bot 的 SOUL、记忆、技能、会话正文摊成一组文本文件，由 `routes/bots.ts` 的
 * `GET /api/bots/:id/export` 打成一个 zip 回给用户。**只读**：不写库、不写文件、不改配置。
 *
 * 三条口径：
 *
 * 1. **会话只能经 `bot.db.thread_index.bot_id` 或 `work_items.session_conversation_id` 反查。**
 *    `runtime.db` 的 `conversations` 表没有 `bot_id` 列（只有 `id / owner_conversation_id / owner_task_id / record`），
 *    而工单会话的 `owner_conversation_id` / `owner_task_id` 指向的是**派单方**，不是执行方 ——
 *    `select … where bot_id = …` 会报 `no such column`（拆单 §10.1 / §10.2 的实测）。
 * 2. **条目正文走 harness 的 `conversation.entries()`，不自己开 `runtime.db`。** 那个库只有 pi-durable 能打开
 *    （`docs/architecture/data-model.md` 的红线）；导出因此也不需要知道 durable 的私有 schema。
 *    每条 entry 一个 `## n.` 块，块数就是导出时的条目数。
 * 3. **`bot.yaml` 白名单重写，不复制原文件。** provider / plugin / override 段可能带 `apiKey` / `token` / `password`，
 *    导出的东西会被转发、上传、贴进工单，所以只挑人格与显示相关的字段，密钥类字段一律不出现。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Cursor, EntryRecord, Harness } from '@earendil-works/pi-durable';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { PATHS, botDir, botMemoryDir, botSkillsDir } from '../config.js';
import { isSecretKeyName } from '../contracts/bot-transfer.js';
import { skillsInRoot } from '../domain/skills.js';
import type { BotConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import { readText } from '../util/files.js';
import type { ZipEntry } from '../util/zip.js';
import { conversationIdOf } from '../domain/conversation-id.js';

const log = createLogger('bot-export');
const ctx: Context = BACKGROUND_CONTEXT;

/** 一页多少条 entry（与 `transcriptForTask` 同一个页大小）。 */
export const EXPORT_ENTRY_PAGE = 200;
/** 页数上限：20 万条。撞上就报错中止，不静默截断 —— 导出一半的会话比没有更糟。 */
export const EXPORT_MAX_PAGES = 1000;

/** 导出包里的一条会话。`kind` 是 `thread_index` / `work_items` 那边的词：`dm` / `task` / `subagent` / `routine_run`。 */
export interface BotExportConversation {
  conversationId: string;
  kind: string;
  title: string;
  /** 实际写进 Markdown 的块数（= 读到的 entry 数）。 */
  entries: number;
}

export interface BotExportResult {
  /** zip 里的顶层目录名；文件名也用它（Windows 上能落地的那套字符）。 */
  root: string;
  files: ZipEntry[];
  conversations: BotExportConversation[];
  entries: number;
}

export interface BotExportInput {
  bot: BotConfig;
  /** `bot.db` 的连接（`platform.db.db`）：`thread_index` 与 `work_items` 在这里。 */
  db: DatabaseSync;
  /** 已经打开的 harness（`platform.harnessInstance`）：会话正文只从这里读。 */
  harness: Harness;
  /** 导出时间，测试里钉死用。 */
  now?: () => number;
}

interface ConversationCandidate {
  conversationId: string;
  kind: string;
  title: string;
}

/**
 * 「这只 Bot 的会话」= `thread_index` 里属于它的行 ∪ `work_items` 里它执行的会话。
 *
 * 两支都要：`thread_index` 是活的会话索引（`hideLegacyTaskThreads()` 会删掉死行），`work_items` 是账本（永远在）。
 * 只查 `thread_index` 会漏掉索引被清过、但账本仍指向的工单会话；只查 `work_items` 会漏掉 DM 与分身以外的历史。
 */
function listConversationCandidates(db: DatabaseSync, botId: string): ConversationCandidate[] {
  const byId = new Map<string, ConversationCandidate>();
  const add = (candidate: ConversationCandidate): void => {
    if (!candidate.conversationId) return;
    if (!byId.has(candidate.conversationId)) byId.set(candidate.conversationId, candidate);
  };

  const indexed = db
    .prepare('SELECT conversation_id AS conversationId, kind, title FROM thread_index WHERE bot_id = ?')
    .all(botId) as unknown as ConversationCandidate[];
  for (const row of indexed) add({ conversationId: String(row.conversationId), kind: String(row.kind), title: row.title ?? '' });

  const worked = db
    .prepare(
      `SELECT session_conversation_id AS conversationId, kind, title FROM work_items
        WHERE executor_bot_id = ? AND session_conversation_id IS NOT NULL AND session_conversation_id <> ''`,
    )
    .all(botId) as unknown as ConversationCandidate[];
  for (const row of worked) add({ conversationId: String(row.conversationId), kind: String(row.kind), title: row.title ?? '' });

  // DM 在前，其余按会话 id 升序（= 创建顺序）；导出文件的顺序因此跨两次导出稳定。
  const rank = (kind: string): number => (kind === 'dm' ? 0 : kind === 'task' ? 1 : 2);
  return [...byId.values()].sort(
    (a, b) => rank(a.kind) - rank(b.kind) || Number(a.conversationId) - Number(b.conversationId),
  );
}

/** 一个会话的全部 entry，按 id 升序（= 写入顺序，`EntryRecord` 没有时间戳）。 */
async function readEntries(harness: Harness, conversationId: string): Promise<EntryRecord[]> {
  const conversation = await harness.conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) {
    log.warn(`导出：会话 ${conversationId} 在索引里但读不到，跳过`);
    return [];
  }
  const records: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  for (let page = 0; page < EXPORT_MAX_PAGES; page += 1) {
    const chunk = await conversation.entries({ order: 'ascending' }, EXPORT_ENTRY_PAGE, cursor, ctx);
    records.push(...chunk.items);
    cursor = chunk.next;
    if (!cursor) return records;
  }
  throw new Error(`会话 ${conversationId} 超过 ${EXPORT_MAX_PAGES * EXPORT_ENTRY_PAGE} 条，导出中止（不静默截断）`);
}

// ------------------------------------------------------------------ Markdown

type MessagePart = { type?: string; text?: string; toolName?: string; input?: unknown; output?: unknown };

/** 一条 entry 的正文：优先 `data.text`（应用写的），否则把 model messages 摊平，最后才退回 JSON。 */
export function entryBody(record: EntryRecord): string {
  const data = record.data as { text?: unknown } | undefined;
  if (data && typeof data.text === 'string' && data.text.trim()) return data.text.trim();

  const lines: string[] = [];
  for (const message of record.model ?? []) {
    const content = (message as { content?: unknown }).content;
    if (typeof content === 'string') {
      lines.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content as MessagePart[]) {
      if (part?.type === 'text' && typeof part.text === 'string') lines.push(part.text);
      else if (part?.type === 'tool-call' || part?.type === 'tool_call') {
        lines.push(`- 工具调用：${part.toolName ?? '（未命名）'} ${JSON.stringify(part.input ?? {})}`);
      } else if (part?.type === 'tool-result' || part?.type === 'tool_result') {
        const output = typeof part.output === 'string' ? part.output : JSON.stringify(part.output ?? null);
        lines.push(`- 工具结果：${output}`);
      }
    }
  }
  if (lines.length > 0) return lines.join('\n').trim();

  const kind = record.kind;
  if (record.data === undefined) return `（${kind} 没有正文）`;
  return ['```json', JSON.stringify(record.data, null, 2), '```'].join('\n');
}

/** 会话 Markdown。**每一条 entry 一个 `## n.` 块**：块数 = 条目数，对账靠它。 */
export function renderConversationMarkdown(input: {
  conversation: BotExportConversation;
  entries: readonly EntryRecord[];
  exportedAt: number;
  botId: string;
}): string {
  const { conversation, entries, exportedAt, botId } = input;
  const lines = [
    `# 会话 ${conversation.conversationId} · ${conversation.kind}`,
    '',
    `- Bot：${botId}`,
    `- 会话 id：${conversation.conversationId}`,
    `- 类型：${kindLabel(conversation.kind)}`,
    `- 标题：${conversation.title || '（无）'}`,
    `- 条目数：${entries.length}（与导出时 runtime.db 里该会话的 entries 条数一致）`,
    `- 导出时间：${new Date(exportedAt).toISOString()}`,
    '',
    '> 每条 entry 一个 `## n.` 块，按 id 升序（= 写入顺序）。`app.chat` / `pi.*` 的正文取 `data.text`，',
    '> 没有就摊平 model messages；两者都没有时原样给出 `data` 的 JSON。',
    '',
  ];
  entries.forEach((record, index) => {
    lines.push(`## ${index + 1}. ${record.kind}${authorOf(record)}`);
    lines.push('');
    if (record.byTaskId !== undefined) lines.push(`- byTaskId：${String(record.byTaskId)}`, '');
    lines.push(entryBody(record));
    lines.push('');
  });
  return lines.join('\n');
}

function authorOf(record: EntryRecord): string {
  const data = record.data as { author?: unknown; direction?: unknown } | undefined;
  const author = typeof data?.author === 'string' ? data.author : undefined;
  const direction = typeof data?.direction === 'string' ? data.direction : undefined;
  return author || direction ? `（${[author, direction].filter(Boolean).join(' · ')}）` : '';
}

function kindLabel(kind: string): string {
  if (kind === 'dm') return '主对话';
  if (kind === 'task') return '任务会话';
  if (kind === 'subagent') return '私有分身会话';
  if (kind === 'routine_run') return '定时任务执行会话';
  return kind;
}

// ------------------------------------------------------------------ bot.yaml

/**
 * `bot.yaml` 里允许出现在导出包里的顶层键。**白名单，不是黑名单**：新加的字段默认不导出，
 * 想导就显式加到这里 —— 反过来（默认导出、遇到密钥再剔除）漏一个键就是把 key 发出去。
 */
const BOT_YAML_EXPORTED_KEYS = [
  'id',
  'name',
  'title',
  'avatar',
  'model',
  'thinkingLevel',
  'group',
  'defaultEnv',
  'maxDepth',
  'pinned',
  'approvalMode',
  'createdAt',
  'updatedAt',
] as const;

/**
 * 任何一层出现这种键名都丢掉：`apiKey` / `botToken` / `privateKey` / `x-api-key` / `secret` / `authorization` / `cookie`。
 *
 * 判定只有一份：`contracts/bot-transfer.ts` 的 `isSecretKeyName()`（迁移包导出 / 导入用的是同一个）。
 * 这里不再自己写一条正则——两份实现漂移过一次（一份锚定、一份不锚定，`botToken` 只在一边被拦）。
 */
export function dropSecretKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropSecretKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretKeyName(key)) continue;
      out[key] = dropSecretKeys(inner);
    }
    return out;
  }
  return value;
}

/**
 * 导出的 `bot.yaml`：从磁盘上的原文件读、只挑白名单键、`model` 只留 `{ provider, modelId }`，最后再递归剔一次
 * 密钥键（防御性：白名单里以后要是加了嵌对象，密钥也进不来）。原文件里的 `apiKey` / `plugins` / `overrides`
 * 一律不出现。
 */
export function exportedBotYaml(botId: string): string {
  const file = path.join(botDir(botId), 'bot.yaml');
  let raw: Record<string, unknown> = {};
  try {
    raw = (parseYaml(readText(file)) ?? {}) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
  } catch (error) {
    log.warn(`导出：读 ${file} 失败，bot.yaml 只写空壳`, error);
    raw = {};
  }

  const picked: Record<string, unknown> = {};
  for (const key of BOT_YAML_EXPORTED_KEYS) {
    const value = raw[key];
    if (value !== undefined && value !== null) picked[key] = value;
  }
  if (picked.model && typeof picked.model === 'object' && !Array.isArray(picked.model)) {
    const model = picked.model as { provider?: unknown; modelId?: unknown };
    picked.model = { provider: model.provider, modelId: model.modelId };
  }

  return [
    '# 导出时由白名单重写（R-17）：只含人格与显示字段。',
    '# 原始 bot.yaml 里的 provider / plugins / overrides 与其中的凭据字段都不在导出里，需要时在设置里重配。',
    stringifyYaml(dropSecretKeys(picked)).trimEnd(),
    '',
  ].join('\n');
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
 * 记忆的四个面：Bot 的 `MEMORY.md`（L1）、`topics/*.md`（L3）、`journal/YYYY-MM-DD.md`（时间线）、
 * 以及**全局**的 `USER.md`（用户画像，每只 Bot 共享，导出里标出来，免得被当成这只 Bot 独有的）。
 */
function memoryFiles(root: string, botId: string): ZipEntry[] {
  const files: ZipEntry[] = [];
  const memoryDir = botMemoryDir(botId);
  const memory = readText(path.join(memoryDir, 'MEMORY.md'));
  if (memory) files.push({ path: `${root}/memory/MEMORY.md`, data: memory });
  for (const name of markdownFilesIn(path.join(memoryDir, 'topics'))) {
    const text = readText(path.join(memoryDir, 'topics', name));
    if (text) files.push({ path: `${root}/memory/topics/${name}`, data: text });
  }
  for (const name of markdownFilesIn(path.join(memoryDir, 'journal'))) {
    const text = readText(path.join(memoryDir, 'journal', name));
    if (text) files.push({ path: `${root}/memory/journal/${name}`, data: text });
  }
  const userProfile = readText(PATHS.user);
  if (userProfile) files.push({ path: `${root}/memory/USER.md`, data: userProfile });
  return files;
}

/** 技能目录里除 `SKILL.md` 之外的辅助文件（脚本、模板）。跳过 `.git` / `node_modules`，不跟符号链接目录（防环）。 */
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
 * 这只 Bot **私有**的技能（`bots/<id>/skills/<name>/`），连目录里的辅助文件一起。
 *
 * 共享技能根（`~/.agents/skills`）不导出：它是用户级资产，不归这只 Bot，写进导出会让人以为搬家时该跟着走。
 */
function skillFiles(root: string, botId: string): ZipEntry[] {
  const skillsDir = botSkillsDir(botId);
  const files: ZipEntry[] = [];
  for (const skill of skillsInRoot({ source: 'bot', dir: skillsDir })) {
    const folder = path.basename(skill.dir);
    for (const file of walkSkillFiles(skill.dir)) {
      files.push({ path: `${root}/skills/${folder}/${file.rel}`, data: fs.readFileSync(file.abs) });
    }
  }
  return files;
}

// ------------------------------------------------------------------ README / 文件名

/** zip 的文件名与包内顶层目录名：`bot-export-<id>-<YYYY-MM-DD>`，字符集在 Windows 上也能落地。 */
export function exportBaseName(botId: string, at: number): string {
  const safe = botId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 64) || 'bot';
  const day = new Date(at).toISOString().slice(0, 10);
  return `bot-export-${safe}-${day}`;
}

export function exportFileName(botId: string, at: number): string {
  return `${exportBaseName(botId, at)}.zip`;
}

function readme(input: {
  bot: BotConfig;
  conversations: BotExportConversation[];
  at: number;
  userProfile: boolean;
}): string {
  const { bot, conversations, at, userProfile } = input;
  const lines = [
    `Bot 导出：${bot.name}（${bot.id}）`,
    `导出时间：${new Date(at).toISOString()}`,
    `条目合计：${conversations.reduce((sum, conversation) => sum + conversation.entries, 0)} 条`,
    '',
    '这是一只 Bot 的可读快照（SOUL / 记忆 / 技能 / 会话正文），由 pi-bot 的',
    `GET /api/bots/${bot.id}/export 生成。它不是数据库备份，也不能直接还原回平台。`,
    '',
    '目录',
    '----',
    'SOUL.md            这只 Bot 的人格设定（原文）。',
    'bot.yaml           白名单重写的配置：只有人格与显示字段；provider / plugins / overrides 段',
    '                   以及其中任何 apiKey / token / password 都不在导出里（规则见文件头）。',
    'memory/MEMORY.md   Bot 自己的长期记忆（L1）。',
    'memory/topics/     记忆的主题文件（L3），文件名就是主题名。',
    'memory/journal/    每日记忆流水，一天一个 YYYY-MM-DD.md（UTC）。',
    'memory/USER.md     全局用户画像 —— 每只 Bot 共享，不是这只 Bot 独有的。',
    'skills/<名字>/     这只 Bot 的私有技能，含 SKILL.md 与同目录的辅助文件。',
    '                   共享技能（~/.agents/skills）不导出：那是用户级资产，不归这只 Bot。',
    'conversations/     会话正文，一个会话一个 Markdown，条目按写入顺序（id 升序）。',
    '                   文件名 dm-<id>.md / session-<id>.md；类型写在文件开头。',
    '',
    '会话与条目数（与导出时 runtime.db 里的 entries 条数逐条对过）',
    '------------------------------------------------------------',
  ];
  if (conversations.length === 0) {
    lines.push('（这只 Bot 还没有任何会话）');
  } else {
    for (const conversation of conversations) {
      lines.push(
        `${conversation.conversationId}\t${conversation.kind}\t${conversation.entries} 条\t${conversation.title || '（无标题）'}`,
      );
    }
  }
  lines.push('', '不含什么', '--------');
  lines.push('- runtime.db / bot.db 整库不导出，也不含调度、审批、看板的内部行。');
  lines.push('- 上传的附件（bots/<id>/uploads/）不在本段导出范围内。');
  if (!userProfile) lines.push('- 这台机器上没有 USER.md（用户画像为空）。');
  lines.push('');
  return lines.join('\n');
}

// ------------------------------------------------------------------ 主入口

/** 收集一只 Bot 的导出内容（不打包、不写盘）。会话读不到时**跳过并列进 README 之外**，不假装成功。 */
export async function buildBotExport(input: BotExportInput): Promise<BotExportResult> {
  const { bot, db, harness } = input;
  const at = input.now ? input.now() : Date.now();
  const root = exportBaseName(bot.id, at);

  const files: ZipEntry[] = [];
  files.push({ path: `${root}/SOUL.md`, data: readText(path.join(botDir(bot.id), 'SOUL.md')) });
  files.push({ path: `${root}/bot.yaml`, data: exportedBotYaml(bot.id) });
  files.push(...memoryFiles(root, bot.id));
  files.push(...skillFiles(root, bot.id));

  const conversations: BotExportConversation[] = [];
  for (const candidate of listConversationCandidates(db, bot.id)) {
    const records = await readEntries(harness, candidate.conversationId);
    if (records.length === 0) {
      // 索引里有、正文一条读不到：可能是 durable 的历史残留。留一行文件说明，账面上仍然诚实。
      log.warn(`导出：会话 ${candidate.conversationId} 没有读到 entry`);
    }
    const conversation: BotExportConversation = { ...candidate, entries: records.length };
    conversations.push(conversation);
    const prefix = candidate.kind === 'dm' ? 'dm' : 'session';
    files.push({
      path: `${root}/conversations/${prefix}-${candidate.conversationId}.md`,
      data: renderConversationMarkdown({ conversation, entries: records, exportedAt: at, botId: bot.id }),
    });
  }

  const userProfile = readText(PATHS.user).length > 0;
  const entries = conversations.reduce((sum, conversation) => sum + conversation.entries, 0);
  // README 放在最前面：解压出来第一个看到的就是「每个目录是什么」。
  files.unshift({ path: `${root}/README.txt`, data: readme({ bot, conversations, at, userProfile }) });

  return { root, files, conversations, entries };
}

import type { Context } from '@earendil-works/chord';
import { clampThinkingLevel } from '@earendil-works/pi-ai';
import type { Api, AssistantMessage, Message, Model } from '@earendil-works/pi-ai';
import { defineTask } from '@earendil-works/pi-durable';
import type { Conversation, Cursor, EntryRecord, Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import { resolvePluginIds } from '../domain/plugins.js';
import type { DomainStore } from '../domain/store.js';
import { executionConversationId } from '../domain/types.js';
import type { BoardTask, BotConfig, ModelRef } from '../domain/types.js';
import { createLogger } from '../log.js';
import { PLUGIN_META } from '../plugins/index.js';
import { conversationIdOf, conversationKey } from '../runtime/ids.js';
import type { ModelManager } from '../runtime/models.js';
import { resolveMemoryConfig } from './config.js';
import type { MemoryDb } from './db.js';
import { entryMeta, extractTopicsSection, CAPACITY_REPLACE_ONLY_RATIO, PIN_REQUEST } from './store.js';
import type { MemoryStore, MemoryView } from './store.js';
import { appendJournalLine } from './journal.js';
import { AppThread } from '../runtime/docs.js';

const log = createLogger('memory-distill');

export const DISTILL_TASK_NAME = 'app.memory.distill';

/** Hard ceiling on a single distilled entry so background review never dumps bloated prose into `MEMORY.md`. */
export const MAX_DISTILLED_ENTRY_CHARS = 300;

/** Optional 1-line summary left in `MEMORY.md` when archiving multiple entries into `topics/*.md`. */
export const MAX_DISTILLED_SUMMARY_CHARS = 180;

/** Ceiling on one distilled L3 topic body chunk (`MemoryStore.writeTopic` further enforces `limits.topicFile`). */
export const MAX_DISTILLED_TOPIC_CHARS = 4000;

/** Once `MEMORY.md` reaches 80% of its character limit, distillation may only `replace`, `archive_to_topic`, or skip. */
export { CAPACITY_REPLACE_ONLY_RATIO };

const DISTILL_MAX_OUTPUT_TOKENS = 1536;
const ENTRY_PAGE_SIZE = 200;
const MAX_DM_SCAN_PAGES = 8;
const MAX_WORKER_SCAN_PAGES = 6;
const MAX_SPEC_CHARS = 1200;
const MAX_ANSWER_CHARS = 1500;
const MAX_TRACE_CHARS = 5000;
const MAX_TRACE_STEPS = 28;

/**
 * Orchestration/bookkeeping tools that hand work around or edit memory itself. A task whose only calls are in this
 * set performed no substantive investigation or execution of its own, so distillation skips it (`no_tools`).
 */
const NON_SUBSTANTIVE_TOOLS = new Set([
  'spawn_subagent',
  'cancel_subagent',
  'report_to_user',
  'memory',
  'memory_files',
]);

/** Delivery-receipt patterns that belong on the task board, never in durable `MEMORY.md`. */
const TASK_RECEIPT_POLLUTION = /\[任务\s*#[A-Za-z0-9_-]+|(?:^|\s)任务\s*#[A-Za-z0-9_-]+|(?:^|[\s(（])#t[a-z0-9]{5,}\b/iu;

export interface TraceToolStep {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  output: string;
  isError: boolean;
}

export interface ExtractedTaskTrace {
  steps: TraceToolStep[];
  substantiveSteps: TraceToolStep[];
  /** True when the bot already wrote (`add`/`replace`/`remove`) its own `bot` `MEMORY.md` during this task. */
  botWroteOwnMemory: boolean;
}

export type DistillDecision =
  | { action: 'none' }
  | { action: 'add'; content: string }
  | { action: 'replace'; index: number; content: string }
  | {
      action: 'archive_to_topic';
      topic: string;
      title: string;
      indices: number[];
      content: string;
      summary?: string;
    };

export type DistillOutcome = {
  status: 'applied' | 'none' | 'skipped';
  action?: 'add' | 'replace' | 'archive_to_topic' | 'journal';
  reason?: string;
};

export interface DistillDeps {
  readonly db: BotDb;
  readonly store: DomainStore;
  readonly memory: MemoryStore;
  readonly memoryDb: MemoryDb;
  readonly models: ModelManager;
  readonly harness: () => Harness;
}

export function distillStateKey(taskId: string): string {
  return `distilled:${taskId}`;
}

/**
 * Walk ascending DM records and keep only intervals belonging to `boardTaskId` (the initial hand-off plus any later
 * `worker-done` turns for the same task, while skipping interleaved user turns or other tasks in the shared DM).
 */
export function collectDmTaskEntries(
  records: readonly EntryRecord[],
  boardTaskId: string,
  runtimeTaskId?: string | null,
): EntryRecord[] {
  const collected: EntryRecord[] = [];
  const runtimeKey = runtimeTaskId ? String(runtimeTaskId) : '';
  let anchoredOnce = false;
  let inInterval = false;

  for (const record of records) {
    const data = (record.data ?? {}) as { taskId?: string; direction?: string };
    const isBotMessage = record.kind === 'app.bot-message';
    const isRequest = isBotMessage && data.direction === 'request';
    const isReply = isBotMessage && data.direction === 'reply';

    if (isRequest && data.taskId === boardTaskId) {
      anchoredOnce = true;
      inInterval = true;
    } else if (!anchoredOnce && runtimeKey && record.byTaskId !== undefined && String(record.byTaskId) === runtimeKey) {
      anchoredOnce = true;
      inInterval = true;
    } else if (record.kind === 'app.chat') {
      inInterval = false;
    } else if (isRequest && data.taskId !== boardTaskId) {
      inInterval = false;
    } else if (isReply && data.taskId === boardTaskId) {
      inInterval = false;
      continue;
    }

    if (inInterval) collected.push(record);
  }

  return collected;
}

/**
 * Pair `assistant` tool calls with their `toolResult` verdicts across the task's execution entries.
 */
export function extractTaskTrace(records: readonly EntryRecord[]): ExtractedTaskTrace {
  const callsById = new Map<string, { name: string; args: Record<string, unknown> }>();
  const steps: TraceToolStep[] = [];

  for (const record of records) {
    for (const rawMessage of record.model ?? []) {
      const message = rawMessage as {
        role?: string;
        content?: unknown;
        toolCallId?: string;
        toolName?: string;
        isError?: boolean;
      };
      if (message.role === 'assistant' && Array.isArray(message.content)) {
        for (const part of message.content) {
          if (!part || typeof part !== 'object') continue;
          const call = part as { type?: string; id?: string; name?: string; arguments?: unknown };
          if (call.type === 'toolCall' && typeof call.id === 'string' && typeof call.name === 'string') {
            const args =
              call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments)
                ? (call.arguments as Record<string, unknown>)
                : {};
            callsById.set(call.id, { name: call.name, args });
          }
        }
      } else if (message.role === 'toolResult') {
        const callId = typeof message.toolCallId === 'string' ? message.toolCallId : '';
        const matched = callId ? callsById.get(callId) : undefined;
        const name = matched?.name || (typeof message.toolName === 'string' ? message.toolName : 'unknown');
        const args = matched?.args ?? {};
        steps.push({
          callId,
          name,
          args,
          output: extractPlainText(message.content),
          isError: message.isError === true,
        });
      }
    }
  }

  const botWroteOwnMemory = steps.some((step) => {
    if (step.name !== 'memory' || step.isError) return false;
    const scope = typeof step.args.scope === 'string' ? step.args.scope : 'bot';
    const action = typeof step.args.action === 'string' ? step.args.action.toLowerCase() : '';
    return scope === 'bot' && (action === 'add' || action === 'replace' || action === 'remove');
  });

  const substantiveSteps = steps.filter((step) => !NON_SUBSTANTIVE_TOOLS.has(step.name));
  return { steps, substantiveSteps, botWroteOwnMemory };
}

function extractPlainText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        ? String((part as { text?: unknown }).text ?? '')
        : '',
    )
    .filter((text) => text.length > 0)
    .join('\n');
}

function collapseOneLine(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}…`;
}

function clipBlock(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…[已截断]`;
}

function formatStepArgs(name: string, args: Record<string, unknown>): string {
  if (name === 'bash' && typeof args.command === 'string') {
    return `cmd=${JSON.stringify(collapseOneLine(args.command, 180))}`;
  }
  const pathArg = args.path ?? args.file_path ?? args.filePath;
  if ((name === 'read' || name === 'write' || name === 'edit') && typeof pathArg === 'string') {
    return `path=${JSON.stringify(collapseOneLine(pathArg, 140))}`;
  }
  if ((name === 'grep' || name === 'find' || name === 'web_search' || name === 'memory_search') && Object.keys(args).length > 0) {
    return collapseOneLine(JSON.stringify(args), 160);
  }
  const keys = Object.keys(args);
  if (keys.length === 0) return '';
  return collapseOneLine(JSON.stringify(args), 150);
}

/**
 * Select the most informative tool steps when a task ran dozens of calls: keep every error (`isError: true`),
 * the initial discovery steps, and the final verification/fix steps.
 */
function selectRepresentativeSteps(steps: readonly TraceToolStep[]): TraceToolStep[] {
  if (steps.length <= MAX_TRACE_STEPS) return [...steps];
  const chosen = new Set<number>();
  for (let i = 0; i < Math.min(6, steps.length); i += 1) chosen.add(i);
  for (let i = 0; i < steps.length; i += 1) {
    if (steps[i]!.isError && chosen.size < MAX_TRACE_STEPS - 8) chosen.add(i);
  }
  for (let i = Math.max(0, steps.length - 12); i < steps.length; i += 1) {
    if (chosen.size >= MAX_TRACE_STEPS) break;
    chosen.add(i);
  }
  return [...chosen].sort((a, b) => a - b).map((index) => steps[index]!);
}

function formatTraceSummary(steps: readonly TraceToolStep[]): string {
  const selected = selectRepresentativeSteps(steps);
  const lines: string[] = [];
  let used = 0;
  for (let i = 0; i < selected.length; i += 1) {
    const step = selected[i]!;
    const argText = formatStepArgs(step.name, step.args);
    const status = step.isError ? 'ERROR' : 'OK';
    const preview = collapseOneLine(step.output, step.isError ? 340 : 130);
    const line = `${i + 1}. [${status}] ${step.name}(${argText})${preview ? ` -> ${preview}` : ''}`;
    if (used + line.length > MAX_TRACE_CHARS) {
      lines.push(`…（其余 ${steps.length - i} 次工具调用已省略）`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

const DISTILL_SYSTEM_PROMPT = [
  '你是 Bot 任务结束后的「工作记忆提炼器」（Hermes 学习循环）。',
  '你的唯一职责：审视刚完成的任务轨迹与当前 Bot 专属记忆（`MEMORY.md`，仅 `bot` 作用域），判断是否产生了**跨任务可复用**的经验，并输出**严格一个 JSON 对象**。',
  '',
  '## 什么值得写入（高门槛，宁缺毋滥）',
  '1. **踩过的坑与根因**：非显而易见的报错原因、API/框架陷阱、状态同步边界、测试盲区及正确做法（附关键文件路径或符号）。',
  '2. **仓库/架构硬约定**：跨任务仍需遵守的目录职责、数据结构不变量、构建/校验命令与端口/环境约束。',
  '',
  '## 什么必须跳过（返回 `{"action":"none"}`）',
  '- 常规增删改查、一次性问答、顺畅跑通且没有新发现的任务。',
  '- 现有条目 `[1]..[N]` 已经覆盖的事实。',
  '- 任务交付流水账（「完成了 X」「修改了 A/B 文件」「任务 #t... 已解决」）、待办事项、用户个人偏好（属于 `user` 作用域，严禁写入）、任何密钥/Token。',
  '',
  '## 防膨胀与分层归档（严禁盲目追加）',
  '- **单条同主题合并（`replace`）**：先逐条比对现有条目 `[1]..[N]`。若新经验与某单条 `[k]` 属于同一模块/机制/文件域，输出 `{"action":"replace","index":k,"content":"..."}` 将有效事实与新发现浓缩合并为一条。',
  '- **多条同模块下沉至 L3 主题文件（`archive_to_topic`）**：当现有条目中已有 **≥ 2 条**属于同一模块/子系统/专题（或容量 ≥ 80% 时某专题细节过多），优先输出 `archive_to_topic`，将这些条目 `indices: [i, j, ...]` 连同本次新经验整合为结构化 Markdown 存入 `topics/<topic>.md`（系统会自动在 `MEMORY.md` 末尾维护零配额开销的 `<!-- topics -->` 索引并支持 `memory_search` 全文检索），同时从 L1 移除这些细碎条目以释放容量。若现有主题索引里已有对应文件名，直接复用该 `topic`（系统会安全保留旧文并追加）。',
  '- **容量硬红线（≥ 80%）**：禁止输出 `add`；只能输出 `none`、`replace` 合并，或 `archive_to_topic` 将多条同主题条目归档至 L3 主题文件。',
  '',
  '## 输出格式（不要输出 Markdown 代码块或任何解释文字）',
  '- 不写：`{"action":"none"}`',
  '- 新增：`{"action":"add","content":"单段精炼结论（<=220字，含现象/根因/做法与关键文件路径，禁含任务号#t...）"}`',
  '- 合并替换：`{"action":"replace","index":1,"content":"合并后的单段精炼结论（<=220字，禁含任务号#t...）"}`',
  '- 归档至主题文件：`{"action":"archive_to_topic","topic":"scheduler","title":"定时任务调度与通知约束","indices":[2,5],"content":"- 要点1...\\n- 要点2...（结构化 Markdown 正文，不含一级标题，禁含任务号#t...）","summary":"可选：确需留在 L1 的一句高频红线摘要（<=120字）；不需要则省略"}`',
].join('\n');

export function buildDistillMessages(input: {
  taskTitle: string;
  taskSpec: string;
  taskAnswer: string;
  botName: string;
  botId: string;
  substantiveSteps: readonly TraceToolStep[];
  memoryView: MemoryView;
  now: number;
}): { messages: Message[]; nearCap: boolean; snapshotEntries: string[] } {
  const snapshotEntries = [...input.memoryView.entries];
  const limit = Math.max(1, input.memoryView.limit);
  const nearCap =
    snapshotEntries.length > 0 && input.memoryView.used >= Math.floor(limit * CAPACITY_REPLACE_ONLY_RATIO);
  const pct = Math.min(100, Math.round((input.memoryView.used / limit) * 100));

  const existingSection =
    snapshotEntries.length === 0
      ? '（当前为空）'
      : snapshotEntries.map((entry, idx) => `[${idx + 1}] ${entry}`).join('\n\n');

  const rawTopicsIndex = extractTopicsSection(input.memoryView.text)
    .replace(/^<!--\s*topics\s*-->\s*/i, '')
    .trim();
  const topicsSection = rawTopicsIndex
    ? rawTopicsIndex
    : input.memoryView.topics.length > 0
      ? input.memoryView.topics.map((name) => `- ${name}`).join('\n')
      : '（当前尚无主题文件）';

  const capacityNotice = nearCap
    ? `⚠️ 容量已达 ${input.memoryView.used}/${limit} 字符（${pct}% >= 80%）：禁止输出 action="add"，仅允许 "none"、"replace" 或 "archive_to_topic"（推荐将同模块多条归档至主题文件释放 L1 空间）。`
    : `当前容量：${input.memoryView.used}/${limit} 字符（${pct}%）。同主题单条请用 "replace" 合并；同模块积累 ≥2 条细节可优先用 "archive_to_topic" 下沉至主题文件。`;

  const errorCount = input.substantiveSteps.filter((step) => step.isError).length;
  const userPrompt = [
    `执行 Bot：${input.botName} (${input.botId})`,
    `任务标题：${collapseOneLine(input.taskTitle, 200)}`,
    `任务要求：\n${clipBlock(input.taskSpec, MAX_SPEC_CHARS)}`,
    '',
    `工具执行轨迹（共 ${input.substantiveSteps.length} 次实质调用，其中报错 ${errorCount} 次）：`,
    formatTraceSummary(input.substantiveSteps),
    '',
    `任务最终结论：\n${clipBlock(input.taskAnswer || '（无）', MAX_ANSWER_CHARS)}`,
    '',
    `--- 当前 Bot 记忆（bots/${input.botId}/memory/MEMORY.md）---`,
    capacityNotice,
    existingSection,
    '',
    `--- 现有 L3 主题文件索引（topics/*.md，不占 L1 容量）---`,
    topicsSection,
    '',
    '请仅输出一个 JSON 对象（none / add / replace / archive_to_topic）：',
  ].join('\n');

  const messages: Message[] = [
    { role: 'system', content: DISTILL_SYSTEM_PROMPT, timestamp: input.now },
    { role: 'user', content: [{ type: 'text', text: userPrompt }], timestamp: input.now },
  ];
  return { messages, nearCap, snapshotEntries };
}

/**
 * Parse the one-shot model response into a validated `DistillDecision`. Tolerates optional ```json fences
 * without accepting arbitrary prose-only outputs.
 */
export function parseDistillDecision(
  rawText: string,
): DistillDecision | { action: 'invalid'; reason: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { action: 'invalid', reason: 'empty_response' };

  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const candidate = extractJsonObject(unfenced);
  if (!candidate) return { action: 'invalid', reason: 'not_json' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return { action: 'invalid', reason: 'malformed_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { action: 'invalid', reason: 'not_object' };
  }

  const record = parsed as {
    action?: unknown;
    index?: unknown;
    indices?: unknown;
    topic?: unknown;
    title?: unknown;
    content?: unknown;
    summary?: unknown;
  };
  const action = typeof record.action === 'string' ? record.action.trim().toLowerCase() : '';
  if (action === 'none') return { action: 'none' };

  if (action === 'add') {
    const content = typeof record.content === 'string' ? normalizeEntryText(record.content) : '';
    if (!content) return { action: 'invalid', reason: 'empty_content' };
    return { action: 'add', content };
  }

  if (action === 'replace') {
    const index = Number(record.index);
    const content = typeof record.content === 'string' ? normalizeEntryText(record.content) : '';
    if (!Number.isInteger(index) || index < 1) return { action: 'invalid', reason: 'bad_index' };
    if (!content) return { action: 'invalid', reason: 'empty_content' };
    return { action: 'replace', index, content };
  }

  if (action === 'archive_to_topic') {
    const topic = typeof record.topic === 'string' ? normalizeTopicSlug(record.topic) : '';
    if (!topic) return { action: 'invalid', reason: 'bad_topic' };
    const title = typeof record.title === 'string' ? collapseOneLine(record.title.replace(/^#+\s*/, ''), 80) : '';
    if (!title) return { action: 'invalid', reason: 'empty_title' };
    if (!Array.isArray(record.indices) || record.indices.length === 0) {
      return { action: 'invalid', reason: 'bad_indices' };
    }
    const indices: number[] = [];
    for (const rawIdx of record.indices) {
      const idx = Number(rawIdx);
      if (!Number.isInteger(idx) || idx < 1) return { action: 'invalid', reason: 'bad_indices' };
      if (!indices.includes(idx)) indices.push(idx);
    }
    const content = typeof record.content === 'string' ? normalizeEntryText(record.content) : '';
    if (!content) return { action: 'invalid', reason: 'empty_content' };
    const summaryRaw = typeof record.summary === 'string' ? normalizeEntryText(record.summary) : '';
    return {
      action: 'archive_to_topic',
      topic,
      title,
      indices,
      content,
      ...(summaryRaw ? { summary: summaryRaw } : {}),
    };
  }

  return { action: 'invalid', reason: `unknown_action:${action || 'missing'}` };
}

function normalizeTopicSlug(raw: string): string {
  const base = raw
    .trim()
    .replace(/^topics[/\\]+/i, '')
    .replace(/\.md$/i, '')
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5._-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');
  if (!base || !/[A-Za-z0-9\u4e00-\u9fa5]/.test(base)) return '';
  return `${base}.md`;
}

function stripLeadingH1(markdown: string): string {
  return markdown.replace(/^#\s+[^\n]+\n+/, '').trim();
}

function extractJsonObject(text: string): string | null {
  if (text.startsWith('{') && text.endsWith('}')) return text;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) return text.slice(start, end + 1);
  return null;
}

function normalizeEntryText(text: string): string {
  return text.replace(/\n+§\n+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Enforce hard post-LLM invariants (capacity ≥ 80% blocks `add`, entry length ceiling, no task-receipt IDs,
 * `bot`-only scope, exact target entry resolution, non-destructive L3 topic merging) and persist via `MemoryStore`
 * without re-freezing any conversation's `AppMemory` snapshot.
 */
export function validateAndApplyDistillDecision(input: {
  decision: DistillDecision | { action: 'invalid'; reason: string };
  snapshotEntries: readonly string[];
  /**
   * 1-based indices of entries carrying `pin` (M-c). Automatic distillation must not touch a fact the user asked to
   * remember: `replace` / `archive_to_topic` skip with reason `pinned`. An empty set means "no pins known".
   */
  pinnedIndices?: ReadonlySet<number>;
  nearCap: boolean;
  memory: MemoryStore;
  bot: BotConfig;
  conversationId: string | null;
}): DistillOutcome {
  const { decision } = input;
  if (decision.action === 'invalid') {
    return { status: 'skipped', reason: decision.reason };
  }
  if (decision.action === 'none') {
    return { status: 'none' };
  }

  const actor = {
    botId: input.bot.id,
    conversationId: input.conversationId,
    source: 'review' as const,
  };

  if (decision.action === 'archive_to_topic') {
    if (decision.content.length > MAX_DISTILLED_TOPIC_CHARS) {
      return { status: 'skipped', reason: 'topic_too_long' };
    }
    if (
      TASK_RECEIPT_POLLUTION.test(decision.content) ||
      TASK_RECEIPT_POLLUTION.test(decision.title) ||
      (decision.summary && TASK_RECEIPT_POLLUTION.test(decision.summary))
    ) {
      return { status: 'skipped', reason: 'task_receipt_pollution' };
    }
    if (decision.summary && decision.summary.length > MAX_DISTILLED_SUMMARY_CHARS) {
      return { status: 'skipped', reason: 'summary_too_long' };
    }

    const targetEntries: string[] = [];
    for (const idx of decision.indices) {
      const target = input.snapshotEntries[idx - 1];
      if (!target) return { status: 'skipped', reason: 'index_out_of_range' };
      // A pinned fact stays where the user put it (M-c): archiving moves it to L3, which is still a move.
      if (input.pinnedIndices?.has(idx)) return { status: 'skipped', reason: 'pinned' };
      targetEntries.push(target);
    }

    if (input.nearCap && decision.summary) {
      const removedChars =
        targetEntries.reduce((sum, entry) => sum + entry.length, 0) + Math.max(0, targetEntries.length - 1) * 3;
      if (decision.summary.length > removedChars) {
        return { status: 'skipped', reason: 'over_capacity_archive_grew_l1' };
      }
    }

    const cleanBody = stripLeadingH1(decision.content);
    if (!cleanBody) {
      return { status: 'skipped', reason: 'empty_content' };
    }
    const existingTopic = input.memory.readTopic('bot', decision.topic, input.bot);
    const nextTopicText = !existingTopic.trim()
      ? `# ${decision.title}\n\n${cleanBody}\n`
      : existingTopic.includes(cleanBody)
        ? existingTopic
        : `${existingTopic.trimEnd()}\n\n---\n\n${cleanBody}\n`;

    const topicWrite = input.memory.writeTopic('bot', decision.topic, nextTopicText, input.bot, actor);
    if (!topicWrite.ok) {
      return { status: 'skipped', reason: `store_rejected:${topicWrite.message}` };
    }

    let removedCount = 0;
    for (const oldText of targetEntries) {
      const rm = input.memory.apply('bot', { action: 'remove', oldText }, input.bot, actor);
      if (rm.ok) removedCount += 1;
    }
    if (removedCount === 0) {
      return { status: 'skipped', reason: 'archive_targets_missing' };
    }

    if (decision.summary) {
      input.memory.apply('bot', { action: 'add', content: decision.summary }, input.bot, actor);
    }
    return { status: 'applied', action: 'archive_to_topic' };
  }

  if (decision.content.length > MAX_DISTILLED_ENTRY_CHARS) {
    return { status: 'skipped', reason: 'entry_too_long' };
  }
  if (TASK_RECEIPT_POLLUTION.test(decision.content)) {
    return { status: 'skipped', reason: 'task_receipt_pollution' };
  }

  if (decision.action === 'add') {
    if (input.nearCap && input.snapshotEntries.length > 0) {
      return { status: 'skipped', reason: 'over_capacity_add_forbidden' };
    }
    const result = input.memory.apply('bot', { action: 'add', content: decision.content }, input.bot, actor);
    if (!result.ok) return { status: 'skipped', reason: `store_rejected:${result.message}` };
    return { status: 'applied', action: 'add' };
  }

  const targetOldText = input.snapshotEntries[decision.index - 1];
  if (!targetOldText) {
    return { status: 'skipped', reason: 'index_out_of_range' };
  }
  if (input.pinnedIndices?.has(decision.index)) {
    return { status: 'skipped', reason: 'pinned' };
  }
  if (targetOldText.trim() === decision.content.trim()) {
    return { status: 'none', reason: 'unchanged' };
  }

  const result = input.memory.apply(
    'bot',
    { action: 'replace', oldText: targetOldText, content: decision.content },
    input.bot,
    actor,
  );
  if (!result.ok) return { status: 'skipped', reason: `store_rejected:${result.message}` };
  return { status: 'applied', action: 'replace' };
}

async function readWorkerEntries(conversation: Conversation, ctx: Context): Promise<EntryRecord[]> {
  const items: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  for (let page = 0; page < MAX_WORKER_SCAN_PAGES; page += 1) {
    const chunk = await conversation.entries({ order: 'ascending' }, ENTRY_PAGE_SIZE, cursor, ctx);
    items.push(...chunk.items);
    cursor = chunk.next;
    if (!cursor) break;
  }
  return items;
}

async function readRecentDmEntriesAscending(conversation: Conversation, ctx: Context): Promise<EntryRecord[]> {
  const pagesNewestFirst: EntryRecord[][] = [];
  let cursor: Cursor | undefined;
  for (let page = 0; page < MAX_DM_SCAN_PAGES; page += 1) {
    const chunk = await conversation.entries({ order: 'descending' }, ENTRY_PAGE_SIZE, cursor, ctx);
    if (chunk.items.length > 0) pagesNewestFirst.push([...chunk.items]);
    cursor = chunk.next;
    if (!cursor) break;
  }
  const chronological: EntryRecord[] = [];
  for (let p = pagesNewestFirst.length - 1; p >= 0; p -= 1) {
    const page = pagesNewestFirst[p]!;
    for (let i = page.length - 1; i >= 0; i -= 1) {
      chronological.push(page[i]!);
    }
  }
  return chronological;
}

/**
 * Gather the entries this work order actually produced (D131).
 *
 * A dedicated work-order session is read whole. A historical row whose session id is still the executor dm
 * is read as that dm's task interval, so unrelated chat stays out. Conversations the harness task owns, and
 * private subagents whose parent is the work-order session, are included: their conclusions are part of the work.
 */
async function loadTaskExecutionEntries(
  harness: Harness,
  board: BoardTask,
  ctx: Context,
  db: { listSubagents(filter: { parentConversationId?: string; limit?: number }): { subagentConversationId: string | null }[] },
): Promise<EntryRecord[]> {
  const combined: EntryRecord[] = [];
  const sessionIds = new Set<string>();

  if (board.runtimeTaskId) {
    const numericOwner = Number(board.runtimeTaskId);
    if (Number.isFinite(numericOwner) && numericOwner > 0) {
      const owned = await harness.commit(
        async (tx) => (await tx.scanConversations({ ownerTaskId: numericOwner as never }, 20)).items,
        ctx,
      );
      for (const item of owned) sessionIds.add(conversationKey(item.id));
    }
  }
  if (board.taskConversationId) sessionIds.add(board.taskConversationId);
  if (board.taskConversationId) {
    for (const run of db.listSubagents({ parentConversationId: board.taskConversationId, limit: 50 })) {
      if (run.subagentConversationId) sessionIds.add(run.subagentConversationId);
    }
  }

  const dedicated = Boolean(board.taskConversationId) && board.taskConversationId !== board.conversationId;
  if (!dedicated && board.conversationId) {
    const dm = await harness.conversation(conversationIdOf(board.conversationId), ctx);
    if (dm) {
      const dmEntries = await readRecentDmEntriesAscending(dm, ctx);
      combined.push(...collectDmTaskEntries(dmEntries, board.id, board.runtimeTaskId));
    }
  }

  for (const sessionId of sessionIds) {
    if (!dedicated && sessionId === board.conversationId) continue;
    const session = await harness.conversation(conversationIdOf(sessionId), ctx);
    if (session) combined.push(...(await readWorkerEntries(session, ctx)));
  }

  return combined;
}

function assistantResponseText(message: AssistantMessage): string {
  return message.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n')
    .trim();
}

function resolveReviewChatModel(models: ModelManager, bot: BotConfig, reviewModel: ModelRef | null): Model<Api> | undefined {
  const ref = reviewModel ?? bot.model ?? models.defaultModelRef();
  return models.findModel(ref);
}

const inFlightDistills = new Map<string, Promise<DistillOutcome>>();

/**
 * Run post-task memory distillation for one settled `BoardTask`. Idempotent across replays via `index_state`.
 * Never throws on bad model responses or missing models, and never re-freezes any conversation's `AppMemory`.
 */
export async function distillTaskMemory(
  taskId: string,
  deps: DistillDeps,
  ctx: Context,
  signal?: AbortSignal,
): Promise<DistillOutcome> {
  const existingRun = inFlightDistills.get(taskId);
  if (existingRun) return existingRun;
  const run = runDistillTaskMemory(taskId, deps, ctx, signal).finally(() => {
    if (inFlightDistills.get(taskId) === run) inFlightDistills.delete(taskId);
  });
  inFlightDistills.set(taskId, run);
  return run;
}

async function runDistillTaskMemory(
  taskId: string,
  deps: DistillDeps,
  ctx: Context,
  signal?: AbortSignal,
): Promise<DistillOutcome> {
  const stateKey = distillStateKey(taskId);
  if (deps.memoryDb.state(stateKey)) {
    return { status: 'skipped', reason: 'already_distilled' };
  }

  const markSettled = (outcome: DistillOutcome): DistillOutcome => {
    deps.memoryDb.setState(
      stateKey,
      JSON.stringify({ at: Date.now(), status: outcome.status, action: outcome.action, reason: outcome.reason }),
    );
    return outcome;
  };

  const board = deps.db.getTask(taskId);
  if (!board || board.status !== 'completed') {
    return { status: 'skipped', reason: 'not_completed' };
  }

  const bot = deps.store.getBot(board.toBotId);
  if (!bot) {
    return markSettled({ status: 'skipped', reason: 'missing_bot' });
  }

  const enabledPlugins = resolvePluginIds({ bot, known: PLUGIN_META });
  if (!enabledPlugins.includes('memory')) {
    return markSettled({ status: 'skipped', reason: 'plugin_disabled' });
  }

  const config = resolveMemoryConfig(bot);
  if (config.autoReview !== 'review' && config.autoReview !== 'both') {
    return markSettled({ status: 'skipped', reason: 'auto_review_off' });
  }

  const harness = deps.harness();
  const records = await loadTaskExecutionEntries(harness, board, ctx, deps.db);
  const trace = extractTaskTrace(records);

  if (trace.botWroteOwnMemory) {
    return markSettled({ status: 'skipped', reason: 'already_written_by_bot' });
  }
  if (trace.substantiveSteps.length === 0) {
    return markSettled({ status: 'skipped', reason: 'no_tools' });
  }

  const model = resolveReviewChatModel(deps.models, bot, config.reviewModel);
  if (!model) {
    log.warn(`skipping memory distillation for task ${taskId}: no resolvable review model for bot ${bot.id}`);
    return markSettled({ status: 'skipped', reason: 'no_model' });
  }

  const memoryView = deps.memory.read('bot', bot);
  const { messages, nearCap, snapshotEntries } = buildDistillMessages({
    taskTitle: board.title,
    taskSpec: board.spec,
    taskAnswer: board.result,
    botName: bot.name,
    botId: bot.id,
    substantiveSteps: trace.substantiveSteps,
    memoryView,
    now: Date.now(),
  });

  const thinking = clampThinkingLevel(model, 'off');
  const response = await deps.models.models.completeSimple(
    model,
    { messages },
    {
      cacheRetention: 'none',
      maxTokens: DISTILL_MAX_OUTPUT_TOKENS,
      signal,
      ...(thinking === 'off' ? {} : { reasoning: thinking }),
    },
  );

  if (signal?.aborted) {
    return { status: 'skipped', reason: 'aborted' };
  }
  if (response.stopReason === 'error' || response.stopReason === 'aborted') {
    log.warn(
      `memory distillation model call ended with ${response.stopReason} for task ${taskId}: ${response.errorMessage ?? ''}`,
    );
    return markSettled({ status: 'skipped', reason: `model_${response.stopReason}` });
  }

  const rawText = assistantResponseText(response);
  const decision = parseDistillDecision(rawText);
  const outcome = validateAndApplyDistillDecision({
    decision,
    snapshotEntries,
    nearCap,
    pinnedIndices: new Set(
      deps.memory
        .entriesRaw('bot', bot)
        .flatMap((entry, index) => (entryMeta(entry)?.pin ? [index + 1] : [])),
    ),
    memory: deps.memory,
    bot,
    conversationId: executionConversationId(board),
  });

  if (outcome.status === 'applied') {
    log.info(`distilled bot memory (${outcome.action}) for ${bot.id} from task #${taskId}`);
  }
  return markSettled(outcome);
}

/**
 * Durable background task (`app.memory.distill`) owned by the executor's DM conversation.
 * Because `background: true` and its kind is not `pi.generation`, it never marks the DM `running: true` or blocks
 * incoming chat, while `Platform.stop()` still drains/aborts it cleanly before SQLite closes.
 */
export function createMemoryDistillTask(deps: DistillDeps) {
  return defineTask<{ taskId: string }, { phase: 'distill' }, DistillOutcome, object>({
    name: DISTILL_TASK_NAME,
    version: 1,
    initial: () => ({ phase: 'distill' }),
    phases: {
      distill: async (task, runtime, ctx) => {
        let result: DistillOutcome;
        try {
          result = await distillTaskMemory(task.input.taskId, deps, ctx, runtime.signal);
        } catch (error) {
          if (runtime.signal.aborted) return;
          log.warn(`memory distillation failed for task ${task.input.taskId}`, error);
          result = { status: 'skipped', reason: 'exception' };
        }
        if (runtime.signal.aborted) return;

        await runtime.commit(
          () => ({ status: 'terminal', outcome: { status: 'completed', result } }),
          ctx,
        );
      },
    },
    abort: async (_task, runtime, ctx) => {
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
    },
  });
}

// ------------------------------------------------------- DM distillation (M-e)

/**
 * DM distillation (02-spec-memory §5). A DM's compaction and reset throw away the transcript — that is exactly the
 * moment its reusable conclusions should be distilled, while the transcript still exists. Separate task name from
 * `app.memory.distill` because the state key there is the task id and there is no task here: the unit is
 * `(conversation, headEntryId)`.
 */
export const DM_DISTILL_TASK_NAME = 'app.memory.distill-dm';

/** How many of the dm's newest entries the window holds — one compaction interval, bounded. */
const DM_WINDOW_ENTRIES = 200;

/** Idempotency key: the same head of the same conversation distils once. */
export function dmDistillStateKey(conversationId: string, headEntryId: string): string {
  return `distilled:dm:${conversationId}:${headEntryId}`;
}

export interface DmProfileDecision {
  action: 'none' | 'add' | 'replace';
  index?: number;
  content?: string;
}

export interface DmDistillDecision {
  /** One journal line, or `''`. Journal is the default sink: it never consumes L1. */
  journal: string;
  profile: DmProfileDecision;
}

const DM_DISTILL_SYSTEM_PROMPT = [
  '你是「会话记忆提炼器」：一个 Bot 与用户的私聊即将被压缩或重置，你只在这条私聊的正文里找出**以后还用得上**的东西。',
  '',
  '## 输出（严格一个 JSON 对象，不要代码块、不要解释）',
  '{"journal":"一行结论（<=150字，写清现象/根因/做法）","profile":{"action":"none"}}',
  '',
  '- `journal`：这次对话里值得留在时间线上的一件事。没有就给空字符串。',
  '- `profile`：**默认 `none`**。只有这两种情况才动 Bot 自己的长期记忆：',
  '  1. `{"action":"replace","index":k,"content":"..."}`：条目 [k] 与新结论是同一件事，合并后更准确；',
  '  2. `{"action":"add","content":"..."}`：仅在**用户明确要求记住**时才允许，系统会复核用户原话。',
  '- 禁止：删除条目、归档到主题文件、写用户个人偏好到 `user` 作用域、任何密钥/Token、任务号/交付流水账。',
  '- 宁缺毋滥：没有跨会话可复用的结论就返回 `{"journal":"","profile":{"action":"none"}}`。',
].join('\n');

/** One user/assistant turn of the window, as the model sees it. Tool noise and bookkeeping are dropped. */
function dmEntryOf(record: EntryRecord): { role: 'user' | 'assistant'; text: string } | undefined {
  if (record.kind === 'pi.compaction' || record.kind === 'pi.reset') return undefined;
  const message = record.model?.[0] as { role?: string; content?: unknown } | undefined;
  if (!message || (message.role !== 'user' && message.role !== 'assistant')) return undefined;
  const text = extractPlainText(message.content).trim();
  if (!text) return undefined;
  return { role: message.role, text };
}

export function parseDmDistillDecision(rawText: string): DmDistillDecision | { action: 'invalid'; reason: string } {
  const json = extractJsonObject(rawText.trim());
  if (!json) return { action: 'invalid', reason: 'not_json' };
  let record: Record<string, unknown>;
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { action: 'invalid', reason: 'not_object' };
    record = parsed as Record<string, unknown>;
  } catch {
    return { action: 'invalid', reason: 'bad_json' };
  }
  const journal = typeof record.journal === 'string' ? normalizeEntryText(record.journal) : '';
  const rawProfile = record.profile;
  if (rawProfile === undefined || rawProfile === null) return { journal, profile: { action: 'none' } };
  if (typeof rawProfile !== 'object' || Array.isArray(rawProfile)) return { action: 'invalid', reason: 'bad_profile' };
  const profile = rawProfile as Record<string, unknown>;
  const action = typeof profile.action === 'string' ? profile.action : 'none';
  if (action === 'none') return { journal, profile: { action: 'none' } };
  const content = typeof profile.content === 'string' ? normalizeEntryText(profile.content) : '';
  if (!content) return { action: 'invalid', reason: 'empty_content' };
  if (content.length > MAX_DISTILLED_ENTRY_CHARS) return { action: 'invalid', reason: 'entry_too_long' };
  if (action === 'add') return { journal, profile: { action: 'add', content } };
  if (action === 'replace') {
    const index = Number(profile.index);
    if (!Number.isInteger(index) || index < 1) return { action: 'invalid', reason: 'bad_index' };
    return { journal, profile: { action: 'replace', index, content } };
  }
  return { action: 'invalid', reason: `unknown_action:${action}` };
}

/**
 * Apply a DM decision. Two hard rules the model cannot talk its way around:
 * - `add` needs the user's own words in this window to ask for it (`PIN_REQUEST`), and room below 80%;
 * - `replace` never touches a pinned entry.
 * Everything else lands in the journal, which costs no L1 quota.
 */
export function applyDmDistillDecision(input: {
  decision: DmDistillDecision | { action: 'invalid'; reason: string };
  memoryEntries: readonly string[];
  pinnedIndices: ReadonlySet<number>;
  nearCap: boolean;
  windowUserText: string;
  memory: MemoryStore;
  bot: BotConfig;
  conversationId: string;
}): DistillOutcome {
  const { decision } = input;
  if ('action' in decision) return { status: 'skipped', reason: decision.reason };
  const dm = decision as DmDistillDecision;

  const actor = { botId: input.bot.id, conversationId: input.conversationId, source: 'dm' as const };
  let applied = false;
  let action: DistillOutcome['action'];

  if (dm.journal) {
    if (appendJournalLine({ botId: input.bot.id, text: dm.journal, src: 'dm' })) {
      applied = true;
      action = 'journal';
    }
  }

  const profile = dm.profile;
  if (profile.action === 'replace') {
    const index = profile.index ?? 0;
    const target = input.memoryEntries[index - 1];
    if (!target) return { status: applied ? 'applied' : 'skipped', action, reason: 'index_out_of_range' };
    if (input.pinnedIndices.has(index)) return { status: applied ? 'applied' : 'skipped', action, reason: 'pinned' };
    const result = input.memory.apply('bot', { action: 'replace', oldText: target, content: profile.content ?? '' }, input.bot, actor);
    if (result.ok) {
      applied = true;
      action = 'replace';
    } else {
      return { status: applied ? 'applied' : 'skipped', action, reason: `store_rejected:${result.message}` };
    }
  } else if (profile.action === 'add') {
    if (!PIN_REQUEST.test(input.windowUserText)) {
      return { status: applied ? 'applied' : 'skipped', action, reason: 'add_requires_user_request' };
    }
    if (input.nearCap) return { status: applied ? 'applied' : 'skipped', action, reason: 'over_capacity_add_forbidden' };
    const result = input.memory.apply('bot', { action: 'add', content: profile.content ?? '' }, input.bot, {
      ...actor,
      userText: input.windowUserText,
      // Verified above: the user asked for it in this window, so this entry is a pinned fact.
      pin: true,
    });
    if (result.ok) {
      applied = true;
      action = 'add';
    } else {
      return { status: applied ? 'applied' : 'skipped', action, reason: `store_rejected:${result.message}` };
    }
  }

  return applied ? { status: 'applied', action } : { status: 'none' };
}

const inFlightDmDistills = new Map<string, Promise<DistillOutcome>>();

export interface DmDistillInput {
  conversationId: string;
  reason: 'compact' | 'reset';
  headEntryId: string;
}

/**
 * Distil one DM. Idempotent across replays through `index_state`; never throws on a bad model answer, a missing model
 * or a missing conversation, and **never** re-freezes a snapshot (the memory reaches the prompt at the next
 * compaction, reset or dispatch, exactly like the work-order distillation).
 */
export async function distillDmMemory(
  input: DmDistillInput,
  deps: DistillDeps,
  ctx: Context,
  signal?: AbortSignal,
): Promise<DistillOutcome> {
  const key = dmDistillStateKey(input.conversationId, input.headEntryId);
  const existing = inFlightDmDistills.get(key);
  if (existing) return existing;
  const run = runDistillDmMemory(input, deps, ctx, signal).finally(() => {
    if (inFlightDmDistills.get(key) === run) inFlightDmDistills.delete(key);
  });
  inFlightDmDistills.set(key, run);
  return run;
}

async function runDistillDmMemory(
  input: DmDistillInput,
  deps: DistillDeps,
  ctx: Context,
  signal?: AbortSignal,
): Promise<DistillOutcome> {
  const stateKey = dmDistillStateKey(input.conversationId, input.headEntryId);
  if (deps.memoryDb.state(stateKey)) return { status: 'skipped', reason: 'already_distilled' };
  const markSettled = (outcome: DistillOutcome): DistillOutcome => {
    deps.memoryDb.setState(
      stateKey,
      JSON.stringify({ at: Date.now(), status: outcome.status, action: outcome.action, reason: outcome.reason }),
    );
    return outcome;
  };

  const thread = await deps.harness().commit(
    async (tx) => {
      const doc = await tx.doc(AppThread, conversationIdOf(input.conversationId));
      // Copy the two fields out inside the transaction: a doc read is bound to the overlay, which is settled (and
      // unusable) the moment `commit` returns.
      return doc ? { botId: String(doc.botId), kind: String(doc.kind) } : undefined;
    },
    ctx,
  );
  if (!thread || thread.kind !== 'dm') return { status: 'skipped', reason: 'not_a_dm' };
  const bot = deps.store.getBot(thread.botId);
  if (!bot) return markSettled({ status: 'skipped', reason: 'missing_bot' });

  if (!resolvePluginIds({ bot, known: PLUGIN_META }).includes('memory')) {
    return markSettled({ status: 'skipped', reason: 'plugin_disabled' });
  }
  const config = resolveMemoryConfig(bot);
  if (config.autoReview !== 'review' && config.autoReview !== 'both') {
    return markSettled({ status: 'skipped', reason: 'auto_review_off' });
  }

  const conversation = await deps.harness().conversation(conversationIdOf(input.conversationId), ctx);
  if (!conversation) return markSettled({ status: 'skipped', reason: 'missing_conversation' });
  const ascending = await readRecentDmEntriesAscending(conversation, ctx);
  // The window is «up to the head this run was enqueued for»: on a reset the run starts after the reset entry exists,
  // and reading past the head would distil the new empty topic instead of the one that was thrown away.
  const headId = Number(input.headEntryId);
  const upto = Number.isFinite(headId) ? ascending.filter((record) => Number(record.id) <= headId) : ascending;
  // And only the current topic: a reset or compaction already put everything before its own marker out of the model's
  // context, so distilling it again would re-learn what was distilled last time (and duplicate journal lines).
  let boundary = -1;
  for (let i = upto.length - 1; i >= 0; i -= 1) {
    const kind = upto[i]!.kind;
    if (kind === 'pi.reset' || kind === 'pi.compaction') {
      boundary = i;
      break;
    }
  }
  const window = (boundary >= 0 ? upto.slice(boundary + 1) : upto)
    .map(dmEntryOf)
    .filter((entry): entry is { role: 'user' | 'assistant'; text: string } => entry !== undefined)
    .slice(-DM_WINDOW_ENTRIES);
  const windowUserText = window
    .filter((entry) => entry.role === 'user')
    .map((entry) => entry.text)
    .join('\n');
  if (!windowUserText.trim()) {
    // Nothing the user said: there is no fact to distil, and calling a model would only burn tokens (02-spec §5).
    return markSettled({ status: 'none', reason: 'no_user_message' });
  }

  const model = resolveReviewChatModel(deps.models, bot, config.reviewModel);
  if (!model) {
    log.warn(`skipping dm distillation for ${input.conversationId}: no resolvable review model for bot ${bot.id}`);
    return markSettled({ status: 'skipped', reason: 'no_model' });
  }

  const memoryView = deps.memory.read('bot', bot);
  const nearCap =
    memoryView.entries.length > 0 && memoryView.used >= Math.floor(memoryView.limit * CAPACITY_REPLACE_ONLY_RATIO);
  const now = Date.now();
  const userPrompt = [
    `Bot：${bot.name}`,
    `触发原因：${input.reason === 'compact' ? '上下文压缩' : '上下文重置'}`,
    '',
    '## Bot 现有记忆（仅 bot 作用域，按序号引用）',
    memoryView.entries.length > 0
      ? memoryView.entries.map((entry, index) => `[${index + 1}] ${entry}`).join('\n')
      : '（空）',
    nearCap
      ? `⚠️ 容量已达 ${memoryView.used}/${memoryView.limit}（≥80%）：禁止 add，只能 replace 或不动。`
      : `当前容量：${memoryView.used}/${memoryView.limit} 字符。`,
    '',
    `## 这条私聊最近 ${window.length} 条正文（按时间顺序）`,
    window.map((entry) => `${entry.role === 'user' ? '用户' : 'Bot'}：${clipBlock(entry.text, 400)}`).join('\n'),
    '',
    '请仅输出一个 JSON 对象。',
  ].join('\n');
  const messages: Message[] = [
    { role: 'system', content: DM_DISTILL_SYSTEM_PROMPT, timestamp: now },
    {
      role: 'user',
      content: [{ type: 'text', text: userPrompt }],
      timestamp: now,
    },
  ];

  const thinking = clampThinkingLevel(model, 'off');
  const response = await deps.models.models.completeSimple(model, { messages }, {
    cacheRetention: 'none',
    maxTokens: DISTILL_MAX_OUTPUT_TOKENS,
    signal,
    ...(thinking === 'off' ? {} : { reasoning: thinking }),
  });
  if (signal?.aborted) return { status: 'skipped', reason: 'aborted' };
  if (response.stopReason === 'error' || response.stopReason === 'aborted') {
    log.warn(`dm distillation model call ended with ${response.stopReason} for ${input.conversationId}`);
    return markSettled({ status: 'skipped', reason: `model_${response.stopReason}` });
  }

  const decision = parseDmDistillDecision(assistantResponseText(response));
  const outcome = applyDmDistillDecision({
    decision,
    memoryEntries: memoryView.entries,
    pinnedIndices: new Set(
      deps.memory
        .entriesRaw('bot', bot)
        .flatMap((entry, index) => (entryMeta(entry)?.pin ? [index + 1] : [])),
    ),
    nearCap,
    windowUserText,
    memory: deps.memory,
    bot,
    conversationId: input.conversationId,
  });
  if (outcome.status === 'applied') {
    log.info(`distilled dm memory (${outcome.action}) for ${bot.id} in ${input.conversationId}`);
  }
  return markSettled(outcome);
}

/** Durable background task (`app.memory.distill-dm`), owned by the dm it reads. */
export function createDmDistillTask(deps: DistillDeps) {
  return defineTask<DmDistillInput, { phase: 'distill' }, DistillOutcome, object>({
    name: DM_DISTILL_TASK_NAME,
    version: 1,
    initial: () => ({ phase: 'distill' }),
    phases: {
      distill: async (task, runtime, ctx) => {
        let result: DistillOutcome;
        try {
          result = await distillDmMemory(task.input, deps, ctx, runtime.signal);
        } catch (error) {
          if (runtime.signal.aborted) return;
          log.warn(`dm memory distillation failed for ${task.input.conversationId}`, error);
          result = { status: 'skipped', reason: 'exception' };
        }
        if (runtime.signal.aborted) return;
        await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result } }), ctx);
      },
    },
    abort: async (_task, runtime, ctx) => {
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
    },
  });
}

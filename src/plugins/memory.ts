import { CompactionTask, defineExtension, defineTool, hook, section } from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
import { AppMemory, AppThread } from '../domain/docs.js';
import type { PluginServices } from '../runtime/services.js';
import { bodyLength, renderUsage, stripEntryMeta } from '../memory/store.js';
import type { MemoryOp, MemoryScope } from '../memory/store.js';
import type { MemoryConfig } from '../memory/config.js';
import { conversationKey } from '../domain/conversation-id.js';
import { renderPrompt } from '../prompts/render.js';
import { CAPACITY_REPLACE_ONLY_PCT } from '../contracts/memory.js';

/**
 * Rules for when to write and when not to; fixed text, part of every prompt.
 *
 * The text lives in `prompts/memory/guide.md` (T-d, 08-spec-prompt-move §1.1 #4) and is loaded
 * through `renderPrompt`:固定句不再埋在 TS 里，改措辞只动 md。
 *
 * The file carries **no tag of its own**: `section('memory-guide', …)` below already wraps it as
 * `<memory-guide>…</memory-guide>`, and the hand-written pair that used to sit in this string made the model read
 * two nested layers (08 §2 P3 / T-b). One layer, owned by the harness — the tag is its segment protocol, not ours.
 */
const SCOPES = new Set<MemoryScope>(['user', 'bot']);

function scopeError(scope: string): string {
  return `Error: 未知作用域 ${scope}（user | bot）`;
}

export function createMemoryPlugin(services: PluginServices) {
  const memoryTool = defineTool({
    name: 'memory',
    description: renderPrompt('tools/memory'),
    parameters: obj({
      action: str({ description: 'view 列条目；add 新增；replace 替换；remove 删除；history 看写入账本；undo 撤销一条。' }),
      scope: opt(str({ description: 'user 全部 Bot 共享，bot 只自己可见；默认 bot。' })),
      content: opt(str({ description: '要写进去的事实，一条一个，短而具体。' })),
      oldText: opt(str({ description: 'replace / remove 用来定位旧条目的片段，必须在条目里唯一。' })),
      limit: opt(num({ description: 'history 看最近几条账本，默认 30。' })),
      eventId: opt(num({ description: 'undo 要撤销的账本编号，来自 history 的 #号。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { action?: string; scope?: string; content?: string; oldText?: string; limit?: number; eventId?: number };
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) return { output: [{ type: 'text' as const, text: 'Error: 无法确定当前 Bot' }], isError: true };
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      const scope = (args.scope ?? 'bot') as MemoryScope;
      if (!SCOPES.has(scope)) {
        return { output: [{ type: 'text' as const, text: scopeError(scope) }], isError: true };
      }

      const action = (args.action ?? 'view').toLowerCase();
      const oldText = args.oldText ?? '';
      let op: MemoryOp;
      if (action === 'view') op = { action: 'view' };
      else if (action === 'add') op = { action: 'add', content: args.content ?? '' };
      else if (action === 'replace') op = { action: 'replace', oldText, content: args.content ?? '' };
      else if (action === 'remove') op = { action: 'remove', oldText };
      else if (action === 'history') op = { action: 'history', limit: parseBoundedCount(args.limit, 1, 100) };
      else if (action === 'undo') {
        // eventId 是唯一的入参，缺了就不能猜一条来撤 —— 猜错等于替模型删掉别人的记忆。
        const eventId = typeof args.eventId === 'number' && Number.isFinite(args.eventId) ? Math.trunc(args.eventId) : 0;
        if (eventId <= 0) {
          return { output: [{ type: 'text' as const, text: 'Error: undo 需要 eventId（来自 action="history" 输出里的 #号）' }], isError: true };
        }
        op = { action: 'undo', eventId };
      } else return { output: [{ type: 'text' as const, text: `Error: 未知 action ${action}（view | add | replace | remove | history | undo）` }], isError: true };

      const result = services.memory.apply(scope, op, bot, {
        botId: bot.id,
        conversationId: conversationKey(api.conversationId),
        source: 'tool',
        // M-c: only the user's own words can mark an entry `pin`. Read once, and only when the write could pin.
        userText:
          action === 'add' || action === 'replace'
            ? await services.lastUserMessage(conversationKey(api.conversationId))
            : undefined,
      });
      // A frozen snapshot only changes at the next freeze (reset / compaction / dispatch). Saying so is the difference
      // between the model trusting its own write and re-reading memory to “check it stuck” (M-e).
      const frozenNote =
        result.ok && action !== 'view' && action !== 'history' && services.memoryConfig(bot).injection === 'frozen'
          ? '\n\n本会话提示词要到下次重置或压缩才更新。'
          : '';
      // `history` 只回账本：账本本来就是「一条一行」，再贴一遍整篇记忆（`renderUsage`）纯属噪声。
      const usage = action === 'history' ? '' : `\n\n${renderUsage(result.view)}`;
      return {
        output: [{ type: 'text' as const, text: `${result.ok ? '' : '✗ '}${result.message}${usage}${frozenNote}` }],
        isError: !result.ok,
        details: { scope, used: result.view.used, limit: result.view.limit },
      };
    },
  });

  const memoryFiles = defineTool({
    name: 'memory_files',
    description: renderPrompt('tools/memory_files'),
    parameters: obj({
      command: str({ description: 'view 读；create 新建；str_replace 替换；insert 插入；delete 删除；rename 改名。' }),
      scope: opt(str({ description: 'user 或 bot，默认 bot。' })),
      path: str({ description: '主题文件名，如 topics/pi-bot-web.md。' }),
      oldText: opt(str({ description: 'str_replace 要替换掉的原文。' })),
      newText: opt(str({ description: 'str_replace / insert 写入的新文本。' })),
      insertLine: opt(str({ description: 'insert：新内容插在这一行之后。' })),
      newPath: opt(str({ description: 'rename 的新文件名。' })),
      fileText: opt(str({ description: 'create 的正文。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as Record<string, string | undefined>;
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) return { output: [{ type: 'text' as const, text: 'Error: 无法确定当前 Bot' }], isError: true };
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      const scope = (args.scope ?? 'bot') as MemoryScope;
      if (!SCOPES.has(scope)) return { output: [{ type: 'text' as const, text: scopeError(scope) }], isError: true };
      const actor = { botId: bot.id, conversationId: conversationKey(api.conversationId), source: 'tool' as const };
      const name = args.path ?? '';
      const command = (args.command ?? 'view').toLowerCase();
      if (!name) return { output: [{ type: 'text' as const, text: 'Error: path 必填' }], isError: true };

      if (command === 'view') {
        const text = services.memory.readTopic(scope, name, bot);
        return { output: [{ type: 'text' as const, text: text || `(${name} 不存在或为空)` }] };
      }
      if (command === 'create') {
        if (services.memory.readTopic(scope, name, bot)) {
          return { output: [{ type: 'text' as const, text: `Error: ${name} 已存在，请用 str_replace 或 insert` }], isError: true };
        }
        const result = services.memory.writeTopic(scope, name, args.fileText ?? '', bot, actor);
        return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
      }
      if (command === 'str_replace') {
        const current = services.memory.readTopic(scope, name, bot);
        const from = args.oldText ?? '';
        const to = args.newText ?? '';
        if (!current.includes(from)) {
          return {
            output: [{ type: 'text' as const, text: `Error: ${name} 中没有找到要替换的片段（先用 command="view" 核对原文，确认 oldText 精确匹配）` }],
            isError: true,
          };
        }
        const result = services.memory.writeTopic(scope, name, current.replace(from, to), bot, actor);
        return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
      }
      if (command === 'insert') {
        const current = services.memory.readTopic(scope, name, bot);
        const lines = current.split('\n');
        const at = Math.max(0, Math.min(Number(args.insertLine ?? '0') || 0, lines.length));
        lines.splice(at, 0, args.newText ?? '');
        const result = services.memory.writeTopic(scope, name, lines.join('\n'), bot, actor);
        return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
      }
      if (command === 'delete') {
        const result = services.memory.deleteTopic(scope, name, bot, actor);
        return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
      }
      if (command === 'rename') {
        const current = services.memory.readTopic(scope, name, bot);
        const next = args.newPath ?? '';
        if (!next) return { output: [{ type: 'text' as const, text: 'Error: newPath 必填' }], isError: true };
        const written = services.memory.writeTopic(scope, next, current, bot, actor);
        if (!written.ok) return { output: [{ type: 'text' as const, text: written.message }], isError: true };
        const removed = services.memory.deleteTopic(scope, name, bot, actor);
        return { output: [{ type: 'text' as const, text: `已重命名为 ${next}${removed.ok ? '' : `（旧文件删除失败：${removed.message}）`}` }] };
      }
      return { output: [{ type: 'text' as const, text: `Error: 未知 command ${command}` }], isError: true };
    },
  });

  const memorySearch = defineTool({
    name: 'memory_search',
    description: renderPrompt('tools/memory_search'),
    parameters: obj({
      query: str({ description: '要检索的内容，自然语言问题也行。' }),
      scope: opt(str({ description: 'all / conversations / memory，默认 all。' })),
      limit: opt(str({ description: '最多几条，默认 8。' })),
      since: opt(str({ description: '只看这之后更新的：ISO 日期或毫秒时间戳。' })),
    }),
    execute: async (rawArgs, api) => {
      const args = rawArgs as { query?: string; scope?: string; limit?: string; since?: string };
      const scope = args.scope === 'conversations' || args.scope === 'memory' ? args.scope : 'all';
      const since = parseSince(args.since);
      if (since === 'invalid') {
        return {
          output: [{ type: 'text' as const, text: `Error: 无法解析 since「${args.since}」，请用 ISO 日期（2025-01-31）或毫秒时间戳。` }],
          isError: true,
        };
      }
      const text = await services.searchMemory({
        conversationId: conversationKey(api.conversationId),
        query: args.query ?? '',
        scope,
        limit: Number(args.limit ?? '8') || 8,
        since,
        via: 'tool',
      });
      return { output: [{ type: 'text' as const, text }] };
    },
  });

  const sessionRead = defineTool({
    name: 'session_read',
    deferred: true,
    description: renderPrompt('tools/session_read'),
    parameters: obj({
      conversationId: str({ description: '要翻的会话 id，来自命中的定位串。' }),
      entryId: opt(str({ description: '定位串里的 #e 部分；省略读最新。' })),
      window: opt(str({ description: '前后各读几条，默认 12，范围 2–60。' })),
    }),
    execute: async (rawArgs, api) => {
      const args = rawArgs as { conversationId?: string; entryId?: string; window?: string };
      const size = Math.min(Math.max(Number(args.window ?? '12') || 12, 2), 60);
      const text = await services.sessionRead({
        conversationId: conversationKey(api.conversationId),
        targetConversationId: args.conversationId ?? '',
        aroundEntryId: args.entryId,
        window: size,
      });
      return { output: [{ type: 'text' as const, text }] };
    },
  });

  // ------------------------------------------------------------- sections
  /**
   * One L1 section. Two injection modes (design §4.1):
   * - `frozen` (default): render `app.memory.snapshot`. It is **not** frozen for the whole conversation —
   *   it is re-frozen when the prompt changes anyway (reset, compaction, a settings/persona change, the
   *   user editing memory) and before a dispatch (D37), and **never** on an ordinary user message (D47).
   *   Between those moments the text is byte-identical, which is what lets the provider prompt cache hit.
   * - `live`: read the files on every request. A write is visible on the very next turn, but the
   *   system section changes whenever memory changes, which invalidates the prompt cache.
   * The limit in the label comes from the bot's own plugin config, not from a constant.
   */
  const memorySection = (scope: MemoryScope) =>
    section(scope === 'user' ? 'user-profile' : `${scope}-memory`, async (input, ctx) => {
      const { bot } = await services.whoIs(conversationKey(input.conversationId));
      const config: MemoryConfig = services.memoryConfig(bot);

      if (config.injection === 'live') {
        const view = services.memory.read(scope, bot);
        if (!view.text.trim()) return undefined;
        // Metadata comments are ours (M-c): never send them to the model.
        return `${stripEntryMeta(view.text).trim()}\n\n(${view.used}/${view.limit} 字符)`;
      }

      const doc = await input.read.snapshot(AppMemory, input.conversationId, ctx);
      const text = stripEntryMeta(doc?.[scope] ?? '');
      if (!text.trim()) return undefined;
      const limit = config.limits[scope];
      return `${text.trim()}\n\n(${bodyLength(text)}/${limit} 字符)`;
    });

  const userProfile = memorySection('user');
  const botMemorySection = memorySection('bot');

  /**
   * Compaction is one of the moments the prompt changes anyway (design §4.1), so it is the right
   * time to re-freeze the snapshot. A threshold compaction the bot's own line has not reached is
   * declined here; the harness fires at the earliest line of any bot. Overflow still compacts.
   */
  const snapshotAfterCompaction = hook(CompactionTask, {
    beforeCompact: async (compaction, api) => {
      if (compaction.reason === 'threshold') {
        const allow = await services.allowThresholdCompaction(conversationKey(api.conversationId));
        if (!allow) return { kind: 'decline' };
      }
      // M-e: distil **before** the re-freeze, while the transcript that is about to be compacted still exists. The
      // task is enqueued (background); a failure there must never break a compaction.
      try {
        await services.enqueueDmDistill?.(conversationKey(api.conversationId), 'compact');
      } catch {
        // Ignored on purpose: same rule as the refresh below.
      }
      try {
        await services.refreshThreadMemory(conversationKey(api.conversationId));
      } catch {
        // A memory refresh must never break a compaction; the next turn just sees the older snapshot.
      }
      return undefined;
    },
  });

  return defineExtension({
    name: 'memory',
    tools: [memoryTool, memoryFiles, memorySearch, sessionRead],
    sections: [section('memory-guide', () => renderPrompt('memory/guide', { memory: { replaceOnlyPct: CAPACITY_REPLACE_ONLY_PCT } })), userProfile, botMemorySection],
    hooks: [snapshotAfterCompaction],
  });
}

/** `limit` 这类计数参数：非数字 / 越界就回到默认（宁可给默认宽度，也不要因为模型写 `"10"` 就整次报错）。 */
function parseBoundedCount(raw: unknown, min: number, max: number): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) return undefined;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

/** `since` accepts an ISO date/date-time or an epoch-millisecond number; `undefined` means "no floor". */
function parseSince(raw: string | undefined): number | undefined | 'invalid' {
  if (raw === undefined || raw.trim() === '') return undefined;
  const text = raw.trim();
  if (/^\d{10,}$/.test(text)) return Number(text);
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 'invalid';
}

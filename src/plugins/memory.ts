import { CompactionTask, defineExtension, defineTool, hook, section } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { AppMemory, AppThread } from '../runtime/docs.js';
import type { PluginServices } from '../runtime/services.js';
import { bodyLength, renderUsage, stripEntryMeta } from '../memory/store.js';
import type { MemoryOp, MemoryScope } from '../memory/store.js';
import type { MemoryConfig } from '../memory/config.js';
import { conversationKey } from '../runtime/ids.js';

/**
 * Rules for when to write and when not to; fixed text, part of every prompt.
 *
 * The text carries **no tag of its own**: `section('memory-guide', …)` below already wraps it as
 * `<memory-guide>…</memory-guide>`, and the hand-written pair that used to sit in this string made the model read
 * two nested layers (08 §2 P3 / T-b). One layer, owned by the harness — the tag is its segment protocol, not ours.
 */
const GUIDE = `记忆有两个作用域，按内容归属选择：

- user —— 关于用户本人的稳定事实：偏好、环境、沟通方式。所有 Bot 共享。
- bot —— 你自己的记忆：经验、踩过的坑、工作习惯、你做过的决定。只有你能看到。

该记：用户纠正过你的事、稳定的偏好、环境事实（路径/命令/版本）、你自己的决定及其原因、反复出现的问题的解法。
不该记：一次性任务进度（用 todo）、能从代码或文档直接查到的内容、**任何密钥/令牌/密码**、未经确认的猜测。

一条一个事实，短而具体。接近上限时先合并或删除旧条目，专题细节放进主题文件（memory_files，其 <!-- topics --> 索引不占 L1 容量）。
写完就用工具返回里的用量数字判断是否该整理。

沉淀纪律：
- 任务收尾最多写 1 条；没有"下一单还能直接用"的坑就写 0 条。
- 同主题优先用 replace 合并更新，不要盲目 add 平行条目；同一模块积累多条细节时，整理进 memory_files（topics/*.md）并 remove 细碎旧条。
- 禁止写入：本次改动的文件清单、任务编号、交付报告内容、一次性进度。
- 超过 80% 容量时禁止直接 add：只能 replace 合并已有条目，或归档进 memory_files 后再 remove 旧条目。
- 若这条坑对所有 Bot 都成立，在报告里写一句「应进入 AGENTS §7」，由 PM 改文档；不要自己新增作用域。`;

const SCOPES = new Set<MemoryScope>(['user', 'bot']);

function scopeError(scope: string): string {
  return `Error: 未知作用域 ${scope}（user | bot）`;
}

export function createMemoryPlugin(services: PluginServices) {
  const memoryTool = defineTool({
    name: 'memory',
    description:
      'Long-term memory (L1). action=view lists entries; add/replace/remove edit exactly one entry. scope: user | bot. replace/remove match a unique entry by substring in old_text.',
    parameters: obj({
      action: str(),
      scope: opt(str()),
      content: opt(str()),
      oldText: opt(str()),
      old_text: opt(str()),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { action?: string; scope?: string; content?: string; oldText?: string; old_text?: string };
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) return { output: [{ type: 'text' as const, text: 'Error: 无法确定当前 Bot' }], isError: true };
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      const scope = (args.scope ?? 'bot') as MemoryScope;
      if (!SCOPES.has(scope)) {
        return { output: [{ type: 'text' as const, text: scopeError(scope) }], isError: true };
      }

      const action = (args.action ?? 'view').toLowerCase();
      const oldText = args.oldText ?? args.old_text ?? '';
      let op: MemoryOp;
      if (action === 'view') op = { action: 'view' };
      else if (action === 'add') op = { action: 'add', content: args.content ?? '' };
      else if (action === 'replace') op = { action: 'replace', oldText, content: args.content ?? '' };
      else if (action === 'remove') op = { action: 'remove', oldText };
      else return { output: [{ type: 'text' as const, text: `Error: 未知 action ${action}（view | add | replace | remove）` }], isError: true };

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
        result.ok && action !== 'view' && services.memoryConfig(bot).injection === 'frozen'
          ? '\n\n本会话提示词要到下次重置或压缩才更新。'
          : '';
      return {
        output: [{ type: 'text' as const, text: `${result.ok ? '' : '✗ '}${result.message}\n\n${renderUsage(result.view)}${frozenNote}` }],
        isError: !result.ok,
        details: { scope, used: result.view.used, limit: result.view.limit },
      };
    },
  });

  const memoryFiles = defineTool({
    name: 'memory_files',
    description:
      'Topic memory files (L3): view / create / str_replace / insert / delete / rename inside one scope (user | bot). The MEMORY.md topic index is maintained automatically.',
    parameters: obj({
      command: str(),
      scope: opt(str()),
      path: str(),
      old_str: opt(str()),
      oldStr: opt(str()),
      new_str: opt(str()),
      newStr: opt(str()),
      insert_line: opt(str()),
      insertLine: opt(str()),
      new_path: opt(str()),
      newPath: opt(str()),
      file_text: opt(str()),
      fileText: opt(str()),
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
        const result = services.memory.writeTopic(scope, name, args.file_text ?? args.fileText ?? '', bot, actor);
        return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
      }
      if (command === 'str_replace') {
        const current = services.memory.readTopic(scope, name, bot);
        const from = args.old_str ?? args.oldStr ?? '';
        const to = args.new_str ?? args.newStr ?? '';
        if (!current.includes(from)) {
          return { output: [{ type: 'text' as const, text: `Error: ${name} 中没有找到要替换的片段` }], isError: true };
        }
        const result = services.memory.writeTopic(scope, name, current.replace(from, to), bot, actor);
        return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
      }
      if (command === 'insert') {
        const current = services.memory.readTopic(scope, name, bot);
        const lines = current.split('\n');
        const at = Math.max(0, Math.min(Number(args.insert_line ?? args.insertLine ?? '0') || 0, lines.length));
        lines.splice(at, 0, args.new_str ?? args.newStr ?? '');
        const result = services.memory.writeTopic(scope, name, lines.join('\n'), bot, actor);
        return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
      }
      if (command === 'delete') {
        const result = services.memory.deleteTopic(scope, name, bot, actor);
        return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
      }
      if (command === 'rename') {
        const current = services.memory.readTopic(scope, name, bot);
        const next = args.new_path ?? args.newPath ?? '';
        if (!next) return { output: [{ type: 'text' as const, text: 'Error: new_path 必填' }], isError: true };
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
    description:
      'Search memory files and past conversations (L2+L3). Use it to recall an earlier decision instead of guessing. `since` (ISO date or epoch ms) restricts to newer hits. A conversation hit carries a `c<conversationId>#e<entryId>` locator: split it into `session_read` `conversationId` / `entryId` to expand that hit.',
    parameters: obj({ query: str(), scope: opt(str()), limit: opt(str()), since: opt(str()) }),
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
    description:
      'Read a window of the transcript around an entry, e.g. to expand a memory_search hit. entryId is the `#e…` part of a hit locator (`c<conversationId>#e<entryId>`); omit it to read the newest entries.',
    parameters: obj({ conversationId: str(), entryId: opt(str()), window: opt(str()) }),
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
        if (!allow) return { decline: true };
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
    sections: [section('memory-guide', () => GUIDE), userProfile, botMemorySection],
    hooks: [snapshotAfterCompaction],
  });
}

/** `since` accepts an ISO date/date-time or an epoch-millisecond number; `undefined` means "no floor". */
function parseSince(raw: string | undefined): number | undefined | 'invalid' {
  if (raw === undefined || raw.trim() === '') return undefined;
  const text = raw.trim();
  if (/^\d{10,}$/.test(text)) return Number(text);
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 'invalid';
}

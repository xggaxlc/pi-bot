import { CompactionTask, defineExtension, defineTool, hook, section } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { AppMemory, AppThread } from '../runtime/docs.js';
import type { PluginServices } from '../runtime/services.js';
import { renderUsage } from '../memory/store.js';
import type { MemoryOp, MemoryScope } from '../memory/store.js';
import type { MemoryConfig } from '../memory/config.js';
import { conversationKey } from '../runtime/ids.js';

/** Rules for when to write and when not to; fixed text, part of every prompt. */
const GUIDE = `<memory-guide>
记忆有三个作用域，按内容归属选择：

- user —— 关于用户本人的稳定事实：偏好、环境、沟通方式。所有 Bot 共享。
- bot —— 你自己学到的东西：经验、踩过的坑、工作习惯。只有你能看到。
- team —— 项目事实与决策。**lead 直接写；成员写入会变成给 lead 的提议。**

该记：用户纠正过你的事、稳定的偏好、环境事实（路径/命令/版本）、团队决策及其原因、反复出现的问题的解法。
不该记：一次性任务进度（用 todo）、能从代码或文档直接查到的内容、**任何密钥/令牌/密码**、未经确认的猜测。

一条一个事实，短而具体。接近上限时先合并或删除旧条目，细节放进主题文件（memory_files）。
写完就用工具返回里的用量数字判断是否该整理。
</memory-guide>`;

const SCOPES = new Set<MemoryScope>(['user', 'bot', 'team']);

export function createMemoryPlugin(services: PluginServices) {
  const memoryTool = defineTool({
    name: 'memory',
    description:
      'Long-term memory (L1). action=view lists entries; add/replace/remove edit exactly one entry. scope: user | bot | team. replace/remove match a unique entry by substring in old_text.',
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
      const { bot, team } = await services.whoIs(conversationKey(api.conversationId));
      const scope = (args.scope ?? 'bot') as MemoryScope;
      if (!SCOPES.has(scope)) {
        return { output: [{ type: 'text' as const, text: `Error: 未知作用域 ${scope}（user | bot | team）` }], isError: true };
      }
      if (scope === 'team' && !team) {
        return { output: [{ type: 'text' as const, text: 'Error: 你不在任何 Team 中，没有 team 记忆。' }], isError: true };
      }

      const action = (args.action ?? 'view').toLowerCase();
      const oldText = args.oldText ?? args.old_text ?? '';
      let op: MemoryOp;
      if (action === 'view') op = { action: 'view' };
      else if (action === 'add') op = { action: 'add', content: args.content ?? '' };
      else if (action === 'replace') op = { action: 'replace', oldText, content: args.content ?? '' };
      else if (action === 'remove') op = { action: 'remove', oldText };
      else return { output: [{ type: 'text' as const, text: `Error: 未知 action ${action}（view | add | replace | remove）` }], isError: true };

      const result = services.memory.apply(scope, op, bot, team, {
        botId: bot.id,
        conversationId: conversationKey(api.conversationId),
        source: 'tool',
      });
      return {
        output: [{ type: 'text' as const, text: `${result.ok ? '' : '✗ '}${result.message}\n\n${renderUsage(result.view)}` }],
        isError: !result.ok,
        details: { scope, used: result.view.used, limit: result.view.limit },
      };
    },
  });

  const memoryFiles = defineTool({
    name: 'memory_files',
    description:
      'Topic memory files (L3): view / create / str_replace / insert / delete / rename inside one scope. The MEMORY.md topic index is maintained automatically.',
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
      const { bot, team } = await services.whoIs(conversationKey(api.conversationId));
      const scope = (args.scope ?? 'bot') as MemoryScope;
      if (!SCOPES.has(scope)) return { output: [{ type: 'text' as const, text: `Error: 未知作用域 ${scope}` }], isError: true };
      const actor = { botId: bot.id, conversationId: conversationKey(api.conversationId), source: 'tool' as const };
      const name = args.path ?? '';
      const command = (args.command ?? 'view').toLowerCase();
      if (!name) return { output: [{ type: 'text' as const, text: 'Error: path 必填' }], isError: true };

      if (command === 'view') {
        const text = services.memory.readTopic(scope, name, bot, team);
        return { output: [{ type: 'text' as const, text: text || `(${name} 不存在或为空)` }] };
      }
      if (command === 'create') {
        if (services.memory.readTopic(scope, name, bot, team)) {
          return { output: [{ type: 'text' as const, text: `Error: ${name} 已存在，请用 str_replace 或 insert` }], isError: true };
        }
        const result = services.memory.writeTopic(scope, name, args.file_text ?? args.fileText ?? '', bot, team, actor);
        return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
      }
      if (command === 'str_replace') {
        const current = services.memory.readTopic(scope, name, bot, team);
        const from = args.old_str ?? args.oldStr ?? '';
        const to = args.new_str ?? args.newStr ?? '';
        if (!current.includes(from)) {
          return { output: [{ type: 'text' as const, text: `Error: ${name} 中没有找到要替换的片段` }], isError: true };
        }
        const result = services.memory.writeTopic(scope, name, current.replace(from, to), bot, team, actor);
        return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
      }
      if (command === 'insert') {
        const current = services.memory.readTopic(scope, name, bot, team);
        const lines = current.split('\n');
        const at = Math.max(0, Math.min(Number(args.insert_line ?? args.insertLine ?? '0') || 0, lines.length));
        lines.splice(at, 0, args.new_str ?? args.newStr ?? '');
        const result = services.memory.writeTopic(scope, name, lines.join('\n'), bot, team, actor);
        return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
      }
      if (command === 'delete') {
        const result = services.memory.deleteTopic(scope, name, bot, team, actor);
        return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
      }
      if (command === 'rename') {
        const current = services.memory.readTopic(scope, name, bot, team);
        const next = args.new_path ?? args.newPath ?? '';
        if (!next) return { output: [{ type: 'text' as const, text: 'Error: new_path 必填' }], isError: true };
        const written = services.memory.writeTopic(scope, next, current, bot, team, actor);
        if (!written.ok) return { output: [{ type: 'text' as const, text: written.message }], isError: true };
        const removed = services.memory.deleteTopic(scope, name, bot, team, actor);
        return { output: [{ type: 'text' as const, text: `已重命名为 ${next}${removed.ok ? '' : `（旧文件删除失败：${removed.message}）`}` }] };
      }
      return { output: [{ type: 'text' as const, text: `Error: 未知 command ${command}` }], isError: true };
    },
  });

  const memorySearch = defineTool({
    name: 'memory_search',
    description:
      'Search memory files and past conversations (L2+L3). Use it to recall an earlier decision instead of guessing. `since` (ISO date or epoch ms) restricts to newer hits.',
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
      });
      return { output: [{ type: 'text' as const, text }] };
    },
  });

  const sessionRead = defineTool({
    name: 'session_read',
    description: 'Read a window of the transcript around an entry, e.g. to expand a memory_search hit.',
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

  const memoryProposals = defineTool({
    name: 'memory_proposals',
    description: 'Team memory proposals from members: list pending ones, then accept or reject them. Lead only.',
    parameters: obj({ action: str(), id: opt(str()) }),
    execute: async (rawArgs, api) => {
      const args = rawArgs as { action?: string; id?: string };
      const result = await services.memoryProposals({
        conversationId: conversationKey(api.conversationId),
        action: (args.action ?? 'list') as 'list' | 'accept' | 'reject',
        proposalId: args.id,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  // ------------------------------------------------------------- sections
  /**
   * One L1 section. Two injection modes (design §4.1):
   * - `frozen` (default): render `app.memory.snapshot`, frozen when the thread was created. The
   *   prompt stays byte-identical for the whole conversation, so provider prompt caches keep hitting.
   * - `live`: read the files on every request. A write is visible on the very next turn, but the
   *   system section changes whenever memory changes, which invalidates the prompt cache.
   * The limit in the label comes from the bot's own plugin config, not from a constant.
   */
  const memorySection = (scope: MemoryScope) =>
    section(scope === 'user' ? 'user-profile' : `${scope}-memory`, async (input, ctx) => {
      const { bot, team } = await services.whoIs(conversationKey(input.conversationId));
      if (scope === 'team' && !team) return undefined;
      const config: MemoryConfig = services.memoryConfig(bot);

      if (config.injection === 'live') {
        const view = services.memory.read(scope, bot, team);
        if (!view.text.trim()) return undefined;
        return `${view.text.trim()}\n\n(${view.used}/${view.limit} 字符)`;
      }

      const doc = await input.read.snapshot(AppMemory, input.conversationId, ctx);
      const text = doc?.[scope];
      if (!text?.trim()) return undefined;
      const limit = config.limits[scope];
      return `${text.trim()}\n\n(${text.length}/${limit} 字符)`;
    });

  const userProfile = memorySection('user');
  const botMemorySection = memorySection('bot');
  const teamMemory = memorySection('team');

  /**
   * Compaction is one of the moments the prompt changes anyway (design §4.1), so it is the right
   * time to re-freeze the snapshot: the summarization request itself is followed by a new context,
   * and therefore by a new request. `beforeCompact` runs before the summary is built, so the fresh
   * snapshot is in place for the first post-compaction turn. The hook returns `undefined` so the
   * compaction proceeds normally and the conversation never waits on memory work.
   */
  const snapshotAfterCompaction = hook(CompactionTask, {
    beforeCompact: async (_compaction, api) => {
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
    tools: [memoryTool, memoryFiles, memorySearch, sessionRead, memoryProposals],
    sections: [section('memory-guide', () => GUIDE), userProfile, botMemorySection, teamMemory],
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

import type { BotConfig } from '../../../domain/types.js';
import { renderUsage, type MemoryOp, type MemoryScope } from '../../../memory/store.js';
import type { PluginServices } from '../../services.js';
import { parseSince } from '../formatting.js';
import type { BridgeToolResult } from '../types.js';

const SCOPES = new Set<MemoryScope>(['user', 'bot']);

export async function runMemoryTool(
  services: PluginServices,
  bot: BotConfig,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const scope = (typeof args.scope === 'string' && args.scope ? args.scope : 'bot') as MemoryScope;
  if (!SCOPES.has(scope)) {
    return { text: `Error: 未知作用域 ${scope}（user | bot）`, isError: true };
  }
  const action = (typeof args.action === 'string' && args.action ? args.action : 'view').toLowerCase();
  const oldText = typeof args.oldText === 'string' ? args.oldText : '';
  const content = typeof args.content === 'string' ? args.content : '';
  let op: MemoryOp;
  if (action === 'view') op = { action: 'view' };
  else if (action === 'add') op = { action: 'add', content };
  else if (action === 'replace') op = { action: 'replace', oldText, content };
  else if (action === 'remove') op = { action: 'remove', oldText };
  else if (action === 'history') op = { action: 'history', limit: boundedCount(args.limit, 1, 100) };
  else if (action === 'undo') {
    // 与原生 `memory` 工具同一套语义：eventId 必填，不猜。
    const eventId = typeof args.eventId === 'number' && Number.isFinite(args.eventId) ? Math.trunc(args.eventId) : 0;
    if (eventId <= 0) {
      return { text: 'Error: undo 需要 eventId（来自 action="history" 输出里的 #号）', isError: true };
    }
    op = { action: 'undo', eventId };
  } else {
    return { text: `Error: 未知 action ${action}（view | add | replace | remove | history | undo）`, isError: true };
  }

  const result = services.memory.apply(scope, op, bot, {
    botId: bot.id,
    conversationId,
    source: 'tool',
    userText:
      action === 'add' || action === 'replace'
        ? await services.lastUserMessage(conversationId)
        : undefined,
  });
  // 与原生工具一致：`history` 只回账本（它自己就是一行一条），不再贴整篇记忆。
  const usage = action === 'history' ? '' : `\n\n${renderUsage(result.view)}`;
  return {
    text: `${result.ok ? '' : '✗ '}${result.message}${usage}`,
    isError: !result.ok,
  };
}

/** `limit` 这类计数参数：非数字 / 越界就回到默认（见原生 `memory` 工具的同名处理）。 */
function boundedCount(raw: unknown, min: number, max: number): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) return undefined;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

export function runMemoryFilesTool(
  services: PluginServices,
  bot: BotConfig,
  conversationId: string,
  args: Record<string, unknown>,
): BridgeToolResult {
  const scope = (typeof args.scope === 'string' && args.scope ? args.scope : 'bot') as MemoryScope;
  if (!SCOPES.has(scope)) {
    return { text: `Error: 未知作用域 ${scope}（user | bot）`, isError: true };
  }
  const actor = { botId: bot.id, conversationId, source: 'tool' as const };
  const name = typeof args.path === 'string' ? args.path : '';
  const command = (typeof args.command === 'string' && args.command ? args.command : 'view').toLowerCase();
  if (!name) return { text: 'Error: path 必填', isError: true };

  if (command === 'view') {
    const text = services.memory.readTopic(scope, name, bot);
    return { text: text || `(${name} 不存在或为空)` };
  }
  if (command === 'create') {
    if (services.memory.readTopic(scope, name, bot)) {
      return { text: `Error: ${name} 已存在，请用 str_replace 或 insert`, isError: true };
    }
    const result = services.memory.writeTopic(scope, name, typeof args.fileText === 'string' ? args.fileText : '', bot, actor);
    return { text: result.message, isError: !result.ok };
  }
  if (command === 'str_replace') {
    const current = services.memory.readTopic(scope, name, bot);
    const from = typeof args.oldText === 'string' ? args.oldText : '';
    const to = typeof args.newText === 'string' ? args.newText : '';
    if (!current.includes(from)) {
      return {
        text: `Error: ${name} 中没有找到要替换的片段（先用 command="view" 核对原文，确认 oldText 精确匹配）`,
        isError: true,
      };
    }
    const result = services.memory.writeTopic(scope, name, current.replace(from, to), bot, actor);
    return { text: result.message, isError: !result.ok };
  }
  if (command === 'insert') {
    const current = services.memory.readTopic(scope, name, bot);
    const lines = current.split('\n');
    const at = Math.max(0, Math.min(Number(args.insertLine ?? '0') || 0, lines.length));
    lines.splice(at, 0, typeof args.newText === 'string' ? args.newText : '');
    const result = services.memory.writeTopic(scope, name, lines.join('\n'), bot, actor);
    return { text: result.message, isError: !result.ok };
  }
  if (command === 'delete') {
    const result = services.memory.deleteTopic(scope, name, bot, actor);
    return { text: result.message, isError: !result.ok };
  }
  if (command === 'rename') {
    const current = services.memory.readTopic(scope, name, bot);
    const next = typeof args.newPath === 'string' ? args.newPath : '';
    if (!next) return { text: 'Error: newPath 必填', isError: true };
    const written = services.memory.writeTopic(scope, next, current, bot, actor);
    if (!written.ok) return { text: written.message, isError: true };
    const removed = services.memory.deleteTopic(scope, name, bot, actor);
    return {
      text: `已重命名为 ${next}${removed.ok ? '' : `（旧文件删除失败：${removed.message}）`}`,
    };
  }
  return { text: `Error: 未知 command ${command}`, isError: true };
}

export async function runMemorySearchTool(
  services: PluginServices,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const scope = args.scope === 'conversations' || args.scope === 'memory' ? args.scope : 'all';
  const since = parseSince(args.since);
  if (since === 'invalid') {
    return {
      text: `Error: 无法解析 since「${String(args.since)}」，请用 ISO 日期（2025-01-31）或毫秒时间戳。`,
      isError: true,
    };
  }
  const text = await services.searchMemory({
    conversationId,
    query: typeof args.query === 'string' ? args.query : '',
    scope,
    limit: Number(args.limit ?? '8') || 8,
    since,
    via: 'tool',
  });
  return { text };
}

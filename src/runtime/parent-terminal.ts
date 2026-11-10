import type { PluginServices } from './services.js';

const TERMINAL_PARENT = new Set(['completed', 'failed', 'cancelled', 'timeout']);

/**
 * True when `parentConversationId` is a dedicated work-order session whose board row is already terminal.
 *
 * Two callers need the same answer, which is why it lives here instead of inside `subagent.ts`:
 * - a subagent's `report` drops its follow-up into a finished work order (`app.subagent_run`);
 * - `spawn_subagent` refuses to continue a subagent whose parent work order is over (D149 §1 rule 7).
 *
 * Historical rows store the executor dm in `taskConversationId`; those are not this session, and a follow-up into
 * the dm is still delivered. A session owns one row, so the second condition (`taskConversationId !== conversationId`,
 * i.e. "not a dm row") stays in JS; the session lookup itself is an indexed query (D136) instead of a 2000-row page
 * filtered in JS.
 */
export function parentWorkOrderIsTerminal(services: Pick<PluginServices, 'db'>, parentConversationId: string): boolean {
  if (!parentConversationId) return false;
  const rows = services.db
    .listTasks({ taskConversationId: parentConversationId })
    .filter((task) => Boolean(task.taskConversationId) && task.taskConversationId !== task.conversationId);
  if (rows.length === 0) return false;
  return rows.every((task) => TERMINAL_PARENT.has(task.status));
}

import type { MemoryActor, MemoryEvent, MemoryOp, MemoryResult, MemoryScope } from '../contracts/memory.js';
import type { BotConfig } from '../domain/types.js';
import { renderMemoryHistory } from './events-render.js';

/**
 * `apply` 的两个「不写条目」分支：`history`（只看账本）与 `undo`（撤销一条既有变更）。
 *
 * 单开一个文件是因为 `store.ts` 卡在 800 行棘轮上：账本渲染、撤销早拒各自独立（`events-render.ts` /
 * `undo-guard.ts`），这里只剩调度。
 *
 * 为什么不在这里自己发「记忆变了」的通知：`withWriteNotice` 只在**真的动过记忆文件**时才发布
 * （`markLanded` 由 `writeMemoryFile` / `removeMemoryFile` 记账）。`history` 一个字节都不改，自然不发；
 * `undo` 走的是 `store.undo` 自己那层（它按**被撤销事件**的 scope/owner 包），且在 `store.undo` 里已经拒绝
 * 了跨作用域调用，所以外层这层 scope 与内层一致，不会多发一条。
 */
/** `limit` 这类计数参数：非数字 / 空值返回 `undefined` 回到默认，越界 clamp 到 `[min, max]`。 */
export function parseBoundedCount(raw: unknown, min: number, max: number): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) return undefined;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

/** 解析 `undo` 的 `eventId`（非有限正整数统一归 0，交由调用方报错，不猜编号）。 */
export function parseUndoEventId(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.trunc(raw) : 0;
}

/** `frozen` 注入模式下，写/删/撤成功后提示本会话快照要到下次重置或压缩才更新。 */
export function formatFrozenMemoryNote(
  ok: boolean,
  action: string,
  services: { memoryConfig?: (bot: BotConfig) => { injection: string } },
  bot: BotConfig,
): string {
  return ok && action !== 'view' && action !== 'history' && services.memoryConfig?.(bot).injection === 'frozen'
    ? '\n\n本会话提示词要到下次重置或压缩才更新。'
    : '';
}

export interface MemoryLedgerStore {
  read(scope: MemoryScope, bot: BotConfig): MemoryResult['view'];
  ownerFor(scope: MemoryScope, bot: BotConfig): string;
  history(scope: MemoryScope, bot: BotConfig, limit?: number): MemoryEvent[];
  undo(
    eventId: number,
    actor: MemoryActor,
    expect?: { scope: MemoryScope; owner: string },
    bot?: BotConfig,
  ): { ok: boolean; message: string };
}

/** `op` 只收 `history` / `undo`：其它分支是真正的写入，留在 `store.applyInner`。 */
export function applyLedgerOp(
  store: MemoryLedgerStore,
  op: Extract<MemoryOp, { action: 'history' } | { action: 'undo' }>,
  scope: MemoryScope,
  bot: BotConfig,
  actor: MemoryActor,
): MemoryResult {
  if (op.action === 'history') {
    // 默认 30 条（`history` 自己的默认）；显式传 `limit` 时按调用方的数走。
    const events = op.limit === undefined ? store.history(scope, bot) : store.history(scope, bot, op.limit);
    return { ok: true, message: renderMemoryHistory(events), view: store.read(scope, bot) };
  }
  // 带上调用方的 scope 与 owner：撤别的作用域要先按那个作用域过审批，撤别的 Bot 的记录则直接拒绝
  // （`eventId` 是全局自增的，不核归属等于任何 Bot 都能改别人的记忆）。见 `store.undo`。
  const owner = store.ownerFor(scope, bot);
  const undone = store.undo(op.eventId, actor, { scope, owner }, bot);
  return { ok: undone.ok, message: undone.message, view: store.read(scope, bot) };
}

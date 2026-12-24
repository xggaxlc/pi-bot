import fs from 'node:fs';
import type { MemoryActor, MemoryEvent, MemoryScope } from '../contracts/memory.js';

/** Ops that carry a before/after pair and may be undone. `edit` 是整篇保存（`replaceAll`，`PUT /memory` 与 UI 写）；
 * `topic:*` / `topic-delete:*` 改的是 L3 主题文件；`search` 是审计行（D46），before/after 故意为空 —— 撤它会把
 * 它指向的文件清空（D47 把它排除在外）。 */
const UNDOABLE_OPS = new Set(['add', 'replace', 'remove', 'edit']);

export function isUndoableMemoryOp(op: string): boolean {
  return UNDOABLE_OPS.has(op) || op.startsWith('topic:') || op.startsWith('topic-delete:');
}

/** 判「这条撤销过没有」时往回看多少条账本（`undo` 只可能出现在被撤销事件之后）。 */
const UNDO_LEDGER_SCAN = 500;

/**
 * 工具侧撤销时声明「我撤的是我自己的记忆」。`owner` 与 `MemoryStore.ownerFor()` 同口径（`bot` 作用域是 bot id，
 * `user` 作用域是 `'global'`）—— 这个值必须由调用方从自己的 bot 对象算出来，不能来自账本（否则等于没核）。
 */
export interface UndoExpectation {
  scope?: MemoryScope;
  owner?: string;
}

/**
 * 撤销前的早拒：只在「这条记录已经不能撤」时返回中文原因（`undefined` = 可以撤）。
 *
 * 为什么需要它：`undo` 做的事是「把这条记录留下的 before 原样写回去」，它本身不记得自己撤过谁 —— 于是同一条
 * `add` 可以撤两次，第二次照样返回「已撤销变更 #N」，而内容其实什么都没变（或者更糟：把之后写的东西顶掉）。
 * 账本里 `undo` 事件的 before / after 正好是被撤销事件的 after / before，所以「有没有更晚的 undo 把它倒回去过」
 * 是可判定的。
 *
 * 已知取舍：这里认的是**内容对**而不是「父子指针」（账本没有这一列，加列要做迁移，与本项的成本不成比例）。
 * 极少数情况下两条内容完全相同的变更会互相认错 —— 那种情况下无论是拦下还是放行，结果都是同一份内容，
 * 所以按「宁可不撤」处理。
 */
export function undoRefusal(event: MemoryEvent, ledger: readonly MemoryEvent[]): string | undefined {
  const earlier = ledger.find(
    (row) => row.id > event.id && row.op === 'undo' && row.before === event.after && row.after === event.before,
  );
  if (earlier) return `#${event.id} 已经撤销过了（撤销记录 #${earlier.id}），不需要再撤一次`;
  return undefined;
}

/**
 * 撤销的安全前提：这条记录之后，**同一个文件**没有再落过写入。
 *
 * `memory_events` 的 before / after 是整篇快照，撤销就是把 before 原样写回去 —— 于是撤一条旧记录会连带
 * 抹掉它之后的每一条。账本开放给模型（`action="history"`）之后，模型一眼能看见几十条旧记录，这个坑就从
 * 「UI 手滑一次」变成「模型常犯」，所以只允许撤**最后一次**写入：想撤更早的，按时间倒着撤（撤掉最新的那条
 * 之后，上一条就重新是「最新」）；或者用 view 看现状，再用 replace / remove 精确改。
 *
 * 判据是文件内容而不是账本里的先后：内容对得上说明之后确实没改过；文件被人在外面编辑过也算「改过」。
 */
export function staleUndoRefusal(event: MemoryEvent, currentText: string): string | undefined {
  if (currentText === event.after) return undefined;
  return (
    `#${event.id} 之后记忆又改过，撤销会把那些更新的内容一起抹掉，所以只允许撤销最后一次写入。` +
    '请先用 action="view" 看现状，再用 replace / remove 精确修改；确实要回到旧版本，就从最新的一条往前撤。'
  );
}

/** 撤销落盘要用的 store 能力（实现见 `MemoryStore.undoHost`）：写文件与记账仍然只有 store 那条路。 */
export interface UndoHost {
  /** 按 eventId 取一行账本（`undefined` = 没有这条）。 */
  event(id: number): MemoryEvent | undefined;
  /** 同一 scope/owner 的最近 N 条账本，用来判「这条是不是已经撤过」。 */
  events(scope: MemoryScope, owner: string, limit: number): MemoryEvent[];
  /** store 的写通知壳（只在真的动过文件时才发「记忆变了」）。 */
  withWriteNotice<T>(scope: MemoryScope, owner: string, fn: () => T): T;
  /** 事件会落到哪个文件：L1 主文件，或 `topic:*` / `topic-delete:*` 指向的主题文件。 */
  fileFor(event: MemoryEvent): string;
  read(file: string): string;
  write(file: string, text: string): void;
  remove(file: string): void;
  /** 撤销成功但不必动文件时（主题文件已被人先删掉）也记一笔「落过盘」，让外层照发一次通知。 */
  markLanded(): void;
  upsertDoc(input: { scope: MemoryScope; owner: string; path: string; text: string }): void;
  deleteDoc(input: { scope: MemoryScope; owner: string; path: string }): void;
  /** 撤销本身记成一条新事件（`before` / `after` 正好是被撤销事件的反向），所以可重复审计。 */
  recordUndo(event: MemoryEvent, actor: MemoryActor): void;
  syncTopicIndex(scope: MemoryScope, owner: string): void;
}

/**
 * Restore the value a change replaced. The undo itself is recorded as a new event.
 *
 * 调用方（`MemoryStore.undo`）已经做完三道早拒（存在 / 作用域 / 归属 / 已撤过 / 之后又改过），并且用
 * `withWriteNotice` 包好了这次写入 —— 这里只管落盘与返回人话。
 */
export function runUndo(
  host: UndoHost,
  eventId: number,
  event: MemoryEvent,
  actor: MemoryActor,
): { ok: boolean; message: string } {
  if (event.op.startsWith('topic:') || event.op.startsWith('topic-delete:')) {
    const topicFile = host.fileFor(event);
    if (event.before === '') {
      if (fs.existsSync(topicFile)) host.remove(topicFile);
      // 撤销已经成功了：文件被人先删掉也照样发一条（重构前就是如此，重取一次是幂等的）。
      else host.markLanded();
      host.deleteDoc({ scope: event.scope, owner: event.owner, path: topicFile });
    } else {
      host.write(topicFile, event.before);
      host.upsertDoc({ scope: event.scope, owner: event.owner, path: topicFile, text: event.before });
    }
    host.recordUndo(event, actor);
    host.syncTopicIndex(event.scope, event.owner);
    return { ok: true, message: `已撤销变更 #${eventId}` };
  }

  const file = host.fileFor(event);
  if (event.before.length > 0 && !fs.existsSync(file)) return { ok: false, message: '目标文件不存在' };
  host.write(file, event.before);
  host.upsertDoc({ scope: event.scope, owner: event.owner, path: file, text: event.before });
  host.recordUndo(event, actor);
  host.syncTopicIndex(event.scope, event.owner);
  return { ok: true, message: `已撤销变更 #${eventId}` };
}

/** 判定结果：要么给出这条事件（可以撤），要么给出人话原因（不能撤）。 */
export type UndoDecision = { event: MemoryEvent } | { message: string };

/**
 * 撤销前的全部判定（纯读，不写任何文件）。调用方拿到 `event` 之后**必须立刻**把它交给
 * `withWriteNotice(event.scope, event.owner, () => runUndo(...))` —— 判定阶段没有副作用，写通知只在落盘那一层发。
 *
 * `expect` 是**工具侧**声明的「我撤的是我自己那份记忆」（原生 `memory` 工具与 ACP 桥接都传）；UI 路由不传，
 * 保持老行为（它本来就按会话所属 Bot 取账本）。四道早拒都在这里，因为它们防的都是数据被写坏：
 * 1. 存在：`eventId` 来自 `history`，写错一个数字不该静默变成「撤销成功」；
 * 2. 作用域：撤 `user` 作用域要先按 `user` 过审批（`memory.write.user`），换了作用域直接说清楚；
 * 3. 归属：`eventId` 全局自增，不核 owner 就能拿一个编号去撤**别的 Bot** 的记忆；
 * 4. 之后又改过 / 已经撤过：`before` / `after` 是整篇快照，撤一条旧记录会把之后写的条目一起抹掉。
 */
export function decideUndo(host: UndoHost, eventId: number, expect?: UndoExpectation): UndoDecision {
  const event = host.event(eventId);
  if (!event) return { message: `没有找到 #${eventId} 这条变更记录（用 action="history" 看最近的 eventId）` };
  if (expect?.scope !== undefined && event.scope !== expect.scope) {
    return { message: `#${eventId} 属于 ${event.scope} 作用域，请显式传 scope="${event.scope}" 再撤销` };
  }
  if (expect?.owner !== undefined && event.owner !== expect.owner) {
    return { message: `#${eventId} 不是当前 Bot 的记忆记录，不能撤销` };
  }
  // Only a write can be undone. A read (`op: 'search'`, D46) carries empty before/after by design, so
  // restoring it would blank the file it points at.
  if (!isUndoableMemoryOp(event.op)) {
    return { message: `#${eventId} 是 ${event.op} 记录，不能撤销（只有写入类可撤销：add / replace / remove / edit / 主题文件）` };
  }
  const refusal = undoRefusal(event, host.events(event.scope, event.owner, UNDO_LEDGER_SCAN));
  if (refusal) return { message: refusal };
  const stale = staleUndoRefusal(event, host.read(host.fileFor(event)));
  if (stale) return { message: stale };
  return { event };
}

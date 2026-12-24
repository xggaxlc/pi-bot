import fs from 'node:fs';
import type { MemoryActor, MemoryEvent, MemoryLimits, MemoryScope } from '../contracts/memory.js';
import { writeTextAtomic } from '../util/files.js';

/** Ops that carry a before/after pair and may be undone. `edit` 是整篇保存（`replaceAll`，`PUT /memory` 与 UI 写）；
 * `topic:*` / `topic-delete:*` 改的是 L3 主题文件；`search` 是审计行（D46），before/after 故意为空 —— 撤它会把
 * 它指向的文件清空（D47 把它排除在外）。 */
const UNDOABLE_OPS = new Set(['add', 'replace', 'remove', 'edit']);
const TOPICS_MARKER = '<!-- topics -->';

export function isUndoableMemoryOp(op: string): boolean {
  return UNDOABLE_OPS.has(op) || op.startsWith('topic:') || op.startsWith('topic-delete:');
}

/** 判「这条撤销过没有」与「之后同目标还有没有生效变更」时往回看多少条非 search 写入/撤销账本。 */
const UNDO_LEDGER_SCAN = 500;

/** 与 `MemoryStore.undoTargetFile` 同口径：把 L3 主题写入与删除归到同一个目标键。 */
const TOPIC_OP_RE = /^topic(?:-delete)?:(.*)$/;

export function writeTargetKey(opOrEvent: string | Pick<MemoryEvent, 'op' | 'target'>): string | undefined {
  if (typeof opOrEvent !== 'string') {
    if (opOrEvent.target) return opOrEvent.target;
    return writeTargetKey(opOrEvent.op);
  }
  const topic = TOPIC_OP_RE.exec(opOrEvent);
  if (topic) return `topic:${topic[1]!}`;
  if (UNDOABLE_OPS.has(opOrEvent)) return 'l1';
  return undefined;
}

/** 剥离 L1 文件末尾的 `<!-- topics -->` 自动索引段（不用于 L3 主题文件）。 */
export function stripTopicsSection(text: string): string {
  return text.replace(/\n*<!-- topics -->[\s\S]*$/, '');
}

/** 提取 L1 文件末尾的 `<!-- topics -->` 自动索引段。 */
export function extractTopicsFromText(text: string): string {
  const index = text.indexOf(TOPICS_MARKER);
  return index >= 0 ? text.slice(index).trim() : '';
}

/**
 * 按 `id` 正序配对账本里的写入事件与 `undo` 行：
 * - 优先使用精确列 `undoesEventId` / `target` 配对，不走启发式；
 * - 对历史行（`undoesEventId` 为 null/undefined），回退到按目标栈顶优先匹配 `(before, after)` 反向相等的记录，
 *   找不到再退回栈内更早的匹配项（兼容历史非 LIFO 账本）；
 * - 返回 `undoneBy`（已被撤销的事件 id → 对应的 `undo` 行）与 `latestActiveByTarget`（各目标当前最新一条未撤销的写入）。
 */
function analyzeUndoLedger(
  event: MemoryEvent,
  ledger: readonly MemoryEvent[],
): { undoneBy: Map<number, MemoryEvent>; latestActiveByTarget: Map<string, MemoryEvent> } {
  const byId = new Map<number, MemoryEvent>();
  for (const row of ledger) byId.set(row.id, row);
  if (!byId.has(event.id)) byId.set(event.id, event);
  const ordered = [...byId.values()].sort((a, b) => a.id - b.id);

  const stacks = new Map<string, MemoryEvent[]>();
  const undoneBy = new Map<number, MemoryEvent>();

  for (const row of ordered) {
    if (row.op === 'undo') {
      // 精确配对路径：新写入的 undo 行带有 undoesEventId。
      if (typeof row.undoesEventId === 'number' && row.undoesEventId > 0) {
        const preferredTargets = row.target && stacks.has(row.target)
          ? [row.target, ...[...stacks.keys()].filter((k) => k !== row.target)]
          : [...stacks.keys()];
        for (const t of preferredTargets) {
          const stack = stacks.get(t)!;
          const idx = stack.findIndex((item) => item.id === row.undoesEventId);
          if (idx >= 0) {
            stack.splice(idx, 1);
            break;
          }
        }
        undoneBy.set(row.undoesEventId, row);
        continue;
      }

      // 历史兼容路径：undoesEventId 为空时回退按 (before, after) 反向匹配。
      const candidateTargets = row.target ? (stacks.has(row.target) ? [row.target] : []) : [...stacks.keys()];
      let matchTarget: string | undefined;
      let matchIndex = -1;
      let matchId = -1;
      for (const t of candidateTargets) {
        const stack = stacks.get(t)!;
        if (stack.length === 0) continue;
        const top = stack[stack.length - 1]!;
        if (top.before === row.after && top.after === row.before && top.id > matchId) {
          matchTarget = t;
          matchIndex = stack.length - 1;
          matchId = top.id;
        }
      }
      if (matchTarget === undefined) {
        for (const t of candidateTargets) {
          const stack = stacks.get(t)!;
          for (let i = stack.length - 1; i >= 0; i -= 1) {
            const item = stack[i]!;
            if (item.before === row.after && item.after === row.before && item.id > matchId) {
              matchTarget = t;
              matchIndex = i;
              matchId = item.id;
              break;
            }
          }
        }
      }
      if (matchTarget !== undefined && matchIndex >= 0) {
        const [matched] = stacks.get(matchTarget)!.splice(matchIndex, 1);
        undoneBy.set(matched!.id, row);
      }
      continue;
    }

    const target = writeTargetKey(row);
    if (target) {
      let stack = stacks.get(target);
      if (!stack) {
        stack = [];
        stacks.set(target, stack);
      }
      stack.push(row);
    }
  }

  const latestActiveByTarget = new Map<string, MemoryEvent>();
  for (const [t, stack] of stacks) {
    if (stack.length > 0) latestActiveByTarget.set(t, stack[stack.length - 1]!);
  }
  return { undoneBy, latestActiveByTarget };
}

/**
 * 工具侧撤销时声明「我撤的是我自己的记忆」。`owner` 与 `MemoryStore.ownerFor()` 同口径（`bot` 作用域是 bot id，
 * `user` 作用域是 `'global'`）—— 这个值必须由调用方从自己的 bot 对象算出来，不能来自账本（否则等于没核）。
 */
export interface UndoExpectation {
  scope?: MemoryScope;
  owner?: string;
}

/** 撤销前的早拒：只在「这条记录已经不能撤」时返回中文原因（`undefined` = 可以撤）。 */
export function undoRefusal(event: MemoryEvent, ledger: readonly MemoryEvent[]): string | undefined {
  const { undoneBy } = analyzeUndoLedger(event, ledger);
  const earlier = undoneBy.get(event.id);
  if (earlier) return `#${event.id} 已经撤销过了（撤销记录 #${earlier.id}），不需要再撤一次`;
  return undefined;
}

/**
 * 撤销的安全前提：这条记录之后，**同一个文件**既没有外部改动（L1 比较时忽略自动维护的 `<!-- topics -->` 索引段），
 * 也没有更晚的生效写入事件。
 */
export function staleUndoRefusal(
  event: MemoryEvent,
  currentText: string,
  ledger: readonly MemoryEvent[] = [],
): string | undefined {
  const target = writeTargetKey(event);
  const matchesCurrent =
    target === 'l1'
      ? stripTopicsSection(currentText) === stripTopicsSection(event.after)
      : currentText === event.after;
  if (!matchesCurrent) {
    return (
      `#${event.id} 之后记忆又改过，撤销会把那些更新的内容一起抹掉，所以只允许撤销最后一次写入。` +
      '请先用 action="view" 看现状，再用 replace / remove 精确修改；确实要回到旧版本，就从最新的一条往前撤。'
    );
  }
  if (target) {
    const { latestActiveByTarget } = analyzeUndoLedger(event, ledger);
    const latest = latestActiveByTarget.get(target);
    if (latest && latest.id > event.id) {
      return (
        `#${event.id} 之后记忆又改过（存在更晚的写入 #${latest.id}），撤销会把那些更新的内容一起抹掉，所以只允许撤销最后一次写入。` +
        '请先用 action="view" 看现状，再用 replace / remove 精确修改；确实要回到旧版本，就从最新的一条往前撤。'
      );
    }
  }
  return undefined;
}

/** 撤销落盘要用的 store 能力（实现见 `MemoryStore.undoHost`）：写文件与记账仍然只有 store 那条路。 */
export interface UndoHost {
  /** 按 eventId 取一行账本（`undefined` = 没有这条）。 */
  event(id: number): MemoryEvent | undefined;
  /** 同一 scope/owner 的最近 N 条非 search 写入/撤销账本，用来判「这条是不是已经撤过」。 */
  events(scope: MemoryScope, owner: string, limit: number): MemoryEvent[];
  /** 可选：超过扫描窗口时按 `id >= minId` 拉取后续全部非 search 事件。 */
  eventsSince?(scope: MemoryScope, owner: string, minId: number): MemoryEvent[];
  /** 事件会落到哪个文件：L1 主文件，或 `topic:*` / `topic-delete:*` 指向的主题文件。 */
  fileFor(event: MemoryEvent): string;
  read(file: string): string;
  write(file: string, text: string): void;
  remove(file: string): void;
  /** 撤销成功但不必动文件时（主题文件已被人先删掉）也记一笔「落过盘」，让外层照发一次通知。 */
  markLanded(): void;
  upsertDoc(input: { scope: MemoryScope; owner: string; path: string; text: string }): void;
  deleteDoc(input: { scope: MemoryScope; owner: string; path: string }): void;
  /** 撤销本身记成一条新事件（`before` / `after` 为反向，同时写精确 `target` 与 `undoesEventId`）。 */
  recordUndo(event: MemoryEvent, actor: MemoryActor): void;
  syncTopicIndex(scope: MemoryScope, owner: string): void;
  /** 复核恢复内容时的容量限制、敏感串与 L1 正文长度。 */
  limitsFor(event: MemoryEvent): MemoryLimits;
  topicCount(scope: MemoryScope, owner: string): number;
  findSecret(text: string): string | undefined;
  bodyLength(text: string): number;
}

function rollbackDisk(file: string, existed: boolean, prevDisk: string): void {
  try {
    if (existed) writeTextAtomic(file, prevDisk);
    else if (fs.existsSync(file)) fs.rmSync(file, { force: true });
  } catch {
    // Preserve the original database error.
  }
}

function rollbackDocMirror(
  host: UndoHost,
  event: MemoryEvent,
  file: string,
  existed: boolean,
  prevDisk: string,
): void {
  try {
    if (existed) host.upsertDoc({ scope: event.scope, owner: event.owner, path: file, text: prevDisk });
    else host.deleteDoc({ scope: event.scope, owner: event.owner, path: file });
  } catch {
    // Best-effort revert; preserve the original error.
  }
}

/**
 * Restore the value a change replaced. The undo itself is recorded as a new event.
 *
 * 调用方（`MemoryStore.undo`）已经做完四道早拒（存在 / 作用域 / 归属 / 已撤过或之后又改过），并且用
 * `withWriteNotice` 包好了这次写入 —— 这里负责复核容量与敏感串、落盘与 DB 异常回滚。
 */
export function runUndo(
  host: UndoHost,
  eventId: number,
  event: MemoryEvent,
  actor: MemoryActor,
): { ok: boolean; message: string } {
  const isTopicWrite = event.op.startsWith('topic:');
  const isTopicDelete = event.op.startsWith('topic-delete:');
  const limits = host.limitsFor(event);

  if (event.before) {
    const secret = host.findSecret(event.before);
    if (secret) {
      return { ok: false, message: `拒绝撤销：旧内容看起来包含 ${secret}。密钥不要写进记忆。` };
    }
  }

  if (isTopicWrite || isTopicDelete) {
    const topicFile = host.fileFor(event);
    const existed = fs.existsSync(topicFile);
    // 只有「写入前确实没有这个文件」才删：`before === ''` 也可能是在覆盖一个已存在的空主题（#1003），
    // 那一次撤销要恢复成空文件并保留索引。旧账本没记 `beforeExisted`（null）→ 按原语义处理。
    const shouldRemove = isTopicWrite && event.before === '' && event.beforeExisted !== true;

    if (!shouldRemove) {
      if (event.before.length > limits.topicFile) {
        return {
          ok: false,
          message: `拒绝撤销：旧内容长度 ${event.before.length} 超过主题文件上限 ${limits.topicFile} 字符。`,
        };
      }
      if (!existed && host.topicCount(event.scope, event.owner) >= limits.maxTopics) {
        return { ok: false, message: `拒绝撤销：主题文件数量已达上限 ${limits.maxTopics}。` };
      }
    }

    const prevDisk = existed ? host.read(topicFile) : '';
    let diskMutated = false;
    try {
      if (shouldRemove) {
        if (existed) {
          host.remove(topicFile);
          diskMutated = true;
        } else {
          // 撤销已经成功了：文件被人先删掉也照样发一条（重取一次是幂等的）。
          host.markLanded();
        }
        host.deleteDoc({ scope: event.scope, owner: event.owner, path: topicFile });
      } else {
        host.write(topicFile, event.before);
        diskMutated = true;
        host.upsertDoc({ scope: event.scope, owner: event.owner, path: topicFile, text: event.before });
      }
      host.recordUndo(event, actor);
    } catch (error) {
      if (diskMutated) rollbackDisk(topicFile, existed, prevDisk);
      rollbackDocMirror(host, event, topicFile, existed, prevDisk);
      throw error;
    }
    host.syncTopicIndex(event.scope, event.owner);
    return { ok: true, message: `已撤销变更 #${eventId}` };
  }

  const file = host.fileFor(event);
  const existed = fs.existsSync(file);
  if (event.before.length > 0 && !existed) return { ok: false, message: '目标文件不存在' };

  const beforeBody = stripTopicsSection(event.before);
  const used = host.bodyLength(beforeBody);
  const limit = limits[event.scope];
  if (used > limit) {
    return { ok: false, message: `拒绝撤销：旧内容超过上限（${used}/${limit} 字符）。` };
  }

  const prevDisk = existed ? host.read(file) : '';
  const currentTopics = extractTopicsFromText(prevDisk);
  const nextText = currentTopics
    ? (beforeBody ? `${beforeBody}\n\n${currentTopics}` : currentTopics)
    : beforeBody;
  try {
    host.write(file, nextText);
    host.upsertDoc({ scope: event.scope, owner: event.owner, path: file, text: nextText });
    host.recordUndo(event, actor);
  } catch (error) {
    rollbackDisk(file, existed, prevDisk);
    rollbackDocMirror(host, event, file, existed, prevDisk);
    throw error;
  }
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
  const recent = host.events(event.scope, event.owner, UNDO_LEDGER_SCAN);
  const ledger =
    host.eventsSince && recent.length >= UNDO_LEDGER_SCAN && recent[recent.length - 1]!.id > event.id
      ? host.eventsSince(event.scope, event.owner, event.id)
      : recent;
  const refusal = undoRefusal(event, ledger);
  if (refusal) return { message: refusal };
  const stale = staleUndoRefusal(event, host.read(host.fileFor(event)), ledger);
  if (stale) return { message: stale };
  return { event };
}

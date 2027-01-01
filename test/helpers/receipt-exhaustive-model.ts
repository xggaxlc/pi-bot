/**
 * Shared model and invariants for receipt outbox exhaustive tests.
 *
 * Extracted verbatim from `test/receipt-state-exhaustive.test.ts` so the 204,204-sequence
 * prefix exhaustive can run in parallel root-prefix slice files across processes while
 * sharing the exact same model, 13 invariants, savepoint rollback and absorbing check.
 */
import assert from 'node:assert/strict';
import { after } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const { createEmptyLedger } = await import('./workitems-ledger.js');
const { createReceiptOutbox } = await import('../../src/runtime/delivery/receipt-outbox.js');
const {
  RECEIPT_LATE_LANDING_WATCH_MS,
  clearReceiptWithdrawn,
  enqueueReceipt,
  getReceipt,
  markReceiptWithdrawn,
  receiptRequestHistory,
  setLegacyCopies,
} = await import('../../src/runtime/delivery/receipt-outbox-store.js');
type ReceiptRecord = import('../../src/runtime/delivery/confirm.js').ReceiptRecord;
const { RECEIPT_GIVE_UP_MS } = await import('../../src/runtime/delivery/sweep.js');
const { reportBatchRequestId, reportRequestId } = await import(
  '../../src/runtime/work-ids.js'
);
type ReceiptOutbox = import('../../src/runtime/delivery/receipt-outbox.js').ReceiptOutbox;
type ReceiptOutboxRow = import('../../src/runtime/delivery/receipt-outbox-store.js').ReceiptOutboxRow;

export { getReceipt };

export const T0 = 1_700_000_000_000;
/** 世界注入的旧副本 id 前缀（升级前 `receipt-copy:` 那批）。 */
export const LEGACY_COPY_PREFIX = 'receipt-copy:';

/** 当前正在跑的那条序列（断言失败时直接打出来：穷举器的报错必须能定位到最小反例）。 */
let currentSequence: readonly Action[] = [];
const seqLabel = () => (currentSequence.length === 0 ? '（起点）' : currentSequence.join(' → '));

interface SimHarness {
  /** 底座（内存 Map）：`requestId → 提交记录`。 */
  submissions: Map<string, ReceiptRecord & { submissionId: number }>;
  /** 最近一次进转录的 requestId（不变量 2：至多 1 条）。 */
  entries: string[];
  /** 写过的「没能送到」note（不变量 5：至多 1 条，且只在收窗时写）。 */
  notes: string[];
  nextSubId: number;
  now: number;
  recovering: boolean;
  /** 来源会话没了（`resolveTarget` 返回 `undefined` → `target_missing`，当场收口且**不开**观察窗口）。 */
  targetMissing: boolean;
  /** 上一次 sweep 之后又落了地：巡检还没机会治它，属于合法窗口（不变量 6 的边界）。 */
  landingSinceSweep: boolean;
  /** entry 是否在观察窗口关闭（`exhausted` 且 `next_check_at === null`）之前就已经落地（#518-4）。 */
  landedBeforeWindowClosed: boolean;
  /** 世界注入的旧副本 id（`legacy_copies_json` + 底座里那条排队项）；`null` = 还没有。 */
  migrated: boolean;
  legacyCopyId: string | null;
  /** 底座撤回端口这次是否抛错（#518-3：撤不掉就必须留着 ID 下次启动重试）。 */
  withdrawFails: boolean;
  /** 用户 Stop 真打死的那一条提交（不变量 12 的判据：`{ requestId, attemptSeq }`）。 */
  stopAborted: { readonly requestId: string; readonly attemptSeq: number } | null;
  /**
   * 世界侧「这次 Stop 已经落好意图、`abort()` 还没落地」，值 = 落意图那一刻的 `attempt_seq`。
   *
   * `abortWithQueueRecovery` 只在 `live.running` 时才会调 `abort()`，而那正是它写撤回意图的前提，所以
   * 「意图已落库、abort 还没发生」是一个真实存在的世界状态；中止与否由**世界**决定，不由账本上那一列还在不在
   * 决定——把两者的先后交给枚举，才能覆盖「意图被并发巡检擦掉之后 abort 才来」的 #518-1 现场。
   * 记 `attempt_seq` 是为了自限：账本推进过 attempt 之后，这条在途的 Stop 就再也配不上当前那一条提交了。
   */
  stopPendingAt: number | null;
}

export interface Ctx {
  readonly receiptId: string;
  readonly memberIds: readonly string[];
  readonly sim: SimHarness;
  readonly outbox: ReceiptOutbox;
  prevAttemptSeq: number;
}

/** 整份穷举共用一条内存库：每条序列只重置数据，不重建表（否则 13 万条序列光是建库就够慢）。 */
export const db = new DatabaseSync(':memory:');
createEmptyLedger(db, T0);

after(() => {
  db.close();
});

function resetReceiptRows(memberIds: readonly string[], receiptId: string, isBatch: boolean): void {
  db.exec('DELETE FROM receipts; DELETE FROM receipt_work_items; DELETE FROM work_items;');
  for (let i = 0; i < memberIds.length; i += 1) {
    const id = memberIds[i]!;
    db.prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id, status,
         title, spec, progress, result, error, created_at, updated_at, completed_at, meta
       ) VALUES (?, 'assignment', 'owner-1', 'worker-1', 'dm-1', 'completed', 't', '', '', 'ok', '', ?, ?, ?, '{}')`,
    ).run(id, T0 + i, T0 + i, T0 + i);
  }
  enqueueReceipt(db, {
    id: receiptId,
    kind: isBatch ? 'batch' : 'assignment',
    conversationId: 'dm-1',
    workIds: memberIds,
    createdAt: T0,
    now: T0,
  });
}

/** 一条干净的回执 + 一套真 Outbox（判定 / 巡检 / 对账 / 回滚全走生产实现，只有底座的其它端口是内存假货）。 */
export function setup(isBatch: boolean): Ctx {
  const memberIds = isBatch ? ['b1', 'b2'] : ['s1'];
  const receiptId = isBatch ? reportBatchRequestId('dm-1', T0) : reportRequestId(memberIds[0]!);
  resetReceiptRows(memberIds, receiptId, isBatch);

  const sim: SimHarness = {
    submissions: new Map(),
    entries: [],
    notes: [],
    nextSubId: 1,
    now: T0,
    recovering: false,
    targetMissing: false,
    landingSinceSweep: false,
    landedBeforeWindowClosed: false,
    migrated: false,
    legacyCopyId: null,
    withdrawFails: false,
    stopAborted: null,
    stopPendingAt: null,
  };

  const outbox = createReceiptOutbox({
    db,
    now: () => sim.now,
    isConversationRecovering: () => sim.recovering,
    resolveTarget: () => (sim.targetMissing ? undefined : { conversationId: 'dm-1' }),
    readRecord: async (_cid, reqId) => sim.submissions.get(reqId),
    submit: async (_target, reqId) => {
      // D42 幂等底座：已知 requestId 绝不覆写、原样返回第一次提交的记录。
      const existing = sim.submissions.get(reqId);
      if (existing) return { submissionId: existing.submissionId, record: existing };
      const created: ReceiptRecord & { submissionId: number } = {
        type: 'input',
        status: 'queued',
        submissionId: sim.nextSubId++,
      };
      sim.submissions.set(reqId, created);
      return { submissionId: created.submissionId, record: created };
    },
    // 启动对账的撤回端口（#512-2 / #518-3）：真把那条排队项打成 `unanswered`；`withdrawFails` 时抛错。
    withdrawSubmission: (_cid, submissionId) => {
      if (sim.withdrawFails) throw new Error('simulated abortSubmission failure');
      for (const [id, record] of sim.submissions) {
        if (record.submissionId === submissionId && record.status === 'queued') {
          sim.submissions.set(id, { type: 'input', status: 'unanswered', submissionId });
          return;
        }
      }
    },
    // 底座里的「没能送到」是 `submit({ requestId: report-exhausted:<id> })`：同一个 requestId 只会落一条 entry，
    // 所以模型也按 requestId 去重（否则「收窗 → 对账重新点亮窗口 → 再收窗」会被数成两条 note）。
    writeExhaustedNote: (row) => {
      const noteId = `report-exhausted:${row.id}`;
      if (!sim.notes.includes(noteId)) sim.notes.push(noteId);
    },
  });

  return { receiptId, memberIds, sim, outbox, prevAttemptSeq: 0 };
}

/**
 * 前缀树 / 状态图共用的一步回滚：`SAVEPOINT` 还原 SQLite 里的行，这里还原内存侧（底座 Map、entry、note、时钟…）。
 *
 * 前缀树里父子序列共用同一份状态，每条序列只多跑**一个**动作而不是从零重放——否则 13 万条长度 1–4 的序列
 * 要跑 52 万步，光 `db.prepare` 就够把门禁拖慢一分钟。
 */
export function cloneSim(sim: SimHarness): SimHarness {
  return {
    submissions: new Map(sim.submissions),
    entries: [...sim.entries],
    notes: [...sim.notes],
    nextSubId: sim.nextSubId,
    now: sim.now,
    recovering: sim.recovering,
    targetMissing: sim.targetMissing,
    landingSinceSweep: sim.landingSinceSweep,
    landedBeforeWindowClosed: sim.landedBeforeWindowClosed,
    migrated: sim.migrated,
    legacyCopyId: sim.legacyCopyId,
    withdrawFails: sim.withdrawFails,
    stopAborted: sim.stopAborted === null ? null : { ...sim.stopAborted },
    stopPendingAt: sim.stopPendingAt,
  };
}

export function restoreSim(sim: SimHarness, snapshot: SimHarness): void {
  sim.submissions = snapshot.submissions;
  sim.entries = snapshot.entries;
  sim.notes = snapshot.notes;
  sim.nextSubId = snapshot.nextSubId;
  sim.now = snapshot.now;
  sim.migrated = snapshot.migrated;
  sim.recovering = snapshot.recovering;
  sim.targetMissing = snapshot.targetMissing;
  sim.landingSinceSweep = snapshot.landingSinceSweep;
  sim.landedBeforeWindowClosed = snapshot.landedBeforeWindowClosed;
  sim.legacyCopyId = snapshot.legacyCopyId;
  sim.withdrawFails = snapshot.withdrawFails;
  sim.stopAborted = snapshot.stopAborted;
  sim.stopPendingAt = snapshot.stopPendingAt;
}

function memberStamps(memberIds: readonly string[]): Array<number | null> {
  return memberIds.map((id) => {
    const row = db.prepare('SELECT delivered_at FROM work_items WHERE id = ?').get(id) as { delivered_at: unknown };
    return row.delivered_at == null ? null : Number(row.delivered_at);
  });
}

/** 账本自己造的提交 id（`id` / `:re` / `:a<k>`）：世界注入的旧 `receipt-copy:` 不算。 */
function isLedgerRequestId(id: string): boolean {
  return !id.startsWith(LEGACY_COPY_PREFIX);
}

/** 每条动作之后都查一遍：1 单活提交 / 2 至多一次送达 / 3 attempt 单调 / 4 批原子性 / 5 note / 6 迟到落地自愈 / 7 窗口有界 / 11–13。 */
export function checkInvariants(
  ctx: Ctx,
  /** 这次动作之前的现场：用来判「这一拍是不是刚写了 note / 刚落了 entry」（note 的时机是结构性要求，不能只看终态）。 */
  before?: { readonly notesBefore: number; readonly entriesBefore: number },
): ReceiptOutboxRow {
  const row = getReceipt(db, ctx.receiptId)!;
  const { sim, receiptId, memberIds } = ctx;

  // Inv 3：attempt_seq 单调不减
  assert.ok(
    row.attemptSeq >= ctx.prevAttemptSeq,
    `attemptSeq 倒退: ${row.attemptSeq} < ${ctx.prevAttemptSeq}（序列 ${seqLabel()}）`,
  );
  ctx.prevAttemptSeq = row.attemptSeq;

  // Inv 1：底座里由账本自己造的提交至多 1 条仍在排队，且必须是当前 active。
  // 旧 `receipt-copy:` 是升级前世界遗留在队列里的提交（不是账本这一拍投的），归 inv 13 管。
  const queued = [...sim.submissions.entries()].filter(([, rec]) => rec.status === 'queued');
  const queuedLedger = queued.filter(([id]) => isLedgerRequestId(id));
  assert.ok(
    queuedLedger.length <= 1,
    `存在多条同时排队的账本提交: ${queuedLedger.map(([k]) => k).join(', ')}（序列 ${seqLabel()}）`,
  );
  if (queuedLedger.length === 1 && row.status === 'pending') {
    assert.equal(queuedLedger[0]![0], row.activeRequestId, 'queued 项必须等于唯一 activeRequestId');
  }

  // Inv 2：转录里至多 1 条 entry
  assert.ok(sim.entries.length <= 1, `出现重复送达 entry: ${sim.entries.join(', ')}`);

  // Inv 4：批与成员 delivered_at 原子一致
  const stamps = memberStamps(memberIds);
  if (row.status === 'delivered') {
    assert.notEqual(row.deliveredAt, null, 'delivered 必须有 delivered_at');
    for (const stamp of stamps) {
      assert.equal(stamp, row.deliveredAt, '所有成员必须同时带有同一 delivered_at');
    }
  } else {
    for (const stamp of stamps) {
      assert.equal(stamp, null, `状态=${row.status} 时不应有任何成员提前盖章`);
    }
  }

  // Inv 5：至多一条 note；写 note 的那一拍必须是**彻底收口**（`exhausted` 且窗口已关），而且写 note 的瞬间
  // 底座里不能已经有真实回执（#499：两者同时在时间线里就是不可纠正的假失败）。收口之后的行必须写过唯一一条。
  assert.ok(sim.notes.length <= 1, `写了多条「没能送到」: ${sim.notes.join(' / ')}`);
  if (before !== undefined && sim.notes.length > before.notesBefore) {
    assert.equal(
      row.status,
      'exhausted',
      `只有判死收口才写「没能送到」，这一拍写完状态是 ${row.status}（序列 ${seqLabel()}）`,
    );
    assert.equal(
      row.nextCheckAt,
      null,
      `观察窗口还开着就写了「没能送到」——之后那条记录真落地就再也纠正不了（序列 ${seqLabel()}）`,
    );
    // `targetMissing` 的豁免理由见文件头：目标会话都没了，那条 entry 对谁都不可读，写「没能送到：来源会话已不在」
    // 才是唯一正确的提示，和 #499 的「提示与可读的回执同时在时间线里」不是一回事。
    if (!sim.targetMissing) {
      assert.equal(
        sim.entries.length,
        0,
        `底座里已经有真实回执（${sim.entries[0] ?? ''}）却写成「没能送到」（#499，序列 ${seqLabel()}）`,
      );
    }
  }
  if (sim.notes.length) {
    assert.ok(row.status === 'exhausted' && row.nextCheckAt === null, `closed receipt resurrected after failure note: ${seqLabel()}`);
  }
  if (!sim.migrated && row.status === 'exhausted' && row.nextCheckAt === null) {
    assert.equal(sim.notes.length, 1, `收口后必须写过唯一一条 note（receipt=${receiptId}）`);
  }

  // Inv 6：迟到落地自愈 —— entry 已经进了转录、之后又扫过一拍，就不许停在 `exhausted`（#499）。
  // 「还没说过放弃」是前提：一旦 note 已经写下（等于对外宣告失败），之后在迁移窗口里被复查治愈成 `delivered`
  // 会和已公布的失败矛盾，由上面的收窗不变量禁止。
  // `targetMissing` 的豁免理由见文件头（没有任何底座可读，账本无路可走）。
  const windowClosed = row.status === 'exhausted' && row.nextCheckAt === null;
  if (
    sim.entries.length > 0 &&
    !sim.landingSinceSweep &&
    !sim.targetMissing &&
    sim.notes.length === 0 &&
    (!windowClosed || sim.landedBeforeWindowClosed)
  ) {
    assert.equal(
      row.status,
      'delivered',
      `entry 已在转录里（${sim.entries[0]}），账本却停在 ${row.status}（序列 ${seqLabel()}）`,
    );
  }

  // Inv 7：窗口有界 —— 只有 pending / 窗口内的 exhausted 才带 next_check_at
  if (row.status === 'delivered' || row.status === 'waived') {
    assert.equal(row.nextCheckAt, null, `${row.status} 行不许留 next_check_at`);
  }

  // Inv 11（#518-1）：撤回意图只表达「账本欠一次 stop_recovery」——它不许把行带进终态，也不许被退避推走。
  if (row.withdrawnAt !== null) {
    assert.equal(row.status, 'pending', `撤回意图只许挂在 pending 行上（实际 ${row.status}，序列 ${seqLabel()}）`);
    assert.equal(
      row.nextCheckAt,
      null,
      `带撤回意图的行不许有 next_check_at（实际 ${String(row.nextCheckAt)}，序列 ${seqLabel()}）`,
    );
  }

  // Inv 12（#508-1 / #518-1）：Stop 真把那条排队提交打死了，账本既没推进 attempt、active 还指着它，就不许判死。
  // （active 换成别的提交 / attempt 前进之后，新的那一次提交死于非命是可以正常判死的。）
  // `targetMissing` 的豁免理由见文件头（没有目标会话就没有重投的可能，判死是 #519-1 要求的唯一终局）。
  if (sim.stopAborted !== null && !sim.targetMissing) {
    const aborted = sim.stopAborted;
    assert.ok(
      !(row.status === 'exhausted' && row.attemptSeq === aborted.attemptSeq && row.activeRequestId === aborted.requestId),
      `Stop 撤回的那条提交（${aborted.requestId}）被打死后账本直接判死、一次都没重投（序列 ${seqLabel()}）`,
    );
  }

  // Inv 13（#519-3）：底座里还在排队的旧副本，必须仍被账本记着（或在收编后成为唯一 active）。
  // `targetMissing` 的豁免理由见文件头。
  if (!sim.targetMissing) {
    for (const [id, record] of sim.submissions) {
      if (record.status !== 'queued' || isLedgerRequestId(id) || row.activeRequestId === id) continue;
      assert.ok(
        row.legacyCopies?.copies.includes(id) === true,
        `底座里还排队的旧副本 ${id} 不在 legacy_copies_json 里（实际 ${JSON.stringify(row.legacyCopies)}，序列 ${seqLabel()}）`,
      );
    }
  }

  return row;
}

export type Action =
  | 'initial'
  | 'sweep'
  | 'flush'
  | 'stop_withdraw_active'
  | 'stop_mark_withdrawn'
  | 'stop_abort'
  | 'stop_abort_survives'
  | 'die_active'
  | 'land_active'
  | 'land_stale_attempt'
  | 'land_after_exhaust'
  | 'legacy_copy_observing'
  | 'advance_25h'
  | 'advance_5m'
  | 'advance_16m'
  | 'advance_20m'
  | 'toggle_recovering'
  | 'lose_target'
  | 'legacy_copy'
  | 'reconcile_legacy'
  | 'toggle_withdraw_failure';

/**
 * 21 个世界事件（不是账本的判定），语义见下面 {@link ACTION_DOC}。
 *
 * `land_after_exhaust` 与 `land_stale_attempt` 是 #511 重构时**被删掉**的那条覆盖：旧字母表里 `land_active` 只在
 * `queued` 时生效，而 `exhausted` 的前提正是「那条记录已经不是 `queued`」，所以新字母表**根本构造不出**
 * 「判死之后才落地」——#499 的核心场景从穷举器里整个消失了。这两个动作把它加回来：前者落在当前 attempt，
 * 后者落在更早的 attempt（#499 现场落地的就是 `:re`，而账本早已换成 `:a2`；也可能是升级遗留的 `receipt-copy:`）。
 *
 * Stop 被拆成四个动作而不是一个（#519-2 的补盲）：生产里它是「落撤回意图 → `abort()` → 恢复」三步，中间任何一步
 * 之后进程都可能退出，而巡检也可能**在意图已落库、abort 还没发生**的那一拍读到 `queued`。原来那个复合动作
 * 一次跑完三步，`withdrawn_at` 这个维度在模型里根本不存在，所以把 #518-1 回退掉穷举器照样全绿。
 */
export const ACTIONS: readonly Action[] = [
  'initial',
  'sweep',
  'flush',
  'stop_withdraw_active',
  'stop_mark_withdrawn',
  'stop_abort',
  'stop_abort_survives',
  'die_active',
  'land_active',
  'land_stale_attempt',
  'land_after_exhaust',
  'legacy_copy_observing',
  'advance_25h',
  'advance_5m',
  'advance_16m',
  'advance_20m',
  'toggle_recovering',
  'lose_target',
  'legacy_copy',
  'reconcile_legacy',
  'toggle_withdraw_failure',
];

export const ACTION_DOC: Record<Action, string> = {
  initial: '终态首交（底座忙 → queued）',
  sweep: '巡检一拍（pending 扫描 + 迟到落地观察窗口两臂）',
  flush: '强制清仓所有 pending',
  stop_withdraw_active: '用户点停止的完整链：真走 markReceiptWithdrawn → abort → recoverWithdrawn',
  stop_mark_withdrawn: 'Stop 只落了撤回意图（还没 abort，进程可能就此退出）',
  stop_abort: 'abort 真的把那条排队项打死了（意图还挂着 / 恢复还没跑）',
  stop_abort_survives: 'abort 没打死它（排队项活下来了）→ 生产据此清掉没成真的撤回意图',
  die_active: '当前提交死掉（终态且没有 entry）',
  land_active: '当前提交进转录（queued → done + entry）',
  land_stale_attempt: '更早一次 attempt / 升级遗留副本的 id 进转录（entry 挂在旧 id 上，active 已不在排队）',
  land_after_exhaust: '判死后才落地，包括已经收窗',
  advance_25h: '跨过 24h 迁移期限',
  legacy_copy_observing: '从升级前的 exhausted 行导入迁移观察及唯一排队旧副本',
  advance_5m: '时钟 +5 分钟',
  advance_16m: '时钟跨过 15 分钟放弃时刻',
  advance_20m: '时钟跨过迟到落地观察窗口',
  toggle_recovering: '父会话进入 / 退出恢复保护窗口',
  lose_target: '来源会话没了（resolveTarget → undefined）',
  legacy_copy: '世界注入升级遗留：旧 `receipt-copy:` 还排在底座里，账本记着它的 ID',
  reconcile_legacy: '启动一次性对账（完整历史 + 只留一条在途 + 重试撤回）',
  toggle_withdraw_failure: '底座撤回端口这次抛错（#518-3）',
};

export function landEntry(ctx: Ctx, requestId: string, submissionId: number): void {
  const current = getReceipt(db, ctx.receiptId);
  if (!current || current.status !== 'exhausted' || current.nextCheckAt !== null) {
    ctx.sim.landedBeforeWindowClosed = true;
  }
  ctx.sim.entries.push(requestId);
  ctx.sim.landingSinceSweep = true;
  ctx.sim.submissions.set(requestId, {
    type: 'input',
    status: 'done',
    entry: { id: ctx.sim.entries.length },
    submissionId,
  });
}

export function dieSubmission(ctx: Ctx, requestId: string, record: ReceiptRecord & { submissionId: number }): void {
  ctx.sim.submissions.set(requestId, {
    type: 'input',
    status: 'unanswered',
    submissionId: record.submissionId,
  });
}

/** 完整历史里除当前 active 之外那些「可能已经落地」的 id（`:re` / `:a<k>` / 升级遗留 `receipt-copy:`）。 */
function staleAttemptIds(ctx: Ctx, row: ReceiptOutboxRow): readonly string[] {
  return receiptRequestHistory(row).filter((id) => id !== row.activeRequestId);
}

/**
 * 把 `pending` 行的下一次巡检时刻拨到「已到点」。
 *
 * 生产里巡检 60 秒一拍、退避档（60s/120s/240s…封顶 15 分钟）迟早会到点，穷举器只关心**到点那一拍**。这是本穷举器
 * 唯一的时钟适配层：只改 `pending` 行的值，`exhausted` 行的 `next_check_at` 是迟到落地观察窗口的截止时刻，不许动。
 */
function makePendingDue(): void {
  db.prepare("UPDATE receipts SET next_check_at = ? WHERE status = 'pending' AND next_check_at IS NOT NULL").run(T0 - 1);
}

/** 落地类动作的共同前提：会话还在，且这条回执的 entry 还没有过（一条回执只能进转录一次）。 */
function canLand(ctx: Ctx): boolean {
  return !ctx.sim.targetMissing && ctx.sim.entries.length === 0;
}

export async function runAction(ctx: Ctx, action: Action): Promise<void> {
  // 序列标签由这里维护：断言失败时打出来的就是最小反例（穷举器的报错必须能直接抄进 issue）。
  currentSequence = [...currentSequence, action];
  const row = getReceipt(db, ctx.receiptId)!;
  const active = ctx.sim.submissions.get(row.activeRequestId);
  const before = { notesBefore: ctx.sim.notes.length, entriesBefore: ctx.sim.entries.length };

  switch (action) {
    case 'initial':
      await ctx.outbox.reconcile(ctx.receiptId, 'initial');
      break;
    case 'sweep':
      makePendingDue();
      await ctx.outbox.sweepDueOnce();
      if (!ctx.sim.recovering) ctx.sim.landingSinceSweep = false;
      break;
    case 'flush':
      await ctx.outbox.flushPendingOnce();
      break;
    case 'stop_withdraw_active':
      // 生产 `ConversationQueue.abortWithQueueRecovery` 的完整一条链：意图先落库（#512-1）→ abort → 恢复。
      // 只对 `pending` 行成立：撤回意图那一条 `UPDATE`（以及后面的 stop_recovery）都只认 pending 行，
      // 已经落终态的回执身上没有「排队提交被撤掉」这回事。
      if (row.status === 'pending' && active && active.status === 'queued') {
        assert.equal(
          markReceiptWithdrawn(db, row.activeRequestId, ctx.sim.now),
          true,
          `撤回意图必须真的写进账本（真走 markReceiptWithdrawn；status=${row.status} active=${row.activeRequestId} seq=${seqLabel()}）`,
        );
        dieSubmission(ctx, row.activeRequestId, active);
        ctx.sim.stopAborted = { requestId: row.activeRequestId, attemptSeq: row.attemptSeq };
        await ctx.outbox.recoverWithdrawn(row.activeRequestId);
      }
      break;
    case 'stop_mark_withdrawn':
      // 只落意图：Stop 已经快照到这条排队项、abort 还没发生（此后进程随时可能退出）。
      if (row.status === 'pending' && active && active.status === 'queued') {
        assert.equal(
          markReceiptWithdrawn(db, row.activeRequestId, ctx.sim.now),
          true,
          `撤回意图必须真的写进账本（status=${row.status} active=${row.activeRequestId} seq=${seqLabel()}）`,
        );
        ctx.sim.stopPendingAt = row.attemptSeq;
      }
      break;
    case 'stop_abort':
      // abort 真把它打死了，但恢复（`recoverWithdrawn`）还没跑。
      // 前提是世界侧已经走到了 abort 这一步（`stopPendingAt` 对得上当前 attempt：`live.running` 才 abort，
      // 而那也是写意图的前提）；账本上那一列此刻还在不在**不管**——#518-1 正是「意图被并发巡检擦掉之后 abort 才来」。
      if (ctx.sim.stopPendingAt === row.attemptSeq && active && active.status === 'queued') {
        dieSubmission(ctx, row.activeRequestId, active);
        ctx.sim.stopAborted = { requestId: row.activeRequestId, attemptSeq: row.attemptSeq };
        ctx.sim.stopPendingAt = null;
      }
      break;
    case 'stop_abort_survives':
      // abort 之后那条排队项活下来了 → 生产按「撤回没成真」清掉意图，一切照常等。
      if (ctx.sim.stopPendingAt === row.attemptSeq && active && active.status === 'queued') {
        // 意图可能已经被清掉了（例如 #518-1 那个窗口），能清就清，然后 abort 这一步就此作废。
        clearReceiptWithdrawn(db, row.activeRequestId, ctx.sim.now);
        ctx.sim.stopPendingAt = null;
      }
      break;
    case 'die_active':
      if (active && active.status === 'queued') dieSubmission(ctx, row.activeRequestId, active);
      break;
    case 'land_active':
      if (canLand(ctx) && active && active.status === 'queued') {
        landEntry(ctx, row.activeRequestId, active.submissionId);
      }
      break;
    case 'land_stale_attempt': {
      if (!canLand(ctx)) break;
      // 只在 active **不在排队**时构造旧 id 落地：排队的那条自己迟早会落地，「旧 id 与排队项同时落地」属于 D258
      // 之后「运行期没有撤掉排队副本的动作」的那个已知洞（见文件头）。
      if (active?.status === 'queued') break;
      const staleId = staleAttemptIds(ctx, row).find((id) => ctx.sim.submissions.get(id)?.status !== 'queued');
      if (staleId === undefined) break;
      const record = ctx.sim.submissions.get(staleId);
      landEntry(ctx, staleId, record?.submissionId ?? ctx.sim.nextSubId++);
      break;
    }
    case 'land_after_exhaust': {
      if (!canLand(ctx)) break;
      // 底座落地不受账本窗口控制，包括已经写了失败提示之后。
      if (row.status !== 'exhausted') break;
      if (active?.status === 'queued') break;
      landEntry(ctx, row.activeRequestId, active?.submissionId ?? ctx.sim.nextSubId++);
      break;
    }
    case 'advance_5m':
      ctx.sim.now += 5 * 60_000;
      break;
    case 'advance_16m':
      ctx.sim.now += RECEIPT_GIVE_UP_MS + 60_000;
      break;
    case 'advance_20m':
      ctx.sim.now += 20 * 60_000;
      break;
    case 'toggle_recovering':
      ctx.sim.recovering = !ctx.sim.recovering;
      break;
    case 'lose_target':
      ctx.sim.targetMissing = true;
      break;
    case 'advance_25h':
      ctx.sim.now += 25 * 3600_000;
      break;
    case 'legacy_copy_observing':
    case 'legacy_copy': {
      // 升级遗留：底座队列里还有一条旧 `receipt-copy:`（会话必须还在，见文件头模型边界 3），账本记着它的 ID。
      if (ctx.sim.targetMissing || ctx.sim.legacyCopyId !== null || row.status === 'waived') break;
      const observing = action === 'legacy_copy_observing';
      if (observing) {
        if (row.status !== 'pending' || ctx.sim.submissions.size || row.withdrawnAt !== null) break;
        db.prepare("UPDATE receipts SET status = 'exhausted', next_check_at = NULL WHERE id = ?").run(row.id);
        ctx.sim.migrated = true;
      }
      const copyId = `${LEGACY_COPY_PREFIX}${ctx.receiptId}:1`;
      ctx.sim.legacyCopyId = copyId;
      ctx.sim.submissions.set(copyId, { type: 'input', status: 'queued', submissionId: ctx.sim.nextSubId++ });
      setLegacyCopies(db, ctx.receiptId, { checkLateLanding: observing, copies: [copyId] }, ctx.sim.now);
      break;
    }
    case 'reconcile_legacy':
      // 启动对账是启动那一刻的一次性动作：它绝不会插进某次 Stop 的「意图已落库、abort 还没跑」窗口里
      // （那一刻队列是为空的，没有在途 Stop）。把这条世界事实也交给枚举会让 `adoptLegacyActiveAttempt` 清掉
      // 意图之后 abort 才落地，构造出生产里不存在的中断顺序（见文件头模型边界 4）。
      if (ctx.sim.stopPendingAt !== null) break;
      await ctx.outbox.reconcileLegacyReceipts();
      break;
    case 'toggle_withdraw_failure':
      ctx.sim.withdrawFails = !ctx.sim.withdrawFails;
      break;
  }
  checkInvariants(ctx, before);
}

/** 状态规范形式（BFS 去重用）：只留会影响下一步判定的自由度。 */
export function stateKey(ctx: Ctx, row: ReceiptOutboxRow): string {
  const { sim } = ctx;
  // 首交身份固定；其余按世界产生提交的先后编号，不按字符串格式排序。
  const ids = new Map<string, number>([[ctx.receiptId, 0]]);
  const identity = (id: string) => {
    if (!ids.has(id)) ids.set(id, ids.size);
    return ids.get(id)!;
  };
  for (const id of sim.submissions.keys()) identity(id);
  const window = row.nextCheckAt === null ? 'none' : sim.now >= row.nextCheckAt ? 'past' : 'open';
  return JSON.stringify({
    status: row.status,
    migrated: sim.migrated,
    migrationWatch: row.legacyCopies?.checkLateLanding === true,
    over24h: sim.now - row.createdAt > 24 * 3600_000,
    active: identity(row.activeRequestId),
    attempt: row.attemptSeq,
    retries: row.failureRetries,
    window,
    withdrawn: row.withdrawnAt !== null,
    copies: row.legacyCopies?.copies.map(identity) ?? null,
    entries: sim.entries.map(identity),
    notes: sim.notes.length,
    recovering: sim.recovering,
    targetMissing: sim.targetMissing,
    landingSinceSweep: sim.landingSinceSweep,
    landedBeforeWindowClosed: sim.landedBeforeWindowClosed,
    legacyCopyId: sim.legacyCopyId === null ? null : identity(sim.legacyCopyId),
    withdrawFails: sim.withdrawFails,
    stopAborted: sim.stopAborted && [sim.stopAborted.attemptSeq, identity(sim.stopAborted.requestId)],
    stopPendingAt: sim.stopPendingAt,
    records: [...sim.submissions.entries()]
      .map(([id, rec]) => [identity(id), rec.status, rec.entry !== undefined]),
  });
}

/** 等量替换也要报出两侧的语义状态；限制示例数而不是截断总数。 */
export function assertStateSet(expected: Set<string>, actual: Set<string>): void {
  const diff = (a: Set<string>, b: Set<string>) => [...a].filter(k => !b.has(k)).sort();
  const added = diff(actual, expected);
  const removed = diff(expected, actual);
  if (added.length || removed.length) assert.fail([
    `可达状态集合变化：+${added.length} -${removed.length}`,
    ...added.slice(0, 20).map(s => '+ ' + s),
    ...removed.slice(0, 20).map(s => '- ' + s),
  ].join('\n'));
}

/** Inv 8：终态吸收 —— `delivered` 之后灌任何动作都不改终态、不新增提交 / entry / note。 */
export async function checkAbsorbing(ctx: Ctx): Promise<void> {
  const snap = getReceipt(db, ctx.receiptId)!;
  if (snap.status !== 'delivered') return;
  const submissionsBefore = ctx.sim.submissions.size;
  const entriesBefore = ctx.sim.entries.join(',');
  const notesBefore = ctx.sim.notes.length;

  await ctx.outbox.reconcile(ctx.receiptId, 'initial');
  await ctx.outbox.flushPendingOnce();
  await ctx.outbox.sweepDueOnce();
  await ctx.outbox.recoverWithdrawn(snap.activeRequestId);
  ctx.sim.now += RECEIPT_GIVE_UP_MS + RECEIPT_LATE_LANDING_WATCH_MS + 60_000;
  await ctx.outbox.sweepDueOnce();

  const after = checkInvariants(ctx);
  assert.equal(after.status, 'delivered', '终态吸收：delivered 不许被翻回去');
  assert.equal(after.deliveredAt, snap.deliveredAt, '终态吸收：delivered_at 不许变');
  assert.equal(ctx.sim.submissions.size, submissionsBefore, '终态吸收：不许再提交');
  assert.equal(ctx.sim.entries.join(','), entriesBefore, '终态吸收：不许再写 entry');
  assert.equal(ctx.sim.notes.length, notesBefore, '终态吸收：不许再写 note');
}

/** 首动作（root）数；每个首动作对应 1 + 21 + 441 + 9261 = 9724 条序列（自身 + 长度 2/3/4 分支）。 */
export const ROOT_COUNT = ACTIONS.length;
export const SEQUENCES_PER_ROOT = 1 + ACTIONS.length + ACTIONS.length ** 2 + ACTIONS.length ** 3;
/** 21 个事件、长度 1–4 的全序条数（钉住规模，防止悄悄缩水）。 */
export const SEQUENCE_COUNT = ACTIONS.length + ACTIONS.length ** 2 + ACTIONS.length ** 3 + ACTIONS.length ** 4;

export function setCurrentSequence(next: readonly Action[]): void {
  currentSequence = next;
}

/**
 * 原 `1. 序列穷举` 的前缀树腿，按首动作区间 [rootStart, rootEndExclusive) 拆成并行分片。
 * 遍历与断言逻辑与原实现逐行一致，7 个分片（每片 3 个首动作）的并集恰好等于完整 204204 条。
 */
export async function runSequenceSlice(
  rootStart: number,
  rootEndExclusive: number,
  diagnostic?: (message: string) => void,
): Promise<void> {
  let sequences = 0;
  const path: Action[] = [];

  /**
   * 前缀树遍历：走一条「世界事件」的长前缀，边上的每一个节点本身也是一条序列（长度 1–4 的全体）。
   *
   * 父子序列共享同一份状态（`SAVEPOINT` + {@link cloneSim} 回滚），每个前缀只执行一次。
   * 回执形状（单条 / 批）由**首动作**决定（单条 / 批交替），这样每棵子树内部形状一致、前缀才能共享。
   */
  async function branch(ctx: Ctx): Promise<void> {
    const depth = path.length;
    for (const action of ACTIONS) {
      const tag = `seq_${depth}`;
      db.exec(`SAVEPOINT ${tag}`);
      const simSnap = cloneSim(ctx.sim);
      const prevSeq = ctx.prevAttemptSeq;
      path.push(action);
      currentSequence = path.slice(0, -1);
      await runAction(ctx, action);
      sequences += 1;
      await checkAbsorbing(ctx);
      if (path.length < 4) await branch(ctx);
      path.pop();
      db.exec(`ROLLBACK TO ${tag}`);
      db.exec(`RELEASE ${tag}`);
      restoreSim(ctx.sim, simSnap);
      ctx.prevAttemptSeq = prevSeq;
    }
  }

  const seqStartedAt = Date.now();
  for (let rootIndex = rootStart; rootIndex < rootEndExclusive; rootIndex += 1) {
    const first = ACTIONS[rootIndex]!;
    const ctx = setup(rootIndex % 2 === 1);
    path.push(first);
    currentSequence = [];
    await runAction(ctx, first);
    sequences += 1;
    await checkAbsorbing(ctx);
    await branch(ctx);
    path.pop();
  }
  const expectedSliceCount = (rootEndExclusive - rootStart) * SEQUENCES_PER_ROOT;
  assert.equal(SEQUENCE_COUNT, 204_204, '字母表规模变了就同步改这条常量与文件头');
  assert.equal(sequences, expectedSliceCount, '本片序列规模不许悄悄缩水');
  diagnostic?.(`序列穷举分片 ${rootStart}..${rootEndExclusive - 1} 共 ${sequences} 条：${Date.now() - seqStartedAt}ms`);
}

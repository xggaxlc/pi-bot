/**
 * Outbox 回执状态机穷举验证（13 条不变量，D258 + #499 判死后迟到落地 + #518 / #519 撤回意图与遗留副本）。
 *
 * 两腿一起跑：
 * 1. **序列穷举**：21 个世界事件、长度 1–4 的全序（21 + 441 + 9261 + 194481 = 204204 条）。单条与双条批交替，
 *    每条序列一个干净的回执。
 * 2. **状态图 BFS**：同一个状态只展开一次（`MAX_DEPTH` 深），把「走 4 步到不了」的形态补上——期望那条路
 *    （判死 → 短观察窗口 → 记录才落地 → 回滚 `delivered`）本身就要 6 步，4 步的枚举只到得了「刚判死」；
 *    #518-1 的最小反例（落意图 → 巡检读到 queued → abort → 过 15 分钟 → 巡检）同样要 6 步。
 *
 * 十三条不变量（每条都在每个状态上断言，见 `checkInvariants`）：
 *
 * | # | 不变量 |
 * |---|---|
 * | 1 | **单活提交**：账本自己造的提交（`id` / `:re` / `:a<k>`）里至多 1 条仍 `queued`，且它是该回执的 `active_request_id` |
 * | 2 | **至多一次送达**：转录里至多 1 条 entry |
 * | 3 | **attempt 单调**：`attempt_seq` 只增不减 |
 * | 4 | **批原子性**：`delivered` 时全部成员同一 `delivered_at`；非 `delivered` 时一个成员都不许提前盖章 |
 * | 5 | **note 只在彻底收口时写、且幂等**：至多 1 条「没能送到」；写它的那一拍必须已是 `exhausted` 且窗口已关、且底座里没有真实回执（#499）；收口后的行必须写过唯一一条 |
 * | 6 | **迟到落地自愈**：entry 已经进了转录、之后又扫过一拍、且还没对外说过「没能送到」⇒ 终态必须是 `delivered`（#499） |
 * | 7 | **窗口有界**：收窗（`next_check_at IS NULL`）之后不再复查；非 `pending` / 非 `exhausted` 的行不留 `next_check_at` |
 * | 8 | **终态吸收**：`delivered` 之后灌任何动作都不改 `delivered_at`、不新增提交 / entry / note |
 * | 9 | **`stop_recovery` 无限次且不耗配额**：连 12 次 Stop 都是 `attempt_seq + 1`、`failure_retries` 恒 0 |
 * | 10 | **并发互斥**：`initial` / `sweep` / `flush` / `stop_recovery` 正面交错也只有一次提交 |
 * | 11 | **撤回意图不落终态、也不占退避**：`withdrawn_at` 非空时行必然是 `pending` 且 `next_check_at IS NULL`（#518-1） |
 * | 12 | **判死不许越过撤回意图**：Stop 真把那条排队提交打死了、账本又没推进过 attempt，就不许判死它（#508-1 / #518-1） |
 * | 13 | **没撤回成功的旧副本 ID 不许丢**：底座里还在排队的 `receipt-copy:` 必须留在 `legacy_copies_json` 里，或被收编成唯一 active（#519-3） |
 *
 * 模型边界（都是「本 PR 不改」的已知洞，写在这里免得下一个人以为覆盖到了）：
 * 1. **窗口之外**才落地的那条路账本不会再看第二眼——那是有界扫描的取舍（要么无穷期复查所有 `exhausted` 行，
 *    要么接受极小概率的残留假失败，这里选后者）。模型允许窗外落地，但禁止因它撤销已公布的失败。
 * 2. **旧 id 与排队项同时落地**：D258 之后运行期没有「撤掉排队副本」的动作（只有启动对账会撤），所以模型不在
 *    「active 还在排队」时构造旧 id 落地——那是重复回执的另一个洞（要运行期撤回端口才治得了），不在这批里。
 * 3. **世界注入的旧副本**（`legacy_copy`）只注入一条，且只在会话还在时注入：旧副本是升级前遗留在底座队列里的
 *    真实提交，会话都没了就自然没有底座队列可读，`resolveTarget` 也永远解析不出来——那种组合在模型里没有意义。
 * 4. **启动对账不插进 Stop 的在途窗口**（`reconcile_legacy` 在 `stopPendingAt !== null` 时不发生）：它是启动那
 *    一刻的一次性动作，那时的队列还没有任何在途 Stop；让它和「意图已落库、abort 还没跑」抢跑，构造出的是
 *    「对账帮着清掉意图、abort 才落地」这种生产里不存在的中断顺序。
 *
 * 为什么 `target_missing` 下豁免 inv5 的「不许与真实回执并存」/ inv6 / inv12 / inv13 不算稀释：`resolveTarget` 返回 `undefined` 意味着**没有任何底座
 * 可以读**（`readRecord` 在生产里按会话读，会话都没了就什么都读不到）。模型手里的那几条底座记录此时只剩
 * 「世界事件留下的壳子」，既不表示真在途，也不可能被账本复查到——断言它反而是在要求实现去读一张不存在的会话。
 * 豁免只针对这一种「账本根本无路可走」的世界状态，且被豁免的仍受 inv5 / inv7（必须收口成 `exhausted` + 唯一一条 note）约束。
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import test, { after } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const { createEmptyLedger } = await import('./helpers/workitems-ledger.js');
const { createReceiptOutbox } = await import('../src/runtime/receipt-outbox.js');
const {
  RECEIPT_LATE_LANDING_WATCH_MS,
  clearReceiptWithdrawn,
  enqueueReceipt,
  getReceipt,
  markReceiptWithdrawn,
  receiptRequestHistory,
  setLegacyCopies,
} = await import('../src/runtime/receipt-outbox-store.js');
type ReceiptRecord = import('../src/runtime/delivery-confirm.js').ReceiptRecord;
const { RECEIPT_GIVE_UP_MS } = await import('../src/runtime/delivery-sweep.js');
const { reportBatchRequestId, reportRequestId } = await import(
  '../src/runtime/work-ids.js'
);
type ReceiptOutbox = import('../src/runtime/receipt-outbox.js').ReceiptOutbox;
type ReceiptOutboxRow = import('../src/runtime/receipt-outbox-store.js').ReceiptOutboxRow;

const T0 = 1_700_000_000_000;
/** 世界注入的旧副本 id 前缀（升级前 `receipt-copy:` 那批）。 */
const LEGACY_COPY_PREFIX = 'receipt-copy:';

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

interface Ctx {
  readonly receiptId: string;
  readonly memberIds: readonly string[];
  readonly sim: SimHarness;
  readonly outbox: ReceiptOutbox;
  prevAttemptSeq: number;
}

/** 整份穷举共用一条内存库：每条序列只重置数据，不重建表（否则 13 万条序列光是建库就够慢）。 */
const db = new DatabaseSync(':memory:');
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
function setup(isBatch: boolean): Ctx {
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
function cloneSim(sim: SimHarness): SimHarness {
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

function restoreSim(sim: SimHarness, snapshot: SimHarness): void {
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
function checkInvariants(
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

type Action =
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
const ACTIONS: readonly Action[] = [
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

const ACTION_DOC: Record<Action, string> = {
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

function landEntry(ctx: Ctx, requestId: string, submissionId: number): void {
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

function dieSubmission(ctx: Ctx, requestId: string, record: ReceiptRecord & { submissionId: number }): void {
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

async function runAction(ctx: Ctx, action: Action): Promise<void> {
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
function stateKey(ctx: Ctx, row: ReceiptOutboxRow): string {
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
function assertStateSet(expected: Set<string>, actual: Set<string>): void {
  const diff = (a: Set<string>, b: Set<string>) => [...a].filter(k => !b.has(k)).sort();
  const added = diff(actual, expected);
  const removed = diff(expected, actual);
  if (added.length || removed.length) assert.fail([
    `可达状态集合变化：+${added.length} -${removed.length}`,
    ...added.slice(0, 20).map(s => '+ ' + s),
    ...removed.slice(0, 20).map(s => '- ' + s),
  ].join('\n'));
}

test('状态集合诊断展示等量替换的两侧', () => {
  assert.throws(() => assertStateSet(new Set(['closed']), new Set(['delivered'])), /\+ delivered\n- closed/);
});

test('状态键保留身份关系，不依赖请求 ID 格式', async () => {
  const ctx = setup(false);
  await runAction(ctx, 'initial');
  await runAction(ctx, 'stop_withdraw_active');
  await runAction(ctx, 'legacy_copy');
  const row = getReceipt(db, ctx.receiptId)!;
  const sim = ctx.sim;
  const key = stateKey(ctx, row);
  const rename = (id: string) => [...id].reverse().join('') + '@';
  const renamed = { ...ctx, receiptId: rename(ctx.receiptId), sim: {
    ...sim, submissions: new Map([...sim.submissions].map(([id, rec]) => [rename(id), rec])),
    entries: sim.entries.map(rename), legacyCopyId: rename(sim.legacyCopyId!),
    stopAborted: { ...sim.stopAborted!, requestId: rename(sim.stopAborted!.requestId) },
  } };
  assert.equal(stateKey(renamed, { ...row, activeRequestId: rename(row.activeRequestId),
    legacyCopies: { ...row.legacyCopies!, copies: row.legacyCopies!.copies.map(rename) },
  }), key);
  assert.notEqual(stateKey(ctx, { ...row, activeRequestId: ctx.receiptId }), key);
});

/** Inv 8：终态吸收 —— `delivered` 之后灌任何动作都不改终态、不新增提交 / entry / note。 */
async function checkAbsorbing(ctx: Ctx): Promise<void> {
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

/** 21 个事件、长度 1–4 的全序条数（钉住规模，防止悄悄缩水）。 */
const SEQUENCE_COUNT = ACTIONS.length + ACTIONS.length ** 2 + ACTIONS.length ** 3 + ACTIONS.length ** 4;

test('1. 序列穷举：21 个事件、长度 1–4 共 204204 条（前缀树，单条 / 双条批都跑到）+ 状态图去重穷举，13 条不变量全程成立', async (t) => {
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
  for (let rootIndex = 0; rootIndex < ACTIONS.length; rootIndex += 1) {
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
  assert.equal(SEQUENCE_COUNT, 204_204, '字母表规模变了就同步改这条常量与文件头');
  assert.equal(sequences, SEQUENCE_COUNT, '序列规模不许悄悄缩水（19 + 361 + 6859 + 130321）');
  t.diagnostic(`序列穷举 ${sequences} 条：${Date.now() - seqStartedAt}ms`);

  // 第二条腿：状态图穷举。同一个状态只展开一次，深度不受组合数约束——「扫到落地 → 判死 → 窗口 → 落地 →
  // 回滚」这条期望路径本身要 6 步，#518-1 的最小反例也是 6 步，4 步的序列枚举只到得了「刚判死」。
  // 同样用 `SAVEPOINT` 在状态之间跳。
  const MAX_DEPTH = 10;
  const bfsStartedAt = Date.now();
  const root = setup(false);
  const seen = new Set<string>([stateKey(root, checkInvariants(root))]);
  let states = 1;
  const statePath: Action[] = [];

  async function expand(ctx: Ctx, depth: number): Promise<void> {
    if (depth >= MAX_DEPTH) return;
    for (const action of ACTIONS) {
      const tag = `bfs_${depth}`;
      db.exec(`SAVEPOINT ${tag}`);
      const simSnap = cloneSim(ctx.sim);
      const prevSeq = ctx.prevAttemptSeq;
      statePath.push(action);
      currentSequence = statePath.slice(0, -1);
      await runAction(ctx, action);
      const key = stateKey(ctx, checkInvariants(ctx));
      if (!seen.has(key)) {
        seen.add(key);
        states += 1;
        await expand(ctx, depth + 1);
      }
      statePath.pop();
      db.exec(`ROLLBACK TO ${tag}`);
      db.exec(`RELEASE ${tag}`);
      restoreSim(ctx.sim, simSnap);
      ctx.prevAttemptSeq = prevSeq;
    }
  }

  await expand(root, 0);
  // 有意改变模型时先查看默认报错中的增删项，确认后用 UPDATE_RECEIPT_STATES=1 更新夹具。
  const fixture = new URL('./fixtures/receipt-states.jsonl.gz', import.meta.url);
  const sorted = [...seen].sort();
  if (process.env.UPDATE_RECEIPT_STATES === '1') {
    writeFileSync(fixture, gzipSync(sorted.join('\n') + '\n'));
  }
  assertStateSet(new Set(gunzipSync(readFileSync(fixture)).toString().trimEnd().split('\n')), seen);
  t.diagnostic(`状态图去重穷举：${states} 个可达状态，${Date.now() - bfsStartedAt}ms`);
});

test('2. 定点路径（#499 现场）：判死 → 窗口内 entry 落地 → 下一拍回滚 delivered、不写 note；窗口过期则收窗写 note 并退出扫描', async () => {
  currentSequence = [];
  // 2a 窗口内落地 → 回滚
  const heal = setup(false);
  await runAction(heal, 'initial');
  await runAction(heal, 'die_active');
  await runAction(heal, 'advance_16m');
  await runAction(heal, 'sweep');
  let row = checkInvariants(heal);
  assert.equal(row.status, 'exhausted', '15 分钟 + 死记录 → 判死');
  assert.ok((row.nextCheckAt ?? 0) > heal.sim.now, '判死即进观察窗口');
  assert.deepEqual(heal.sim.notes, [], '判死那一拍不写 note');

  await runAction(heal, 'land_after_exhaust');
  row = checkInvariants(heal);
  assert.equal(row.status, 'exhausted', '落地之后、巡检之前还允许停在 exhausted（合法窗口）');
  await runAction(heal, 'sweep');
  row = checkInvariants(heal);
  assert.equal(row.status, 'delivered', '窗口内落地 → 回滚成 delivered');
  assert.equal(row.nextCheckAt, null, '回滚后不再留在扫描里');
  assert.deepEqual(heal.sim.notes, [], '回滚后一个字都不许写「没能送到」');

  // 2b 窗口过期 → 收窗写 note，之后彻底退出扫描（有界）
  currentSequence = [];
  const expire = setup(false);
  await runAction(expire, 'initial');
  await runAction(expire, 'die_active');
  await runAction(expire, 'advance_16m');
  await runAction(expire, 'sweep');
  assert.equal(expire.sim.notes.length, 0);
  await runAction(expire, 'advance_20m');
  await runAction(expire, 'sweep');
  row = checkInvariants(expire);
  assert.equal(row.status, 'exhausted');
  assert.equal(row.nextCheckAt, null, '收窗后 next_check_at 必须清掉');
  assert.equal(expire.sim.notes.length, 1, '收窗时才写唯一一条「没能送到」');

  // 窗口之外才落地：账本不再看第二眼（有界扫描的取舍），状态与 note 都不动
  const expiredRow = checkInvariants(expire);
  landEntry(expire, expiredRow.activeRequestId, expire.sim.nextSubId++);
  await runAction(expire, 'sweep');
  assert.equal(checkInvariants(expire).status, 'exhausted', '窗口外不再复查（扫描有界）');
  assert.equal(expire.sim.notes.length, 1);
});

test('3. 连续 12 次 Stop 撤回恢复 + 超过 15 分钟后的 Stop 恢复（不耗故障配额，全员原子落地）', async () => {
  currentSequence = [];
  const ctx = setup(true);
  await runAction(ctx, 'initial');

  for (let round = 1; round <= 12; round += 1) {
    if (round === 10) ctx.sim.now = T0 + RECEIPT_GIVE_UP_MS + 120_000;
    await runAction(ctx, 'stop_withdraw_active');
    const row = checkInvariants(ctx);
    assert.equal(row.attemptSeq, round);
    assert.equal(row.failureRetries, 0, 'Stop 撤回恢复绝不消耗 failure_retries');
    assert.equal(row.status, 'pending');
    assert.equal(row.withdrawnAt, null, '恢复跑完就该清掉撤回意图');
  }

  await runAction(ctx, 'land_active');
  await runAction(ctx, 'sweep');
  const finalRow = checkInvariants(ctx);
  assert.equal(finalRow.status, 'delivered');
  assert.equal(finalRow.activeRequestId, `${ctx.receiptId}:a12`);
});

test('4. 并发交错 initial + sweep + flush + stop_recovery 通过单写者互斥全序化', async () => {
  currentSequence = [];
  const ctx = setup(true);
  await Promise.all([
    ctx.outbox.reconcile(ctx.receiptId, 'initial'),
    ctx.outbox.sweepDueOnce(),
    ctx.outbox.flushPendingOnce(),
  ]);
  assert.equal(ctx.sim.submissions.size, 1, '并发三重调用只能产生 1 次提交');
  const firstId = getReceipt(db, ctx.receiptId)!.activeRequestId;

  // 把第一交置为被 Stop 撤回，同时触发 recoverWithdrawn 与 sweepDueOnce
  const first = ctx.sim.submissions.get(firstId)!;
  dieSubmission(ctx, firstId, first);
  await Promise.all([ctx.outbox.recoverWithdrawn(firstId), ctx.outbox.sweepDueOnce()]);

  assert.equal(ctx.sim.submissions.size, 2, '只应前进到唯一一次新提交 (:re)');
  checkInvariants(ctx);
});

test('5. 定点路径（#518-1 现场，6 步）：意图已落库、abort 还没跑到时巡检先读到 queued → 跨重启证据绝不许被擦掉', async () => {
  currentSequence = [];
  const ctx = setup(false);
  await runAction(ctx, 'initial');
  // Stop 落了意图，进程还没走到 abort；巡检这一拍读到 `queued`（#518-1 的窗口）。
  await runAction(ctx, 'stop_mark_withdrawn');
  let row = checkInvariants(ctx);
  assert.notEqual(row.withdrawnAt, null, '前提：意图已落库');
  await runAction(ctx, 'sweep');
  row = checkInvariants(ctx);
  assert.notEqual(row.withdrawnAt, null, '巡检读到 queued 绝不许清掉跨重启撤回证据');
  assert.equal(row.nextCheckAt, null, '带意图等待时不许被退避推走（否则重启后的巡检还要多等一拍）');

  // 随后 abort 真的打死了那条提交，且进程在恢复之前退出；过 15 分钟之后重启巡检必须按 stop_recovery 补齐。
  await runAction(ctx, 'stop_abort');
  await runAction(ctx, 'advance_16m');
  await runAction(ctx, 'sweep');
  row = checkInvariants(ctx);
  assert.equal(row.status, 'pending', '撤回不是故障：绝不许超时判死');
  assert.equal(row.attemptSeq, 1, '无损推进到 :re');
  assert.equal(row.failureRetries, 0, '不消耗故障配额');
  assert.equal(row.withdrawnAt, null, '推进后才清意图');
  assert.deepEqual(ctx.sim.notes, [], '一个字都不许写「没能送到」');
  assert.equal(ctx.sim.submissions.get(`${ctx.receiptId}:re`)?.status, 'queued');
});

test('6. 定点路径（#518-2 / #518-3）：升级遗留副本 —— 已落地就撤掉多余在途、撤回失败就留着 ID 下次启动重试', async () => {
  currentSequence = [];
  // 6a) 原件已进转录 + 旧副本还在排队 → 启动对账盖章送达，并把那条副本撤掉。
  const landed = setup(false);
  await runAction(landed, 'initial');
  await runAction(landed, 'land_active');
  await runAction(landed, 'legacy_copy');
  await runAction(landed, 'reconcile_legacy');
  let row = checkInvariants(landed);
  assert.equal(row.status, 'delivered', '原件已进转录 → 盖章送达');
  assert.equal(row.legacyCopies, null, '副本撤掉之后不许再留标记');
  const copyId = `${LEGACY_COPY_PREFIX}${landed.receiptId}:1`;
  assert.notEqual(landed.sim.submissions.get(copyId)?.status, 'queued', '多余的在途副本必须被真撤回');

  // 6b) 撤回端口抛错 → 副本 ID 必须留着，下次启动再撤（#518-3）。
  const failing = setup(false);
  await runAction(failing, 'initial');
  await runAction(failing, 'land_active');
  await runAction(failing, 'legacy_copy');
  await runAction(failing, 'toggle_withdraw_failure');
  await runAction(failing, 'reconcile_legacy');
  row = checkInvariants(failing);
  const failingCopyId = `${LEGACY_COPY_PREFIX}${failing.receiptId}:1`;
  assert.equal(row.status, 'delivered');
  assert.deepEqual(row.legacyCopies?.copies, [failingCopyId], '撤回失败绝不许把待清理的副本 ID 丢掉');
  assert.equal(failing.sim.submissions.get(failingCopyId)?.status, 'queued');

  // 下一次启动重试成功 → 副本撤掉、标记清空。
  await runAction(failing, 'toggle_withdraw_failure');
  await runAction(failing, 'reconcile_legacy');
  row = checkInvariants(failing);
  assert.equal(row.legacyCopies, null, '重试成功后清标记');
  assert.notEqual(failing.sim.submissions.get(failingCopyId)?.status, 'queued');

  // 6c) pending + 双在途（原件与副本都还排队）→ 只留最早那条收编成唯一 active，另一条撤掉。
  const adopt = setup(false);
  await runAction(adopt, 'initial');
  await runAction(adopt, 'legacy_copy');
  await runAction(adopt, 'reconcile_legacy');
  row = checkInvariants(adopt);
  assert.equal(row.status, 'pending');
  assert.equal(row.activeRequestId, adopt.receiptId, '只留最早那条（首交）在途');
  assert.equal(row.legacyCopies, null, '副本撤掉之后清标记');
  assert.equal(
    [...adopt.sim.submissions.values()].filter((record) => record.status === 'queued').length,
    1,
    '账本只允许一条在途提交',
  );
});

test('7. 定点路径（#518-4 现场）：窗口内最后一次巡检之后、截止之前落地 → 收窗前锁内终检治愈，绝不写 note', async () => {
  currentSequence = [];
  const ctx = setup(false);
  await runAction(ctx, 'initial');
  await runAction(ctx, 'die_active');
  await runAction(ctx, 'advance_16m');
  await runAction(ctx, 'sweep'); // 判死 + 开观察窗口
  let row = checkInvariants(ctx);
  assert.equal(row.status, 'exhausted');
  assert.ok((row.nextCheckAt ?? 0) > ctx.sim.now, '判死即进观察窗口');

  // 窗口内落地，但后续没有任何一拍扫到它；下一拍到来时已经过了截止时刻（#518-4 的现场）。
  await runAction(ctx, 'land_after_exhaust');
  await runAction(ctx, 'advance_20m');
  await runAction(ctx, 'sweep');
  row = checkInvariants(ctx);
  assert.equal(row.status, 'delivered', '收窗写「没能送到」之前必须先在锁内复核底座');
  assert.equal(row.nextCheckAt, null);
  assert.deepEqual(ctx.sim.notes, [], '真实回执已进转录，一个字都不许写「没能送到」');
});

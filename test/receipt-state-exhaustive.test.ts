/**
 * Outbox 回执状态机穷举验证（10 条不变量，D258 + #499 判死后迟到落地）。
 *
 * 两腿一起跑：
 * 1. **序列穷举**：13 个世界事件、长度 1–4 的全序（13 + 169 + 2197 + 28561 = 30940 条，与 #511 重构前
 *    `30275af8` 的规模相同）。单条与双条批交替，每条序列一个干净的回执。
 * 2. **状态图 BFS**：同一个状态只展开一次（`MAX_DEPTH` 深），把「走 4 步到不了」的形态补上——期望那条路
 *    （判死 → 短观察窗口 → 记录才落地 → 回滚 `delivered`）本身就要 6 步，4 步的枚举只到得了「刚判死」。
 *
 * 十 条不变量（每条都在每个状态上断言，见 `checkInvariants` / 各 test 的收口块）：
 *
 * | # | 不变量 |
 * |---|---|
 * | 1 | **单活提交**：底座里至多 1 条仍 `queued` 的提交，且它是该回执的 `active_request_id` |
 * | 2 | **至多一次送达**：转录里至多 1 条 entry |
 * | 3 | **attempt 单调**：`attempt_seq` 只增不减 |
 * | 4 | **批原子性**：`delivered` 时全部成员同一 `delivered_at`；非 `delivered` 时一个成员都不许提前盖章 |
 * | 5 | **note 幂等且只在收窗时写**：至多 1 条「没能送到」；`exhausted` 且窗口还开着时 **0 条**，收窗后 **1 条** |
 * | 6 | **迟到落地自愈**：entry 已经进了转录、之后又扫过一拍 ⇒ 终态必须是 `delivered`，绝不许停在 `exhausted`（#499） |
 * | 7 | **窗口有界**：收窗（`next_check_at IS NULL`）之后不再复查；非 `pending` / 非 `exhausted` 的行不留 `next_check_at` |
 * | 8 | **终态吸收**：`delivered` 之后灌任何动作都不改 `delivered_at`、不新增提交 / entry / note |
 * | 9 | **`stop_recovery` 无限次且不耗配额**：连 12 次 Stop 都是 `attempt_seq + 1`、`failure_retries` 恒 0 |
 * | 10 | **并发互斥**：`initial` / `sweep` / `flush` / `stop_recovery` 正面交错也只有一次提交 |
 *
 * 模型边界（两条，都是「本 PR 不改」的已知洞，写在这里免得下一个人以为覆盖到了）：
 * 1. **窗口之外**才落地的那条路账本不会再看第二眼——那是有界扫描的取舍（要么无穷期复查所有 `exhausted` 行，
 *    要么接受极小概率的残留假失败，这里选后者）。把它塞进模型等于要求实现永不收窗。
 * 2. **旧 id 与排队项同时落地**：D258 之后没有「撤掉排队副本」的机制（旧 `supersedeQueuedReceiptCopies` 已被
 *    删除），所以本模型不构造「active 还在排队时旧 id 落地」——那是重复回执的另一个洞，不在这两条 P2 里。
 *
 * 不变量 6 的窗口边界说清楚：模型只构造**窗口内**的迟到落地（`landAfterExhaust` 在 `next_check_at` 已为 NULL 时
 * 不落地）。窗口之外还落地的那条路，账本不会再看第二眼——那是有界扫描的取舍（要么无穷期复查所有 `exhausted`
 * 行，要么接受极小概率的残留假失败，这里选后者），把它也塞进模型等于要求实现永不收窗。
 */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const { createEmptyLedger } = await import('./helpers/workitems-ledger.js');
const { createReceiptOutbox } = await import('../src/runtime/receipt-outbox.js');
const {
  RECEIPT_LATE_LANDING_WATCH_MS,
  enqueueReceipt,
  getReceipt,
} = await import('../src/runtime/receipt-outbox-store.js');
type ReceiptRecord = import('../src/runtime/delivery-confirm.js').ReceiptRecord;
const { RECEIPT_GIVE_UP_MS } = await import('../src/runtime/delivery-sweep.js');
const { receiptAttemptRequestId, reportBatchRequestId, reportRequestId } = await import(
  '../src/runtime/work-ids.js'
);
type ReceiptOutbox = import('../src/runtime/receipt-outbox.js').ReceiptOutbox;
type ReceiptOutboxRow = import('../src/runtime/receipt-outbox-store.js').ReceiptOutboxRow;

const T0 = 1_700_000_000_000;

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
}

interface Ctx {
  readonly receiptId: string;
  readonly memberIds: readonly string[];
  readonly sim: SimHarness;
  readonly outbox: ReceiptOutbox;
  prevAttemptSeq: number;
}

/** 整份穷举共用一条内存库：每条序列只重置数据，不重建表（否则 3 万条序列光是建库就够慢）。 */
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

/** 一条干净的回执 + 一套真 Outbox（判定 / 巡检 / 回滚全走生产实现，只有底座的其它端口是内存假货）。 */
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
    writeExhaustedNote: (row, reason) => {
      sim.notes.push(`${row.id}:${reason}`);
    },
  });

  return { receiptId, memberIds, sim, outbox, prevAttemptSeq: 0 };
}

/**
 * 前缀树 / 状态图共用的一步回滚：`SAVEPOINT` 还原 SQLite 里的行，这里还原内存侧（底座 Map、entry、note、时钟…）。
 *
 * 前缀树里父子序列共用同一份状态，每条序列只多跑**一个**动作而不是从零重放——否则 30940 条长度 1–4 的序列
 * 要跑 12 万步，光 `db.prepare` 就够把门禁拖慢一分钟。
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
  };
}

function restoreSim(sim: SimHarness, snapshot: SimHarness): void {
  sim.submissions = snapshot.submissions;
  sim.entries = snapshot.entries;
  sim.notes = snapshot.notes;
  sim.nextSubId = snapshot.nextSubId;
  sim.now = snapshot.now;
  sim.recovering = snapshot.recovering;
  sim.targetMissing = snapshot.targetMissing;
  sim.landingSinceSweep = snapshot.landingSinceSweep;
  sim.landedBeforeWindowClosed = snapshot.landedBeforeWindowClosed;
}

function memberStamps(memberIds: readonly string[]): Array<number | null> {
  return memberIds.map((id) => {
    const row = db.prepare('SELECT delivered_at FROM work_items WHERE id = ?').get(id) as { delivered_at: unknown };
    return row.delivered_at == null ? null : Number(row.delivered_at);
  });
}

/** 每条动作之后都查一遍：1 单活提交 / 2 至多一次送达 / 3 attempt 单调 / 4 批原子性 / 5 note / 6 迟到落地自愈 / 7 窗口有界。 */
function checkInvariants(ctx: Ctx): ReceiptOutboxRow {
  const row = getReceipt(db, ctx.receiptId)!;
  const { sim, receiptId, memberIds } = ctx;

  // Inv 3：attempt_seq 单调不减
  assert.ok(
    row.attemptSeq >= ctx.prevAttemptSeq,
    `attemptSeq 倒退: ${row.attemptSeq} < ${ctx.prevAttemptSeq}（序列 ${seqLabel()}）`,
  );
  ctx.prevAttemptSeq = row.attemptSeq;

  // Inv 1：底座里至多 1 条仍在排队的活跃提交，且必须是当前 active
  const queued = [...sim.submissions.entries()].filter(([, rec]) => rec.status === 'queued');
  assert.ok(queued.length <= 1, `存在多条同时排队的活跃提交: ${queued.map(([k]) => k).join(', ')}`);
  if (queued.length === 1 && row.status === 'pending') {
    assert.equal(queued[0]![0], row.activeRequestId, 'queued 项必须等于唯一 activeRequestId');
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

  // Inv 5：至多一条 note；窗口内 0 条，收窗后 1 条；关窗前已落地绝不许再写 note（#518-4）
  assert.ok(sim.notes.length <= 1, `写了多条「没能送到」: ${sim.notes.join(' / ')}`);
  if (sim.landedBeforeWindowClosed && !sim.targetMissing) {
    assert.equal(sim.notes.length, 0, `真实回执已在关窗前落地，绝不许写「没能送到」（序列 ${seqLabel()}）`);
  }
  if (row.status === 'exhausted') {
    if (row.nextCheckAt === null) {
      assert.equal(sim.notes.length, 1, `收窗后必须写过唯一一条 note（receipt=${receiptId}）`);
    } else {
      assert.equal(sim.notes.length, 0, '观察窗口还开着，绝不许提前写「没能送到」');
    }
  } else {
    assert.equal(sim.notes.length, 0, `只有 exhausted 收窗才写「没能送到」，当前状态=${row.status}`);
  }

  // Inv 6：迟到落地自愈 —— entry 已经进了转录且之后扫过一拍，就不许停在 exhausted（#499）。
  // 只有「关窗之后才落地」才豁免；关窗之前已落地的必须被收窗前的锁内终检治愈（#518-4）。
  const windowClosed = row.status === 'exhausted' && row.nextCheckAt === null;
  if (
    sim.entries.length > 0 &&
    !sim.landingSinceSweep &&
    !sim.targetMissing &&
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
  return row;
}

type Action =
  | 'initial'
  | 'sweep'
  | 'flush'
  | 'stop_withdraw_active'
  | 'die_active'
  | 'land_active'
  | 'land_stale_attempt'
  | 'land_after_exhaust'
  | 'advance_5m'
  | 'advance_16m'
  | 'advance_20m'
  | 'toggle_recovering'
  | 'lose_target';

/**
 * 13 个世界事件（不是账本的判定），语义见下面 {@link ACTION_DOC}。
 *
 * `land_after_exhaust` 与 `land_stale_attempt` 是 #511 重构时**被删掉**的那条覆盖：旧字母表里 `land_active` 只在
 * `queued` 时生效，而 `exhausted` 的前提正是「那条记录已经不是 `queued`」，所以新字母表**根本构造不出**
 * 「判死之后才落地」——#499 的核心场景从穷举器里整个消失了。这两个动作把它加回来：前者落在当前 attempt，
 * 后者落在更早的 attempt（#499 现场落地的就是 `:re`，而账本早已换成 `:a2`）。
 */
const ACTIONS: readonly Action[] = [
  'initial',
  'sweep',
  'flush',
  'stop_withdraw_active',
  'die_active',
  'land_active',
  'land_stale_attempt',
  'land_after_exhaust',
  'advance_5m',
  'advance_16m',
  'advance_20m',
  'toggle_recovering',
  'lose_target',
];

const ACTION_DOC: Record<Action, string> = {
  initial: '终态首交（底座忙 → queued）',
  sweep: '巡检一拍（pending 扫描 + 迟到落地观察窗口两臂）',
  flush: '强制清仓所有 pending',
  stop_withdraw_active: '用户点停止：queued → unanswered，再走 stop_recovery',
  die_active: '当前提交死掉（终态且没有 entry）',
  land_active: '当前提交进转录（queued → done + entry）',
  land_stale_attempt: '更早一次 attempt 的 id 进转录（entry 挂在旧 id 上，active 已不在排队）',
  land_after_exhaust: '已判死且窗口还开着时，entry 才落地（#499）',
  advance_5m: '时钟 +5 分钟',
  advance_16m: '时钟跨过 15 分钟放弃时刻',
  advance_20m: '时钟跨过迟到落地观察窗口',
  toggle_recovering: '父会话进入 / 退出恢复保护窗口',
  lose_target: '来源会话没了（resolveTarget → undefined）',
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

/** 更早的 attempt id（`attempt_seq - 1` … `0`）。 */
function staleAttemptIds(ctx: Ctx, row: ReceiptOutboxRow): readonly string[] {
  const ids: string[] = [];
  for (let seq = row.attemptSeq - 1; seq >= 0; seq -= 1) {
    const id = receiptAttemptRequestId(ctx.receiptId, seq);
    if (id !== row.activeRequestId) ids.push(id);
  }
  return ids;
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
      if (active && active.status === 'queued') {
        dieSubmission(ctx, row.activeRequestId, active);
        await ctx.outbox.recoverWithdrawn(row.activeRequestId);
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
      // 之后「没有撤掉排队副本」的那个已知洞（见文件头），不在本穷举器要证明的范围里。
      if (active?.status === 'queued') break;
      const staleId = staleAttemptIds(ctx, row).find((id) => ctx.sim.submissions.get(id)?.status !== 'queued');
      if (staleId === undefined) break;
      const record = ctx.sim.submissions.get(staleId);
      landEntry(ctx, staleId, record?.submissionId ?? ctx.sim.nextSubId++);
      break;
    }
    case 'land_after_exhaust': {
      if (!canLand(ctx)) break;
      // 只在观察窗口还开着时构造迟到落地（窗口外的落地属于有界扫描接受的残留，见文件头）。
      if (row.status !== 'exhausted' || row.nextCheckAt === null) break;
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
  }
  checkInvariants(ctx);
}

/** 状态规范形式（BFS 去重用）：只留会影响下一步判定的自由度。 */
function stateKey(ctx: Ctx, row: ReceiptOutboxRow): string {
  const { sim } = ctx;
  const window = row.nextCheckAt === null ? 'none' : sim.now >= row.nextCheckAt ? 'past' : 'open';
  return JSON.stringify({
    status: row.status,
    attempt: row.attemptSeq,
    retries: row.failureRetries,
    window,
    entries: sim.entries,
    notes: sim.notes.length,
    recovering: sim.recovering,
    targetMissing: sim.targetMissing,
    landingSinceSweep: sim.landingSinceSweep,
    landedBeforeWindowClosed: sim.landedBeforeWindowClosed,
    records: [...sim.submissions.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, rec]) => `${id}=${rec.status}${rec.entry === undefined ? '' : '+entry'}`),
  });
}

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

test('1. 序列穷举：13 个事件、长度 1–4 共 30940 条（前缀树，单条 / 双条批都跑到）+ 状态图去重穷举，10 条不变量全程成立', async (t) => {
  let sequences = 0;
  const path: Action[] = [];

  /**
   * 前缀树遍历：走一条「世界事件」的长前缀，边上的每一个节点本身也是一条序列（长度 1–4 的全体）。
   *
   * 父子序列共享同一份状态（`SAVEPOINT` + {@link cloneSim} 回滚），所以 30940 条序列只跑 30940 步而不是 12 万步。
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
  assert.equal(sequences, 30940, '序列规模不许悄悄缩水（13 + 169 + 2197 + 28561）');
  t.diagnostic(`序列穷举 30940 条：${Date.now() - seqStartedAt}ms`);

  // 第二条腿：状态图穷举。同一个状态只展开一次，深度不受组合数约束——「扫到落地 → 判死 → 窗口 → 落地 →
  // 回滚」这条期望路径本身要 6 步，4 步的序列枚举只到得了「刚判死」。同样用 `SAVEPOINT` 在状态之间跳。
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
  // 状态数只增不减是「探索确实展开了」的弱证据；真正的判据是每个状态上的 10 条不变量（`checkInvariants` 里断言）。
  assert.ok(states > 200, `状态图只探到 ${states} 个状态，探索明显没展开`);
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

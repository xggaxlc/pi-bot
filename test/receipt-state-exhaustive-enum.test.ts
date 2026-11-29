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
import {
  ACTIONS,
  SEQUENCE_COUNT,
  assertStateSet,
  bindCurrentSequence,
  checkAbsorbing,
  checkInvariants,
  cloneSim,
  db,
  getReceipt,
  restoreSim,
  runAction,
  setup,
  stateKey,
  type Action,
  type Ctx,
} from './helpers/receipt-state-exhaustive-harness.js';

let currentSequence: readonly Action[] = [];
bindCurrentSequence({ get: () => currentSequence, set: (s) => { currentSequence = s } });

after(() => {
  db.close();
});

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

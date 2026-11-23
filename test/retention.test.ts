import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// In-process server + throwaway data dir; no listener, no network (same harness as `topics.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-retention-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { botUploadsDir } = await import('../src/config.js');
const { listTrashedUploads, moveUploadsToTrash, uploadsTrashRoot } = await import(
  '../src/domain/uploads-trash.js'
);
const { listBotUploads, stagingDirOf } = await import('../src/media/uploads-gc.js');
const { writeGlobalSettings } = await import('../src/domain/settings.js');
const { MaintenanceService } = await import('../src/runtime/maintenance.js');

const CHUNKS_KEPT = 2000;
const AUDIT_KEPT = 2000;
const APPROVALS_KEPT = 500;

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** Chunks are the recall index, keyed by (conversation, entry). `ts` is the indexing time, never the entry time. */
const indexChunk = (conversationId: string, entryId: number, text: string) =>
  platform.memoryDb.indexChunk({
    conversationId,
    entryId: String(entryId),
    botId: 'bot-retention',
    kind: 'user',
    // Deliberately the *indexing* order, not the entry order: a reindex would stamp every old entry as new.
    ts: Date.now(),
    text,
  });

const chunkStats = (conversationId: string) =>
  platform.memoryDb.db
    .prepare('SELECT COUNT(*) AS n, MIN(CAST(entry_id AS INTEGER)) AS oldest, MAX(CAST(entry_id AS INTEGER)) AS newest FROM chunks WHERE conversation_id = ?')
    .get(conversationId) as { n: number; oldest: number | null; newest: number | null };

const auditCount = () =>
  (platform.db.db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n;

const approvalCounts = () => {
  const rows = platform.db.db.prepare('SELECT status, COUNT(*) AS n FROM approvals GROUP BY status').all() as {
    status: string;
    n: number;
  }[];
  return Object.fromEntries(rows.map((row) => [row.status, row.n])) as Record<string, number>;
};

test('chunks: one conversation keeps its newest 2000 entries by entry id, the 500 oldest go', () => {
  const conversationId = 'retention-single';
  for (let entryId = 1; entryId <= 2500; entryId += 1) indexChunk(conversationId, entryId, `chunk ${entryId}`);

  const pruned = platform.memoryDb.pruneChunks();
  assert.ok(pruned.removed >= 500, `pruned at least the overflow, got ${pruned.removed}`);

  const stats = chunkStats(conversationId);
  assert.equal(stats.n, CHUNKS_KEPT, 'keeps exactly the retention window');
  // The boundary is by entry id: 501..2500 survive, 1..500 are gone. `ts` is identical for every row here, so a
  // time-based prune would be arbitrary — this assertion is what pins the ordering to `entry_id`.
  assert.equal(stats.oldest, 501, 'the oldest surviving entry is #501');
  assert.equal(stats.newest, 2500, 'the newest entry is untouched');
});

test('chunks: retention is per conversation, never a global count', () => {
  const big = 'retention-a';
  const small = 'retention-b';
  for (let entryId = 1; entryId <= 2500; entryId += 1) indexChunk(big, entryId, `a chunk ${entryId}`);
  for (let entryId = 1; entryId <= 300; entryId += 1) indexChunk(small, entryId, `b chunk ${entryId}`);

  const pruned = platform.memoryDb.pruneChunks();
  assert.ok(pruned.conversations >= 1);

  const a = chunkStats(big);
  const b = chunkStats(small);
  assert.equal(a.n, CHUNKS_KEPT, 'the long conversation is trimmed to the window');
  assert.equal(a.oldest, 501);
  assert.equal(b.n, 300, 'the short conversation is left whole — retention is not a shared budget');
  assert.equal(b.oldest, 1);
});

test('chunks: the FTS index is pruned with the table (no phantom rows, integrity-check passes)', () => {
  const conversationId = 'retention-fts';
  // Markers are distinct and long enough for the trigram tokenizer.
  for (let entryId = 1; entryId <= 2500; entryId += 1) {
    indexChunk(conversationId, entryId, entryId <= 500 ? `OLDCHUNKMARKER ${entryId}` : `KEEPCHUNKMARKER ${entryId}`);
  }
  platform.memoryDb.pruneChunks();

  const match = (query: string): number =>
    (platform.memoryDb.db.prepare('SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH ?').get(query) as {
      n: number;
    }).n;

  assert.equal(match('OLDCHUNKMARKER'), 0, 'a deleted chunk leaves no rowid behind in the index');
  assert.ok(match('KEEPCHUNKMARKER') > 0, 'kept chunks are still searchable');

  // Kept as a smoke test only: `integrity-check` does NOT detect a rowid left behind in the index (measured — it
  // still reports ok against a dirty index). The `match()` assertions above are the real check.
  assert.doesNotThrow(() => platform.memoryDb.db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('integrity-check')"));
});

test('audit keeps 2000 and answered approvals keep 500, pending approvals are never touched', () => {
  for (let i = 0; i < 2500; i += 1) {
    platform.db.audit({ botId: 'bot-retention', tool: 'bash', capability: 'shell', decision: 'allowed', detail: `row ${i}` });
  }
  assert.equal(platform.db.pruneAudit(), 2500 - AUDIT_KEPT);
  assert.equal(auditCount(), AUDIT_KEPT, 'audit is capped');
  const oldest = platform.db.db.prepare('SELECT MIN(id) AS id FROM audit').get() as { id: number };
  assert.ok(oldest.id > 1, `the newest rows survive, the head is gone (min id ${oldest.id})`);

  // 600 answered + 3 pending: only the answered ones compete for the 500-row window.
  for (let i = 0; i < 600; i += 1) {
    platform.db.createApproval({
      id: `answered-${i}`,
      botId: 'bot-retention',
      conversationId: '1',
      taskId: null,
      tool: 'bash',
      capability: 'shell',
      args: {},
      reason: '',
      status: 'pending',
      createdAt: 1_000 + i,
    });
    platform.db.decideApproval(`answered-${i}`, 'allowed');
  }
  for (let i = 0; i < 3; i += 1) {
    platform.db.createApproval({
      id: `live-${i}`,
      botId: 'bot-retention',
      conversationId: '1',
      taskId: null,
      tool: 'bash',
      capability: 'shell',
      args: {},
      reason: '',
      status: 'pending',
      createdAt: 5_000 + i,
    });
  }

  assert.equal(platform.db.pruneTerminalApprovals(), 600 - APPROVALS_KEPT);
  const counts = approvalCounts();
  assert.equal(counts.allowed, APPROVALS_KEPT, 'answered approvals keep the newest 500');
  assert.equal(counts.pending, 3, 'a pending approval is live work, never pruned');
  // The survivors are the newest by created_at: the three pending rows are newer than all of them and stay.
  const kept = platform.db.db.prepare("SELECT MIN(created_at) AS oldest FROM approvals WHERE status = 'allowed'").get() as {
    oldest: number;
  };
  assert.equal(kept.oldest, 1_000 + 100, 'the oldest 100 answered approvals are the ones dropped');
});

test('a failing prune is swallowed: start() still resolves and the platform keeps working', async () => {
  const memoryDb = platform.memoryDb as unknown as { pruneChunks: () => unknown };
  const original = memoryDb.pruneChunks;
  memoryDb.pruneChunks = () => {
    throw new Error('boom: disk image is malformed');
  };
  try {
    // `start()` awaits exactly this method, so "does not reject" is the property that matters.
    const result = await platform.applyRetention();
    assert.equal(result.ok, false, 'a failed step is reported, not thrown');
    assert.match(result.failures.join('; '), /boom/);
  } finally {
    memoryDb.pruneChunks = original as typeof memoryDb.pruneChunks;
  }

  // The other steps still ran, and the platform is usable right after.
  assert.ok(platform.store.listBots().length >= 0);
  const healthy = await platform.applyRetention();
  assert.equal(healthy.ok, true, 'the next start prunes normally again');
});

/*
 * P-e 前半（D176）：终态工单 / 分身先进回收站、满 7 天再物理删（`docs/archive/refactor/10-spec-phase3.md` §4）。
 *
 * 这六条用例钉的是**「删了不该删的」那一半**，不是「能删」那一半：
 *
 * 1. 运行中 / 排队中 / 看板说终态但 harness 还在 `sleeping`·`waiting` / 90 天内刚终态 —— 零删除，
 *    并且**同一个探针**在同一次调用里对另一个 Bot 真的搬了 100 条（正控：上面的 0 不是「压根没跑」）。
 * 2. 89 天 vs 91 天：同一次调用，89 天的那个 Bot 一行不动，91 天的那个搬走溢出部分。
 * 3. 更老的超额终态是「进 trash」不是「消失」：原表没有、trash 有整行 JSON，超出的那 100 多条是最旧的。
 * 4. 满 7 天才物理删：刚搬的那一轮不删、第 6 天不删、第 8 天才删；没东西可删就不备份，删之前恰好备份一次。
 * 5. 两步互不牵连：备份失败 → 这一轮一条都不物理删（行还在 trash 里），但「搬进 trash」那一步照跑。
 * 6. harness 读不到 → 这一轮不搬：绝不把「读不到」折成「没有在跑」。
 *
 * 隔离：每个用例开头清一次回收站，`now` 全部显式传（不读真实时钟），`backup` 全部注入替身（不 spawn 子进程）。
 */

const P_DAY = 24 * 60 * 60 * 1000;
/** P-e 用例的固定时钟：2026-05-01。种子都在它之前，真实时钟（2026-11）不会插进来。 */
const P_NOW = Date.UTC(2026, 4, 1);
const P_OLD = P_NOW - 200 * P_DAY;

let pSeq = 0;
/** 直接铺一行 `work_items`：P-e 的谓词只读这几个列，走看板写入路径反而会被随后对账改写。 */
function insertWorkItem(input: {
  botId: string;
  status: string;
  completedAt: number | null;
  runtimeTaskId?: string | null;
  kind?: 'assignment' | 'subagent';
  title?: string;
}): string {
  pSeq += 1;
  const kind = input.kind ?? 'assignment';
  const id = `pe-${kind}-${pSeq}`;
  platform.db.db
    .prepare(
      `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, title, spec, status, runtime_task_id,
                               created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, 'spec', ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      kind,
      kind === 'subagent' ? input.botId : 'bot-owner',
      input.botId,
      input.title ?? `${id}-title`,
      input.status,
      input.runtimeTaskId ?? null,
      P_OLD,
      P_OLD,
      input.completedAt,
    );
  return id;
}

const workItemsOf = (botId: string): number =>
  Number(
    (platform.db.db.prepare('SELECT COUNT(*) AS n FROM work_items WHERE executor_bot_id = ?').get(botId) as {
      n: number;
    }).n,
  );

/**
 * 每个 P-e 用例从**空表**开始：回收站清空，本文件铺的 `work_items` 行（id 前缀 `pe-`）也删掉。
 * 只清 trash 不删原表会让上一个用例留下的 500 条终态行在下一个用例里重新超额（踩过：200 而不是 100）。
 */
const clearTrash = (): void => {
  platform.db.db.exec('DELETE FROM work_items_trash');
  platform.db.db.exec("DELETE FROM work_items WHERE id LIKE 'pe-%'");
};

const trashOf = (): string[] =>
  (platform.db.db.prepare('SELECT id FROM work_items_trash ORDER BY id').all() as { id: string }[]).map(
    (row) => row.id,
  );

const trashedAt = (id: string): number | undefined =>
  (platform.db.db.prepare('SELECT trashed_at FROM work_items_trash WHERE id = ?').get(id) as
    | { trashed_at: number }
    | undefined)?.trashed_at;

/** 把一批终态行铺进同一个 Bot：`completedAt` 相同，id 决定「谁是最旧的」。 */
function seedTerminal(botId: string, count: number, completedAt: number): string[] {
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    ids.push(insertWorkItem({ botId, status: 'completed', completedAt }));
  }
  return ids;
}

test('P-e 1: 运行中 / 排队中 / harness 仍在推进 / 90 天内刚终态 —— 零删除（同一探针对照组真的搬了）', async () => {
  clearTrash();
  const liveBot = 'bot-pe-live';
  // 600 行非终态：看板自己说还在跑。
  for (const status of ['running', 'queued']) {
    for (let index = 0; index < 300; index += 1) {
      insertWorkItem({ botId: liveBot, status, completedAt: null, runtimeTaskId: `pe-live-${status}-${index}` });
    }
  }
  // 600 行「看板说 completed、harness 还在 sleeping / waiting」：收尾写了一半的那个窗口。
  const harnessLive = new Set<string>();
  for (const state of ['sleeping', 'waiting']) {
    for (let index = 0; index < 300; index += 1) {
      const runtimeTaskId = `pe-${state}-${index}`;
      harnessLive.add(runtimeTaskId);
      insertWorkItem({ botId: liveBot, status: 'completed', completedAt: P_OLD, runtimeTaskId });
    }
  }
  // 200 行真终态，但只有 1 天：连 90 天的窗口都没到。
  seedTerminal(liveBot, 200, P_NOW - 1 * P_DAY);

  const liveBefore = workItemsOf(liveBot);
  assert.equal(liveBefore, 1400, '种子：1400 行都铺进去了');

  // 对照组：同一个方法、同一次调用里，一个真的可以动的 Bot 必须真的动。
  const controlBot = 'bot-pe-control';
  const controlIds = seedTerminal(controlBot, 600, P_OLD);

  const result = await platform.applyWorkItemRetention({
    now: P_NOW,
    liveHarnessTaskIds: harnessLive,
    backup: async () => {},
  });

  assert.equal(result.ok, true, `两步都跑成了：${result.failures.join('; ')}`);
  assert.equal(workItemsOf(liveBot), liveBefore, '运行中 / sleeping / 未终态 / 90 天内：一行都不许少');
  // 同一轮里对照组搬了 100 条，所以不能断言「trash 全空」——要断言的是**这个 Bot 的行一条都没进去**。
  assert.equal(
    Number(
      (
        platform.db.db
          .prepare("SELECT COUNT(*) AS n FROM work_items_trash WHERE json_extract(row_json, '$.executor_bot_id') = ?")
          .get(liveBot) as { n: number }
      ).n,
    ),
    0,
    '这些行一条都没进回收站',
  );

  // 正控：600 - 500 = 100 条溢出，全是最旧的那批。
  assert.equal(result.trashed, 100, '对照组：溢出部分真的搬走了（所以上面的 0 不是「压根没跑」）');
  assert.equal(workItemsOf(controlBot), 500, '对照组：只留 500 条');
  assert.deepEqual(trashOf().sort(), controlIds.slice(0, 100).sort(), '对照组：搬走的正是最旧的 100 条');
});

test('P-e 2: 89 天内零删除，91 天才进窗口（同一次调用，两个 Bot）', async () => {
  clearTrash();
  const recentBot = 'bot-pe-recent';
  const oldBot = 'bot-pe-old';
  seedTerminal(recentBot, 600, P_NOW - 89 * P_DAY);
  const oldIds = seedTerminal(oldBot, 600, P_NOW - 91 * P_DAY);

  const result = await platform.applyWorkItemRetention({
    now: P_NOW,
    liveHarnessTaskIds: new Set(),
    backup: async () => {},
  });

  assert.equal(result.ok, true, result.failures.join('; '));
  assert.equal(workItemsOf(recentBot), 600, '89 天：一行都不动（90 天是硬线）');
  assert.equal(result.trashed, 100, '91 天：只搬溢出部分');
  assert.equal(workItemsOf(oldBot), 500);
  assert.deepEqual(trashOf().sort(), oldIds.slice(0, 100).sort(), '搬走的是最旧的 100 条');
  // 留着的是最新的 500 条。
  const kept = new Set(
    (platform.db.db.prepare('SELECT id FROM work_items WHERE executor_bot_id = ?').all(oldBot) as { id: string }[]).map(
      (row) => row.id,
    ),
  );
  for (const id of oldIds.slice(0, 100)) assert.equal(kept.has(id), false, `${id} 不该还在原表`);
});

test('P-e 3: 更老的超额终态是「进 trash」不是「消失」：原表没有、trash 有整行 JSON', async () => {
  clearTrash();
  const bot = 'bot-pe-trash';
  const ids = seedTerminal(bot, 620, P_OLD);

  const result = await platform.applyWorkItemRetention({
    now: P_NOW,
    liveHarnessTaskIds: new Set(),
    backup: async () => {},
  });
  assert.equal(result.ok, true, result.failures.join('; '));
  assert.equal(result.trashed, 120, '620 - 500 = 120 条溢出');

  const moved = ids.slice(0, 120);
  const trash = trashOf();
  assert.equal(trash.length, 120, 'trash 表里正好 120 行');
  assert.deepEqual(trash.sort(), moved.slice().sort(), 'trash 里的 id 就是超出的那 120 条');
  for (const id of moved) {
    assert.equal(
      (platform.db.db.prepare('SELECT COUNT(*) AS n FROM work_items WHERE id = ?').get(id) as { n: number }).n,
      0,
      `${id} 原表里没有了`,
    );
    const row = platform.db.db
      .prepare(
        "SELECT json_extract(row_json, '$.title') AS title, json_extract(row_json, '$.status') AS status FROM work_items_trash WHERE id = ?",
      )
      .get(id) as { title: string; status: string } | undefined;
    assert.ok(row, `${id} 在 trash 里有行`);
    assert.equal(row.title, `${id}-title`, '整行 JSON：title 原样在');
    assert.equal(row.status, 'completed', '整行 JSON：status 原样在');
    assert.equal(trashedAt(id), P_NOW, 'trashed_at 是这一轮的时钟');
  }
  assert.equal(workItemsOf(bot), 500, '这个 Bot 正好回到 500 条');
});

test('P-e 4: 满 7 天才物理删（刚搬 / 第 6 天都不删，第 8 天才删，删前恰好备份一次）', async () => {
  clearTrash();
  const bot = 'bot-pe-purge';
  seedTerminal(bot, 600, P_OLD);
  const first = await platform.applyWorkItemRetention({
    now: P_NOW,
    liveHarnessTaskIds: new Set(),
    backup: async () => {},
  });
  assert.equal(first.trashed, 100, '先搬 100 条进去');
  assert.equal(trashOf().length, 100);

  let backups = 0;
  const backup = async () => {
    backups += 1;
  };
  // 同一轮：trashed_at = P_NOW，cutoff = P_NOW - 7 天，一条都不该删。
  const sameRound = await platform.applyWorkItemRetention({ now: P_NOW, liveHarnessTaskIds: new Set(), backup });
  assert.equal(sameRound.purged, 0, '刚搬进去的当轮不删');
  // 第 6 天：还差一天。
  const day6 = await platform.applyWorkItemRetention({
    now: P_NOW + 6 * P_DAY,
    liveHarnessTaskIds: new Set(),
    backup,
  });
  assert.equal(day6.purged, 0, '第 6 天不删');
  assert.equal(trashOf().length, 100, 'trash 里还在');
  assert.equal(backups, 0, '没东西要删就不备份（不白白写盘）');

  // 第 8 天：过线，先备份、再物理删。
  const day8 = await platform.applyWorkItemRetention({
    now: P_NOW + 8 * P_DAY,
    liveHarnessTaskIds: new Set(),
    backup,
  });
  assert.equal(day8.purged, 100, '第 8 天物理删掉 100 条');
  assert.equal(backups, 1, '删之前备份了恰好一次');
  assert.equal(trashOf().length, 0, 'trash 清空');
  assert.equal(workItemsOf(bot), 500, '原表一直是 500 条：物理删只动 trash');
});

test('P-e 5: 两步互不牵连 —— 备份失败就不物理删，但「搬进 trash」照跑', async () => {
  clearTrash();
  const bot = 'bot-pe-backup';
  // 先在 trash 里放一条已经过期的行：这一轮的物理删会盯上它。
  platform.db.db
    .prepare(
      "INSERT INTO work_items_trash (id, row_json, trashed_at) VALUES ('pe-expired-1', '{\"id\":\"pe-expired-1\"}', ?)",
    )
    .run(P_NOW - 30 * P_DAY);
  // 再铺一个该搬的 Bot（600 条 200 天前的终态）。
  seedTerminal(bot, 600, P_OLD);

  const result = await platform.applyWorkItemRetention({
    now: P_NOW,
    liveHarnessTaskIds: new Set(),
    backup: async () => {
      throw new Error('backup exploded');
    },
  });

  assert.equal(result.ok, false, '失败的那一步要报出来');
  assert.match(result.failures.join('; '), /backup exploded/);
  assert.equal(result.purged, 0, '备份失败 → 一条都不物理删');
  assert.equal(result.deferred, 1, '该删的那一条记成 deferred，下一轮再试');
  assert.equal(
    (
      platform.db.db.prepare("SELECT COUNT(*) AS n FROM work_items_trash WHERE id = 'pe-expired-1'").get() as {
        n: number;
      }
    ).n,
    1,
    '过期行还在 trash 里',
  );
  assert.equal(result.trashed, 100, '另一步没有被牵连：搬进 trash 照跑');
  assert.equal(workItemsOf(bot), 500);
});

test('P-e 6: harness 读不到 = 这一轮不搬（绝不把「读不到」折成「没有在跑」）', async () => {
  clearTrash();
  const bot = 'bot-pe-harness';
  seedTerminal(bot, 600, P_OLD);
  const harness = platform.harnessInstance as unknown as { inspect: (...args: unknown[]) => Promise<unknown> };
  const original = harness.inspect;
  harness.inspect = async () => {
    throw new Error('harness unavailable');
  };
  try {
    const result = await platform.applyWorkItemRetention({ now: P_NOW, backup: async () => {} });
    assert.equal(result.ok, false);
    assert.match(result.failures.join('; '), /harness unavailable/);
    assert.equal(result.trashed, 0, '读不到 harness 就一条都不搬');
    assert.equal(workItemsOf(bot), 600, '全部留在原表');
    assert.equal(trashOf().length, 0);
  } finally {
    harness.inspect = original as typeof harness.inspect;
  }
});

/*
 * P-e 后半（D180）：uploads 先移进回收站、满 7 天才物理删；把保留天数调小要先确认
 * （`docs/archive/refactor/10-spec-phase3.md` §4 表格最后一行 + 后面三段）。
 *
 * 四条用例钉的是同一件事的两头：
 *
 * 7. **先移后删**：过期的那个文件从 `uploads/` 消失的同时出现在 `trash/uploads/<日期>/<botId>/`，
 *    原路径不再存在；第 6 天还在回收站里，第 8 天才物理删。
 * 8. **调小要确认**：不带 `confirm=1` → 409 且正文带「将多移出几个文件」、设置没保存；带 `confirm=1` 才存；
 *    调大 / 调平不弹；自动扫永远不走这条路由（保留期就是 7 天时照样自己扫走，没有任何交互）。
 * 9. **设置页那行**：`GET /api/uploads/usage` 的 `trashFiles` 与回收站里的实际文件数一致（正控：不是 0 对 0）。
 * 10. **能列、能移回**：物理删之前从 `/api/trash/uploads` 能看到、能 `restore` 回 `uploads/`；备份失败的一轮
 *     一个都不物理删（`deferred`），文件还在回收站里。
 * 11. **每日那一轮的顺序**：uploads 保留排在备份之后——备份失败的那一轮走不到它（结构上就没有物理删），
 *     备份成功的那一轮它真的跑了（正控）。
 */

const U_DAY = 24 * 60 * 60 * 1000;
const U_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

/** `<32 hex>.png`：uploads 里的文件名就是这个形状。 */
const uploadName = (tag: string): string => `${tag.padEnd(32, '0')}.png`;

/** 在某个 Bot 的 uploads 里放一个文件，并把 mtime 往回拨（GC 的保留期判据只看 mtime）。 */
function plantUpload(botId: string, name: string, ageDays: number): string {
  const dir = botUploadsDir(botId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, U_PNG);
  const stamp = new Date(Date.now() - ageDays * U_DAY);
  fs.utimesSync(file, stamp, stamp);
  return file;
}

const trashedOfBot = (botId: string) => listTrashedUploads().filter((entry) => entry.botId === botId);

const putSettings = (values: Record<string, unknown>, query = '') =>
  app.request(`/api/settings${query}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ values }),
  });

test('P-e 7: uploads 先移进回收站（原路径不再存在），满 7 天才物理删', async () => {
  writeGlobalSettings({ 'uploads.retentionDays': 30, 'uploads.quotaMb': 2048 });
  const bot = platform.store.createBot({ name: 'P-e uploads' });
  const stale = plantUpload(bot.id, uploadName('pe-stale'), 40);
  const fresh = plantUpload(bot.id, uploadName('pe-fresh'), 1);

  const sweep = platform.runUploadsGcNow();
  assert.equal(sweep.ok, true, JSON.stringify(sweep));
  assert.ok(sweep.removed >= 1, `过期的那一个真的离开了 uploads/：${JSON.stringify(sweep)}`);
  assert.equal(fs.existsSync(stale), false, '原路径不再存在（先移后删，不是直接 unlink）');

  const trashed = trashedOfBot(bot.id);
  assert.equal(trashed.length, 1, '文件**先出现在回收站**');
  assert.equal(trashed[0]!.storedName, uploadName('pe-stale'));
  assert.equal(fs.existsSync(trashed[0]!.path), true, '回收站里真的有一份字节');
  assert.ok(trashed[0]!.path.startsWith(uploadsTrashRoot()), `回收站在 <data>/trash/uploads 下：${trashed[0]!.path}`);
  assert.equal(fs.existsSync(fresh), true, '没过期的不动');

  const now = Date.now();
  const day6 = await platform.applyUploadsRetention({ now: now + 6 * U_DAY });
  assert.equal(day6.purged, 0, '第 6 天不物理删');
  assert.equal(fs.existsSync(trashed[0]!.path), true, '回收站里还在');

  const day8 = await platform.applyUploadsRetention({ now: now + 8 * U_DAY });
  assert.equal(day8.purged, 1, '第 8 天物理删');
  assert.equal(fs.existsSync(trashed[0]!.path), false, '回收站里那份也没了');
  assert.equal(fs.existsSync(fresh), true, '没到期的照旧不动');
});

test('P-e 8: 调小附件保留天数不带 confirm 得到 409（带将多移出的文件数），confirm=1 才保存', async () => {
  writeGlobalSettings({ 'uploads.retentionDays': 30, 'uploads.quotaMb': 2048 });
  const bot = platform.store.createBot({ name: 'P-e confirm' });
  // 10 天前的：从 30 天调到 7 天会多移出它。5 天前的：不在差值里。
  plantUpload(bot.id, uploadName('pe-age10'), 10);
  plantUpload(bot.id, uploadName('pe-age5'), 5);

  const refused = await putSettings({ 'uploads.retentionDays': 7 });
  assert.equal(refused.status, 409, '调小且没有 confirm → 409');
  const body = (await refused.json()) as {
    error: string;
    code: string;
    current: number;
    next: number;
    additionalFiles: number;
  };
  assert.equal(body.code, 'uploads.retention.confirm');
  assert.equal(body.current, 30);
  assert.equal(body.next, 7);
  assert.equal(body.additionalFiles, 1, '只会多移出 10 天前那一个（5 天前的不算）');
  assert.match(body.error, /1 个文件/, '正文写着「将多移出多少个文件」');
  assert.equal(
    (await (await app.request('/api/settings')).json() as { values: Record<string, unknown> }).values[
      'uploads.retentionDays'
    ],
    30,
    '409 的那一次没有保存',
  );

  const confirmed = await putSettings({ 'uploads.retentionDays': 7 }, '?confirm=1');
  assert.equal(confirmed.status, 200, '带 confirm=1 才真保存');
  const saved = (await confirmed.json()) as { values: Record<string, unknown> };
  assert.equal(saved.values['uploads.retentionDays'], 7);

  // 调大 / 调平：一律不弹。
  assert.equal((await putSettings({ 'uploads.retentionDays': 60 })).status, 200, '调大不弹');
  assert.equal((await putSettings({ 'uploads.retentionDays': 60 })).status, 200, '调平也不弹');

  // 一个文件都不会多移出时也不弹：那个 409 的正文只会是「会多移出 0 个文件」，纯噪音。
  // （这只 Bot 里最老的是 10 天前，60 → 30 天的差值里一个文件都没有。）
  const noLoss = await putSettings({ 'uploads.retentionDays': 30 });
  assert.equal(noLoss.status, 200, '没有文件会多移出 → 直接保存');

  // **自动扫永远不走这条确认**：保留期就是 5 天时，过期文件照样自己扫走，没有任何 409 / 交互。
  writeGlobalSettings({ 'uploads.retentionDays': 5 });
  const aged = plantUpload(bot.id, uploadName('pe-auto'), 9);
  const sweep = platform.runUploadsGcNow();
  assert.ok(sweep.removed >= 1, `自动扫自己走，不需要确认：${JSON.stringify(sweep)}`);
  assert.equal(fs.existsSync(aged), false, '9 天前的文件（保留 5 天）被扫进回收站');
});

test('P-e 9: 设置页那行只读数字（trashFiles）与回收站里的实际文件数一致', async () => {
  const bot = platform.store.createBot({ name: 'P-e usage' });
  const now = Date.now();
  for (const tag of ['pe-usage-a', 'pe-usage-b']) {
    const name = uploadName(tag);
    const file = plantUpload(bot.id, name, 1);
    // 用注入的时钟搬进回收站：造两条「已经很旧的」条目（真实时钟搬的话也是同一件事，这里只为确定性）。
    const moved = moveUploadsToTrash([{ botId: bot.id, storedName: name, path: file, bytes: U_PNG.length }], {
      now: now - 20 * U_DAY,
    });
    assert.equal(moved.moved.length, 1);
  }

  const response = await app.request('/api/uploads/usage');
  assert.equal(response.status, 200);
  const usage = (await response.json()) as {
    trashFiles: number;
    trashBytes: number;
    trashRetentionDays: number;
  };
  const actual = listTrashedUploads();
  assert.ok(actual.length >= 2, '正控：回收站里此刻真的有文件（不是 0 对 0）');
  assert.equal(usage.trashFiles, actual.length, '接口给的条数与回收站里的文件数一致');
  assert.equal(usage.trashBytes, actual.reduce((sum, entry) => sum + entry.bytes, 0));
  assert.equal(usage.trashRetentionDays, 7, '回收站保留 7 天');
});

test('P-e 10: 能列、能移回；备份失败的一轮一个都不物理删', async () => {
  // 回收站是全局的（所有 Bot 一个目录）：先清空，这一条的数才是这一条的。
  fs.rmSync(uploadsTrashRoot(), { recursive: true, force: true });
  const bot = platform.store.createBot({ name: 'P-e restore' });
  const name = uploadName('pe-restore');
  const file = plantUpload(bot.id, name, 40);
  const now = Date.now();
  // 注入时钟搬进回收站：这条已经「在回收站里 30 天」，下一轮该被物理删。
  const moved = moveUploadsToTrash([{ botId: bot.id, storedName: name, path: file, bytes: U_PNG.length }], {
    now: now - 30 * U_DAY,
  });
  assert.equal(moved.moved.length, 1);
  assert.equal(fs.existsSync(file), false);

  const failed = await platform.applyUploadsRetention({
    now,
    backup: async () => {
      throw new Error('backup exploded');
    },
  });
  assert.equal(failed.ok, false, '备份失败要报出来');
  assert.equal(failed.purged, 0, '备份失败 → 一个都不物理删');
  assert.equal(failed.deferred, 1, '记成 deferred，下一轮再试');
  assert.match(failed.failures.join('; '), /backup exploded/);
  assert.equal(trashedOfBot(bot.id).length, 1, '文件还在回收站里');

  // 能列（接口，不给绝对路径）
  const listed = await app.request('/api/trash/uploads');
  assert.equal(listed.status, 200);
  const listBody = (await listed.json()) as {
    entries: Array<{ bucket: string; botId: string; storedName: string; trashedAt: number; taken: boolean }>;
    retentionDays: number;
  };
  const entry = listBody.entries.find((item) => item.botId === bot.id && item.storedName === name);
  assert.ok(entry, '回收站列表里有它');
  assert.equal(entry!.taken, false, '目标没有同名文件，可以恢复');
  assert.equal(listBody.retentionDays, 7);
  assert.equal(JSON.stringify(listBody).includes(uploadsTrashRoot()), false, '接口不返回绝对路径');

  // 能移回（物理删之前）
  const restored = await app.request('/api/trash/uploads/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bucket: entry!.bucket, botId: bot.id, storedName: name }),
  });
  assert.equal(restored.status, 200, await restored.text());
  assert.equal(fs.existsSync(path.join(botUploadsDir(bot.id), name)), true, '移回了 uploads/');
  assert.equal(trashedOfBot(bot.id).length, 0, '回收站里那条没了');

  // 再恢复一次：已经不在回收站里 → 404，不是 200（可重复点击但不假装成功）。
  const again = await app.request('/api/trash/uploads/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bucket: entry!.bucket, botId: bot.id, storedName: name }),
  });
  assert.equal(again.status, 404);
});

test('P-e 11: 每日那一轮里 uploads 保留排在备份之后 —— 备份失败的一轮走不到物理删', async () => {
  const maintData = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-pe-maint-'));
  let calls = 0;
  const run = async (fail: boolean) => {
    const service = new MaintenanceService({
      dataDir: maintData,
      // P-e 后半：这一步**排在备份之后**，所以备份失败的一轮根本走不到它。
      uploadsRetention: () => {
        calls += 1;
        return { ok: true, trashed: 0, purged: 0, deferred: 0, failures: [] };
      },
      backup: (async () => {
        if (fail) throw new Error('backup exploded');
        return { files: [] };
      }) as never,
      tar: (async () => {}) as never,
    });
    return service.runOnce({ force: true });
  };
  try {
    const failed = await run(true);
    assert.equal(failed.ok, false, '备份失败的那一轮本来就该是失败的');
    assert.equal(calls, 0, '备份失败 → 走不到 uploads 那一步（结构上就没有物理删）');

    const done = await run(false);
    assert.equal(done.ok, true, done.error);
    assert.equal(calls, 1, '正控：备份成功的那一轮真的跑了 uploads 保留');
    assert.deepEqual(done.uploadsRetention, { trashed: 0, purged: 0, deferred: 0, ok: true });
  } finally {
    fs.rmSync(maintData, { recursive: true, force: true });
  }
});

test('P-e 12: 回收站里的投递残片不能恢复成正式附件（#490）', async () => {
  writeGlobalSettings({ 'uploads.retentionDays': 30, 'uploads.quotaMb': 2048 });
  const bot = platform.store.createBot({ name: 'P-e fragment' });
  const uploadsDir = botUploadsDir(bot.id);
  const staging = stagingDirOf(uploadsDir);
  fs.mkdirSync(staging, { recursive: true });
  const fragment = `${uploadName('pe-fragment')}.part`;
  const staged = path.join(staging, fragment);
  fs.writeFileSync(staged, U_PNG);
  const stamp = new Date(Date.now() - 3 * U_DAY); // 三天前被杀掉的那次投递留下的半成品
  fs.utimesSync(staged, stamp, stamp);

  const sweep = platform.runUploadsGcNow();
  assert.ok(sweep.stagingRemoved >= 1, `暂存清扫把它搬进回收站：${JSON.stringify(sweep)}`);
  assert.equal(fs.existsSync(staged), false, '原路径不再存在');

  // 列：来源是残片，前端据此禁用按钮（不是等 409）。
  const listed = await app.request('/api/trash/uploads');
  assert.equal(listed.status, 200);
  const body = (await listed.json()) as {
    entries: Array<{
      bucket: string;
      botId: string;
      storedName: string;
      origin: string;
      restorable: boolean;
      taken: boolean;
    }>;
    retentionDays: number;
  };
  const entry = body.entries.find((item) => item.botId === bot.id && item.storedName === fragment);
  assert.ok(entry, '残片在回收站列表里');
  assert.equal(entry!.origin, 'staging');
  assert.equal(entry!.restorable, false, '残片标为不可恢复');
  assert.equal(entry!.taken, false);
  assert.equal(JSON.stringify(body).includes(uploadsTrashRoot()), false, '接口不返回绝对路径');

  // 恢复：409 + 稳定 code，不是 200。
  const refused = await app.request('/api/trash/uploads/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bucket: entry!.bucket, botId: bot.id, storedName: fragment }),
  });
  const refusedText = await refused.text();
  assert.equal(refused.status, 409, refusedText);
  const payload = JSON.parse(refusedText) as { error: string; code?: string };
  assert.equal(payload.code, 'uploads.trash.fragment');
  assert.match(payload.error, /残片/);

  // 拒绝之后：uploads/ 里没有它、不可引用、不计配额，回收站里那份还在。
  assert.equal(fs.existsSync(path.join(uploadsDir, fragment)), false, '没有变成正式附件');
  assert.equal(
    listBotUploads(bot.id).some((file) => file.storedName === fragment),
    false,
    '不在可引用的附件列表里',
  );
  const usage = platform.uploadsUsage();
  assert.equal(usage.bots.find((row) => row.botId === bot.id)?.files ?? 0, 0, '不计配额');
  assert.equal(
    listTrashedUploads().some((item) => item.botId === bot.id && item.origin === 'staging'),
    true,
    '残片留在回收站里等 7 天物理删',
  );
});

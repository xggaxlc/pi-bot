/**
 * R-17 段 2（D204）：删 Bot 的级联。规格 remaining-work-plan §10.2，拍板 D195 第 3 条。
 *
 * 四条，按「反控 → 正控」排：
 *
 * - **A 反控**：`DELETE /api/bots/:id` 不传参数 —— 两个库的行**一行都不动**，与今天逐字一致。
 * - **B 正控**：`?purgeConversations=1` —— `thread_index` / `work_items` 打标记、`runtime.db` 的正文物理删。
 * - **C 正控（核心验收）**：同一个 id 重建 —— `GET /api/bots/:id/thread` 必须是**新会话**，旧正文读不回来。
 * - **C2**：标记不会被「文档重写」抹掉（`reconcileThreadIndex` 的 upsert 不赋值 `purged_at`），所以 C 在重启
 *   之后仍然成立。
 * - **D**：回收站过期清理 —— 库行跟着目录一起处理；有轮次在跑时目录留着当重试令牌。
 * - **锁定闸门**（`bot.locked`）：`DELETE`（含 `?purgeConversations=1`）与平台工具删除都在**副作用之前**拒绝 ——
 *   未终态工单没被结算、定时任务没被删、正文没被清（只断言 409 抓不到闸门被挪到结算之后）。
 *
 * 「这个 Bot 的会话」有两条来源，B 各造一个：DM（`thread_index.bot_id`）与工单会话
 * （`work_items.session_conversation_id`）。只按 `thread_index` 找会漏掉后者，只按前者删会让最后那个会话
 * 留在库里 —— §10.2 的实测坑。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-cascade-'));
process.env.PI_BOT_DATA = ROOT;
process.env.PI_BOT_NO_SERVE = '1';
// 干净的 models.json：本文件不跑模型，只关心删除的级联（同 `trash.test.ts`）。
process.env.PI_MODELS_PATH = path.join(ROOT, 'models.json');
fs.writeFileSync(process.env.PI_MODELS_PATH, JSON.stringify({ providers: {} }));

const { app, platform } = await import('../src/server.js');
const { countPurgedThreadIndexRows, upsertThreadIndexRows } = await import('../src/db/thread-index.js');
const { TRASH_RETENTION_DAYS, listTrash, pruneTrash, trashRoot } = await import('../src/domain/trash.js');

after(async () => {
  await platform.stop();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;

/** `runtime.db` 的第二条连接：这些断言要数「库里还剩几行」，走平台 API 是看不到的（整套改动就是这个原因）。 */
function runtimeDb(): DatabaseSync {
  const db = new DatabaseSync(path.join(ROOT, 'runtime.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

function count(db: DatabaseSync, sql: string, ...params: Array<string | number>): number {
  const row = db.prepare(sql).get(...params) as { n?: unknown } | undefined;
  return Number(row?.n ?? 0);
}

/** 一条用户消息，落在一个会话里（`transcript` 读得回来的最小形状）。 */
async function say(conversationId: number, text: string): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversationId, {
      kind: 'app.chat',
      model: [{ role: 'user', content: [{ type: 'text', text }] }],
      data: { text, author: 'user' },
    } as never);
  }, BACKGROUND_CONTEXT);
}

/** 一条「这只 Bot 执行过」的工单账本行，指向一只真的工单会话。 */
function insertWorkItem(input: {
  id: string;
  executorBotId: string;
  ownerBotId: string;
  sessionConversationId: string;
  status?: string;
}): void {
  platform.db.db
    .prepare(
      `INSERT INTO work_items
         (id, kind, owner_bot_id, executor_bot_id, session_conversation_id, status, title, created_at, updated_at)
       VALUES (?, 'assignment', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.ownerBotId,
      input.executorBotId,
      input.sessionConversationId,
      input.status ?? 'completed',
      '级联用例的工单',
      Date.now(),
      Date.now(),
    );
}

/** 一只「新 Bot + DM + 一条正文」的样板，返回它的 dm 会话 id。 */
async function botWithDm(name: string): Promise<{ botId: string; conversationId: string }> {
  const bot = platform.store.createBot({ name, soul: `# ${name}\n` });
  const conversation = await platform.ensureDmThread(bot.id);
  await say(conversation.id, 'hello cascade');
  return { botId: bot.id, conversationId: String(conversation.id) };
}

test('锁定阻止 HTTP 和平台工具删除，取消锁定后仍可删除', async () => {
  const { botId, conversationId } = await botWithDm('Locked Bot');
  const url = `http://localhost/api/bots/${botId}`;
  const patch = (body: object) => app.request(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  assert.equal((await patch({ locked: true })).status, 200);
  assert.equal((await patch({ title: '仍可编辑' })).status, 200);
  assert.equal(platform.store.getBot(botId)?.locked, true);
  assert.equal(platform.store.cloneBot(botId, { name: 'Locked Clone' }).locked, undefined);

  for (const suffix of ['', '?purgeConversations=1']) {
    const res = await app.request(url + suffix, { method: 'DELETE' });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: '取消锁定后可删除' });
  }
  assert.deepEqual(await platform['services'].deleteBot?.(botId), {
    ok: false,
    message: '取消锁定后可删除',
  });
  assert.equal((await platform.transcript(conversationId)).length, 1);

  assert.equal((await patch({ locked: false })).status, 200);
  assert.equal(platform.store.getBot(botId)?.locked, undefined);
  assert.equal((await app.request(url, { method: 'DELETE' })).status, 200);
  assert.equal(platform.store.getBot(botId), undefined);
});

/**
 * P2-1（审出缺口）：锁定这道闸门必须在**任何副作用之前**，不只是「最后一次 `deleteBot()` 抛错」。
 *
 * 路由里的顺序是「结算未终态工单 → 删这个 Bot 的定时任务 → 清理对话 → 目录进回收站」，闸门在
 * `withBotDeletion()` 的最外圈（`store.ts` 第一句）。上一条用例的样板里既没有未终态工单、也没有定时任务，
 * 所以「闸门被挪到结算之后」这种回归它抓不到：409 照样返回，工单却已经被结算成 `failed`、定时任务已经被删掉、
 * `?purgeConversations=1` 甚至已经把正文清空了。
 *
 * 这里把两样东西都造出来，断言**两次被拒的删除 + 一次平台工具删除之后，这三处一个字节都没变**；
 * 末尾再用「取消锁定 → 删掉」做正控：同一条路径确实会结算工单、删掉定时任务，否则上面那些「没变」什么也没证明。
 */
test('P2-1：锁定时拒删发生在任何副作用之前 —— 工单没被结算、定时任务没被删、会话还在', async () => {
  const { botId, conversationId } = await botWithDm('Locked Order');
  const url = `http://localhost/api/bots/${botId}`;
  const patch = (body: object) => app.request(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const worker = await platform.harnessInstance.createConversation({ ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
  await say(worker.id, 'worker body');
  // 未终态（`settleTasksOfDeletedBotRuns` 只认 queued / running），且执行方**就是**这只 Bot。
  insertWorkItem({
    id: 'w-fav-inflight',
    executorBotId: botId,
    ownerBotId: 'someone-else',
    sessionConversationId: String(worker.id),
    status: 'running',
  });
  const now = Date.now();
  platform.db.upsertScheduledTask({
    id: `sched:fav-${botId}`,
    botId,
    title: '每小时巡检一次',
    prompt: 'prompt',
    kind: 'every',
    cronExpr: '',
    everyMs: 60 * 60 * 1000,
    atMs: null,
    timezone: 'Asia/Shanghai',
    enabled: true,
    deleteAfterRun: false,
    runningRunId: null,
    runtimeTaskId: null,
    routineTaskId: null,
    checkRunId: null,
    nextRunAt: now + 60 * 60 * 1000,
    lastRunAt: null,
    lastStatus: null,
    lastResult: '',
    lastError: '',
    runCount: 0,
    consecutiveFailures: 0,
    createdBy: 'user',
    createdAt: now,
    updatedAt: now,
  });

  /** 三处「删除会顺手毁掉」的东西：工单账本行、定时任务行、会话（含 thread_index）。 */
  const snapshot = async () => {
    const row = platform.db.db
      .prepare(
        `SELECT status, progress, error, updated_at AS updatedAt, completed_at AS completedAt, purged_at AS purgedAt
           FROM work_items WHERE id = ?`,
      )
      .get('w-fav-inflight') as Record<string, unknown> | undefined;
    return {
      workItem: row ? { ...row } : undefined,
      schedules: platform.db.listScheduledTasks({ botId }).map((item) => item.id),
      threadIndexRows: count(platform.db.db, 'SELECT COUNT(*) AS n FROM thread_index WHERE bot_id = ?', botId),
      dmEntries: (await platform.transcript(conversationId)).length,
      workerEntries: (await platform.transcript(String(worker.id))).length,
    };
  };

  const before = await snapshot();
  // 样板自检：造出来的东西必须真的是「删除会动」的那种状态，否则后面三条 deepEqual 什么也证明不了。
  assert.equal(before.workItem?.status, 'running', '样板没造全：工单不是未终态');
  assert.deepEqual(before.schedules, [`sched:fav-${botId}`], '样板没造全：定时任务行没写进去');
  assert.equal(before.threadIndexRows, 1);
  assert.equal(before.dmEntries, 1);
  assert.equal(before.workerEntries, 1);

  assert.equal((await patch({ locked: true })).status, 200);
  assert.deepEqual(await snapshot(), before, '设成锁定这一步本身不该碰这三处');

  for (const suffix of ['', '?purgeConversations=1']) {
    const res = await app.request(url + suffix, { method: 'DELETE' });
    assert.equal(res.status, 409, `DELETE ${suffix || '(无参数)'} 应当 409`);
    assert.deepEqual(await res.json(), { error: '取消锁定后可删除' });
    assert.deepEqual(await snapshot(), before, `DELETE ${suffix || '(无参数)'} 被拒之后不许留下任何副作用`);
  }

  // 平台工具（`services.deleteBot`）走的是同一个闸门，也不能先动后拒。
  assert.deepEqual(await platform['services'].deleteBot?.(botId), {
    ok: false,
    message: '取消锁定后可删除',
  });
  assert.deepEqual(await snapshot(), before, '平台工具删除被拒之后同样不许留下副作用');

  // 正控：取消锁定之后同一条路径**确实**会结算这条工单、删掉这条定时任务。
  // 这里走不带参数的删除：结算与删计划跟 `purgeConversations` 无关，而带标记的删除留给下面 A / B 两条去数
  //（A 的判据是「整个库里一条被标记的行都没有」，本用例提前打标记会让它假红）。
  assert.equal((await patch({ locked: false })).status, 200);
  assert.equal((await app.request(url, { method: 'DELETE' })).status, 200);
  const final = await snapshot();
  assert.equal(final.workItem?.status, 'failed', '正控：取消锁定后工单应当被结算（没红说明上面的「没变」是假的）');
  assert.deepEqual(final.schedules, [], '正控：取消锁定后定时任务应当被删掉');
  assert.equal(final.dmEntries, 1, '正控（对照 A）：不带参数的删除不碰正文');
});

test('A 反控：不传 purgeConversations —— 两个库的行一行不动，响应与今天逐字一致', async () => {
  const { botId, conversationId } = await botWithDm('Cascade Keep');
  const worker = await platform.harnessInstance.createConversation({ ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
  await say(worker.id, 'worker body');
  insertWorkItem({ id: 'w-keep', executorBotId: botId, ownerBotId: 'someone-else', sessionConversationId: String(worker.id) });

  // 删之前先数一遍：默认删除的判据是「这些数字一个都没变」，不是猜一个份数。
  const ids: [number, number] = [Number(conversationId), Number(worker.id)];
  const before = (() => {
    const db = runtimeDb();
    try {
      return {
        conversations: count(db, 'SELECT COUNT(*) AS n FROM conversations WHERE id IN (?, ?)', ...ids),
        entries: count(db, 'SELECT COUNT(*) AS n FROM entries WHERE conversation_id IN (?, ?)', ...ids),
        documents: count(
          db,
          "SELECT COUNT(*) AS n FROM documents WHERE scope_kind = 'conversation' AND owner_id IN (?, ?)",
          ...ids,
        ),
      };
    } finally {
      db.close();
    }
  })();
  assert.equal(before.conversations, 2, '样板没造全');
  assert.equal(before.entries, 2);
  assert.ok(before.documents > 0, '样板没造全：会话作用域的文档一份都没有');

  const res = await app.request(`http://localhost/api/bots/${encodeURIComponent(botId)}`, { method: 'DELETE' });
  assert.equal(res.status, 200);
  // 反控的另一半：响应形状一字不改（多一个 `purge` 字段就不算「逐字一致」）。
  assert.deepEqual(await res.json(), { ok: true });

  const db = runtimeDb();
  try {
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM conversations WHERE id IN (?, ?)', ...ids), before.conversations);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM entries WHERE conversation_id IN (?, ?)', ...ids), before.entries);
    assert.equal(
      count(db, "SELECT COUNT(*) AS n FROM documents WHERE scope_kind = 'conversation' AND owner_id IN (?, ?)", ...ids),
      before.documents,
      '默认删除连文档都不该动（§10.1 的形状：行数一条不少）',
    );
  } finally {
    db.close();
  }
  assert.equal((await platform.transcript(conversationId)).length, 1, '正文还在');
  assert.equal((await platform.listThreads(botId)).length, 1, 'thread_index 的行还在');
  assert.equal(countPurgedThreadIndexRows(platform.db.db), 0, '默认删除不打标记');
  const item = platform.db.db.prepare('SELECT purged_at AS purgedAt FROM work_items WHERE id = ?').get('w-keep') as {
    purgedAt?: number;
  };
  assert.equal(Number(item.purgedAt ?? 0), 0, '默认删除不标记 work_items');
});

test('B 正控：传 purgeConversations=1 —— thread_index / work_items 打标记，runtime.db 的正文物理删', async () => {
  const { botId, conversationId } = await botWithDm('Cascade Purge');
  const worker = await platform.harnessInstance.createConversation({ ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
  await say(worker.id, 'worker body');
  // 工单会话只经 `work_items` 才认得出来（`conversations` 表没有 bot_id，§10.2）。
  insertWorkItem({ id: 'w-purge', executorBotId: botId, ownerBotId: 'someone-else', sessionConversationId: String(worker.id) });

  const res = await app.request(
    `http://localhost/api/bots/${encodeURIComponent(botId)}?purgeConversations=1`,
    { method: 'DELETE' },
  );
  assert.equal(res.status, 200);
  const payload = (await res.json()) as {
    ok: boolean;
    purge: {
      botId: string;
      conversationIds: string[];
      threadIndexRows: number;
      threadIndexEntries: number;
      workItems: number;
      runtime: { conversationIds: string[]; deferred: string[]; entries: number; conversations: number; documents: number };
    };
  };
  assert.equal(payload.ok, true);
  assert.equal(payload.purge.botId, botId);
  assert.deepEqual(payload.purge.conversationIds, [conversationId, String(worker.id)].sort((a, b) => Number(a) - Number(b)));
  assert.equal(payload.purge.threadIndexRows, 1, 'DM 那一行被标记');
  assert.equal(payload.purge.threadIndexEntries, 1, '文档里的条目被摘掉');
  assert.equal(payload.purge.workItems, 1, '工单账本行被标记');
  assert.equal(payload.purge.runtime.conversations, 2, 'DM + 工单会话都删了');
  assert.equal(payload.purge.runtime.entries, 2);
  assert.deepEqual(payload.purge.runtime.deferred, []);

  // bot.db：行还在（账本要留），但都带标记。
  assert.equal(countPurgedThreadIndexRows(platform.db.db) >= 1, true);
  const thread = platform.db.db
    .prepare('SELECT purged_at AS purgedAt FROM thread_index WHERE conversation_id = ?')
    .get(conversationId) as { purgedAt?: number } | undefined;
  assert.ok(Number(thread?.purgedAt ?? 0) > 0, 'thread_index 的行应当带 purged_at 而不是被删');
  const item = platform.db.db.prepare('SELECT purged_at AS purgedAt FROM work_items WHERE id = ?').get('w-purge') as
    | { purgedAt?: number }
    | undefined;
  assert.ok(Number(item?.purgedAt ?? 0) > 0, 'work_items 的行应当带 purged_at 而不是被删');

  // runtime.db：正文与文档都真的没了。
  const db = runtimeDb();
  try {
    for (const table of ['conversations', 'entries', 'submissions'] as const) {
      const column = table === 'conversations' ? 'id' : 'conversation_id';
      assert.equal(
        count(db, `SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IN (?, ?)`, Number(conversationId), Number(worker.id)),
        0,
        `${table} 应当一行不剩`,
      );
    }
    assert.equal(
      count(db, "SELECT COUNT(*) AS n FROM documents WHERE scope_kind = 'conversation' AND owner_id IN (?, ?)", Number(conversationId), Number(worker.id)),
      0,
      '会话作用域的文档应当删干净',
    );
    assert.equal(
      count(
        db,
        'SELECT COUNT(*) AS n FROM document_revisions WHERE document_id NOT IN (SELECT id FROM documents)',
      ),
      0,
      '不能留下指向已删文档的修订行（孤儿）',
    );
  } finally {
    db.close();
  }
  assert.deepEqual(await platform.transcript(conversationId), [], '正文读不回来了');
  assert.deepEqual(await platform.transcript(String(worker.id)), [], '工单会话的正文也读不回来了');
  assert.equal((await platform.listThreads(botId)).length, 0, '侧栏里没有这一条了');

  // 参数解析：认识的真/假词之外一律 400，不猜。
  const bad = platform.store.createBot({ name: 'Cascade Bad Flag', soul: '# x\n' });
  const rejected = await app.request(
    `http://localhost/api/bots/${encodeURIComponent(bad.id)}?purgeConversations=maybe`,
    { method: 'DELETE' },
  );
  assert.equal(rejected.status, 400);
  assert.equal(platform.store.getBot(bad.id)?.id, bad.id, '400 时 Bot 不能被删掉');
});

test('C 核心验收：同一个 id 重建 —— GET /api/bots/:id/thread 返回新会话，旧正文读不回来', async () => {
  const bot = platform.store.createBot({ name: 'Cascade Rebuild', soul: '# 旧的\n' });
  const oldDm = String((await platform.ensureDmThread(bot.id)).id);
  await say(Number(oldDm), 'old conversation body');

  const removed = await app.request(
    `http://localhost/api/bots/${encodeURIComponent(bot.id)}?purgeConversations=1`,
    { method: 'DELETE' },
  );
  assert.equal(removed.status, 200);

  // 回收站里仍保留着该目录时，显式同 id 重建会被 409 拒绝；到期清除后再建才放行。
  const blocked = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: bot.id, name: 'Cascade Rebuild', soul: '# 新的\n' }),
  });
  assert.equal(blocked.status, 409);
  pruneTrash({ dataDir: ROOT, now: () => Date.now() + (TRASH_RETENTION_DAYS + 2) * DAY });

  // 到期清除后同一个 id 重建：验证 §10.2 里「历史复活」仍然不会发生。
  const recreated = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: bot.id, name: 'Cascade Rebuild', soul: '# 新的\n' }),
  });
  assert.equal(recreated.status, 200);

  const thread = await app.request(`http://localhost/api/bots/${encodeURIComponent(bot.id)}/thread`);
  assert.equal(thread.status, 200);
  const { conversationId } = (await thread.json()) as { conversationId: string };
  assert.notEqual(conversationId, oldDm, '重建后接回了旧会话（§10.2 的那个 bug）');
  assert.deepEqual(await platform.transcript(conversationId), [], '新会话应当从空白开始');

  // 旧会话：正文读不回来，线程接口也不再认它。
  assert.deepEqual(await platform.transcript(oldDm), []);
  const old = await app.request(`http://localhost/api/threads/${oldDm}`);
  assert.equal(old.status, 200);
  const oldPayload = (await old.json()) as { thread?: unknown; entries: unknown[] };
  assert.equal(oldPayload.thread, undefined, '标记过的 thread_index 行不许再被当成 dm');
  assert.deepEqual(oldPayload.entries, []);
});

test('C2 标记不被文档重写抹掉：reconcile 的 upsert 不会复活被标记的行', async () => {
  const bot = platform.store.createBot({ name: 'Cascade Upsert', soul: '# x\n' });
  const oldDm = String((await platform.ensureDmThread(bot.id)).id);
  await say(Number(oldDm), 'body before purge');
  const removed = await app.request(
    `http://localhost/api/bots/${encodeURIComponent(bot.id)}?purgeConversations=1`,
    { method: 'DELETE' },
  );
  assert.equal(removed.status, 200);

  // 模拟「文档里还有这一条」：崩溃窗口、或者一本在清理之前拍的备份被恢复。启动补齐会把它 upsert 回表里。
  upsertThreadIndexRows(platform.db.db, [
    {
      conversationId: oldDm,
      botId: bot.id,
      kind: 'dm',
      taskId: '',
      title: 'Cascade Upsert',
      depth: 0,
      createdAt: Date.now(),
      archived: false,
    },
  ]);
  const row = platform.db.db.prepare('SELECT purged_at AS purgedAt FROM thread_index WHERE conversation_id = ?').get(oldDm) as
    | { purgedAt?: number }
    | undefined;
  assert.ok(Number(row?.purgedAt ?? 0) > 0, 'upsert 把「已清」抹成了「没清」——同 id 重建就会复活');

  const blocked = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: bot.id, name: 'Cascade Upsert', soul: '# x\n' }),
  });
  assert.equal(blocked.status, 409);
  pruneTrash({ dataDir: ROOT, now: () => Date.now() + (TRASH_RETENTION_DAYS + 2) * DAY });

  const recreated = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: bot.id, name: 'Cascade Upsert', soul: '# x\n' }),
  });
  assert.equal(recreated.status, 200);
  const fresh = String((await platform.ensureDmThread(bot.id)).id);
  assert.notEqual(fresh, oldDm, '被标记的行又被当成了「活着的 dm」');
});

test('D 回收站过期清理：库行跟着目录一起处理；有轮次在跑时目录留着当重试令牌', async () => {
  const bot = platform.store.createBot({ name: 'Cascade Trash', soul: '# x\n' });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  await say(Number(dm), 'trash body');

  const removed = await app.request(`http://localhost/api/bots/${encodeURIComponent(bot.id)}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);

  // 造一个「还没到终态」的 durable 任务，挂在 DM 上：这个会话这一轮不许被清。
  const db = runtimeDb();
  const busyTask = 9_000_000 + Math.floor(Math.random() * 100_000);
  db.prepare(
    `INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record)
     VALUES (?, ?, 'run', 'running', 0, 0, '{}')`,
  ).run(busyTask, Number(dm));
  db.close();

  const entry = listTrash({ dataDir: ROOT }).find((candidate) => candidate.botId === bot.id);
  assert.ok(entry, '删除后回收站里应该有这只 Bot');
  const first = await platform.applyTrashRetention([entry!]);
  assert.equal(first.ok, true, first.failures.join(';'));
  assert.deepEqual(first.blocked, [entry!.dirname], '有轮次在跑 → 这一轮不批准删目录');
  assert.equal((await platform.transcript(dm)).length, 1, '被 deferred 的会话正文不能删');
  const kept = pruneTrash({
    dataDir: ROOT,
    now: () => Date.now() + (TRASH_RETENTION_DAYS + 2) * DAY,
    filter: (candidate) => !first.blocked.includes(candidate.dirname),
  });
  assert.equal(kept.removed.includes(entry!.dirname), false, '目录被删了，库行就再没有第二次机会');
  assert.equal(fs.existsSync(path.join(trashRoot({ dataDir: ROOT }), entry!.dirname)), true);

  // 轮次落定之后再来一遍：这次会话与正文一起清掉。
  const settle = runtimeDb();
  settle.prepare("UPDATE tasks SET status = 'terminal' WHERE id = ?").run(busyTask);
  settle.close();
  const second = await platform.applyTrashRetention([entry!]);
  assert.equal(second.ok, true, second.failures.join(';'));
  assert.deepEqual(second.blocked, []);
  assert.deepEqual(await platform.transcript(dm), [], '过期条目对应的正文应当删掉');
  assert.equal((await platform.listThreads(bot.id)).length, 0);
  const after = runtimeDb();
  try {
    assert.equal(count(after, 'SELECT COUNT(*) AS n FROM conversations WHERE id = ?', Number(dm)), 0);
    assert.equal(count(after, 'SELECT COUNT(*) AS n FROM tasks WHERE conversation_id = ?', Number(dm)), 0);
  } finally {
    after.close();
  }
});

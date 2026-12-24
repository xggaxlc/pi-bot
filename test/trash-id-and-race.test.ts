/**
 * 回收站两个缺陷的回归测试：
 * 1. 回收站里的 Bot ID 视为已占用：自动生成避开、显式指定返回 409、clone / import / tool / CLI 全部覆盖、
 *    恢复原 Bot 不被拦截、到期清除后可再用且不带旧数据、回收站不可读时不误判也不阻断启动。
 * 2. 到期清理与恢复互斥：清理先开始时恢复返回 409、恢复先完成时清理跳过、并发清理不重入、
 *    清理失败/崩溃留下的 `.purging` 标记阻止恢复并在下一轮继续清理、孤立标记自动清除、
 *    多条过期条目中清理一条时可恢复另一条。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-trash-id-race-'));
process.env.PI_BOT_DATA = ROOT;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = path.join(ROOT, 'models.json');
fs.writeFileSync(process.env.PI_MODELS_PATH, JSON.stringify({ providers: {} }));

const { app, platform } = await import('../src/server.js');
const { MaintenanceService } = await import('../src/runtime/maintenance.js');
const { createPlatformPlugin } = await import('../src/plugins/platform.js');
const { runBotCli } = await import('../src/cli/bot.js');
const {
  TRASH_PURGING_SUFFIX,
  TRASH_RETENTION_DAYS,
  TrashPurgingError,
  expiredTrashEntries,
  listTrash,
  pruneTrash,
  readTrashedBotIds,
  restoreFromTrash,
  trashPurgingMarkerPath,
  trashRoot,
} = await import('../src/domain/trash.js');

const EXPECTED_TRASH_MSG = '这个 ID 的 Bot 还在回收站里，请先恢复它，或等它到期清除后再用。';
const EXPECTED_PURGING_MSG = '这个回收站条目正在清除中，无法恢复。';
const DAY = 24 * 60 * 60 * 1000;
const HOST_HEADERS = { host: 'localhost:3400' };

after(async () => {
  await platform.stop();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

async function appendUserMessage(conversationId: number, text: string): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversationId as never, {
      kind: 'app.chat',
      model: [{ role: 'user', content: [{ type: 'text', text }] }],
      data: { text, author: 'user' },
    } as never);
  }, BACKGROUND_CONTEXT);
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeMaintenance(nowMs: number) {
  return new MaintenanceService({
    dataDir: ROOT,
    botIds: () => platform.store.listBots().map((bot) => bot.id),
    quotaMb: () => 2048,
    now: () => nowMs,
    botRetention: (entries) => platform.applyTrashRetention(entries),
  });
}

async function createBotWithMessage(name: string, message: string, id?: string) {
  const res = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, ...(id ? { id } : {}), soul: `# ${name}\n` }),
  });
  assert.equal(res.status, 200);
  const bot = (await res.json()) as { id: string; name: string };
  const thread = await platform.ensureDmThread(bot.id);
  await appendUserMessage(Number(thread.id), message);
  return { bot, conversationId: String(thread.id) };
}

async function deleteBotApi(id: string) {
  const res = await app.request(`http://localhost/api/bots/${encodeURIComponent(id)}`, { method: 'DELETE' });
  assert.equal(res.status, 200);
  const entry = listTrash({ dataDir: ROOT }).find((candidate) => candidate.botId === id);
  assert.ok(entry, `删除 ${id} 后回收站里应存在条目`);
  return entry!;
}

test('问题1：删除后新建同名 Bot 自动加后缀避开，且不接上旧对话；原 Bot 仍可恢复', async () => {
  const { bot, conversationId: oldDm } = await createBotWithMessage('Trash Auto Suffix', 'old secret message');
  const entry = await deleteBotApi(bot.id);

  // 同名新建（不传 id）必须自动避开回收站里的 id。
  const createdRes = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Trash Auto Suffix', soul: '# 新 Bot\n' }),
  });
  assert.equal(createdRes.status, 200);
  const created = (await createdRes.json()) as { id: string };
  assert.notEqual(created.id, bot.id);
  assert.equal(created.id, `${bot.id}-2`);

  const newThreadRes = await app.request(`http://localhost/api/bots/${encodeURIComponent(created.id)}/thread`);
  assert.equal(newThreadRes.status, 200);
  const { conversationId: newDm } = (await newThreadRes.json()) as { conversationId: string };
  assert.notEqual(newDm, oldDm);
  assert.deepEqual(await platform.transcript(newDm), []);

  // 原 Bot 仍可正常恢复，并且缓存立刻失效。
  const restoreRes = await app.request(`http://localhost/api/trash/${encodeURIComponent(entry.dirname)}/restore`, {
    method: 'POST',
  });
  assert.equal(restoreRes.status, 200);
  assert.equal(platform.store.getBot(bot.id)?.id, bot.id);
  assert.equal((await platform.transcript(oldDm)).length, 1);

  // 恢复后再以同 id 创建报的是「已被占用」，而不是「还在回收站里」。
  const dupLive = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: bot.id, name: 'Dup Live' }),
  });
  assert.equal(dupLive.status, 409);
  const dupLiveBody = (await dupLive.json()) as { error: string };
  assert.match(dupLiveBody.error, /已被占用/);
});

test('问题1：显式同 id 在接口、模板、平台工具均返回回收站冲突且不泄漏路径；clone/CLI/导入均自动避开', async () => {
  const { bot } = await createBotWithMessage('Trash Explicit', 'old body', 'trash-explicit-bot');

  // 先导出 zip，用于后面的导入测试。
  const exportRes = await app.request('http://localhost:3400/api/bots/export', {
    method: 'POST',
    headers: { ...HOST_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ ids: [bot.id] }),
  });
  assert.equal(exportRes.status, 200);
  const exportedZip = Buffer.from(await exportRes.arrayBuffer());

  const entry = await deleteBotApi(bot.id);

  // 1) POST /api/bots 显式同 id -> 409，准确文案且无路径。
  const apiRes = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: bot.id, name: 'Retry Explicit' }),
  });
  assert.equal(apiRes.status, 409);
  const apiBody = (await apiRes.json()) as { error: string };
  assert.equal(apiBody.error, EXPECTED_TRASH_MSG);
  assert.equal(apiBody.error.includes(ROOT), false);

  // 2) POST /api/bots 模板 + 显式同 id -> 409。
  const tplRes = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: bot.id, name: 'Retry Template', template: 'dev' }),
  });
  assert.equal(tplRes.status, 409);
  const tplBody = (await tplRes.json()) as { error: string };
  assert.equal(tplBody.error, EXPECTED_TRASH_MSG);
  assert.equal(tplBody.error.includes(ROOT), false);

  // 3) 平台工具 bots.create 显式同 id -> isError 且准确文案。
  const plugin = createPlatformPlugin((platform as any).services);
  const tool = plugin.tools?.[0];
  assert.ok(tool);
  const toolRes = await (tool.execute as any)({
    action: 'bots.create',
    id: bot.id,
    name: 'Retry Tool',
  });
  assert.equal(toolRes.isError, true);
  assert.ok(toolRes.output[0].text.includes(EXPECTED_TRASH_MSG));
  assert.equal(toolRes.output[0].text.includes(ROOT), false);

  // 4) 克隆源 Bot 同名到回收站 id -> 自动加 -2 后缀。
  const cloneSource = platform.store.createBot({ name: 'Clone Source' });
  const cloneRes = await app.request(`http://localhost/api/bots/${encodeURIComponent(cloneSource.id)}/clone`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: bot.id }),
  });
  assert.equal(cloneRes.status, 200);
  const cloned = (await cloneRes.json()) as { id: string };
  assert.equal(cloned.id, `${bot.id}-2`);

  // 5) 导入同源 id 包 -> 预览与提交都自动顺延避开回收站 id（此时 -2 已被克隆占用，应得 -3）。
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(exportedZip)], { type: 'application/zip' }), 'bundle.zip');
  const previewRes = await app.request('http://localhost:3400/api/bots/transfer/preview', {
    method: 'POST',
    headers: HOST_HEADERS,
    body: form,
  });
  assert.equal(previewRes.status, 200);
  const preview = (await previewRes.json()) as { token: string; bots: Array<{ sourceId: string; targetId: string; renamed: boolean }> };
  assert.equal(preview.bots[0]!.sourceId, bot.id);
  assert.equal(preview.bots[0]!.targetId, `${bot.id}-3`);
  assert.equal(preview.bots[0]!.renamed, true);

  const commitRes = await app.request('http://localhost:3400/api/bots/transfer/commit', {
    method: 'POST',
    headers: { ...HOST_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ token: preview.token, confirm: true }),
  });
  assert.equal(commitRes.status, 200);
  const committed = (await commitRes.json()) as { created: Array<{ sourceId: string; targetId: string }>; failed: unknown[] };
  assert.deepEqual(committed.failed, []);
  assert.deepEqual(committed.created, [{ sourceId: bot.id, targetId: `${bot.id}-3` }]);

  // 6) CLI 创建同名 Bot -> 自动顺延到 -4。
  await runBotCli(['create', bot.id], platform.store);
  assert.ok(platform.store.getBot(`${bot.id}-4`), 'CLI 创建应避开回收站与已有 id');

  // 回收站条目仍完整存在且未受影响。
  assert.equal(fs.existsSync(path.join(trashRoot({ dataDir: ROOT }), entry.dirname)), true);
});

test('问题1：到期清除后该 id 可再用，且不带旧对话数据', async () => {
  const { bot, conversationId: oldDm } = await createBotWithMessage('Trash Expire Reuse', 'expired history', 'trash-expire-reuse');
  const entry = await deleteBotApi(bot.id);

  // 过期前不可用。
  const beforeExpire = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: bot.id, name: 'Before Expire' }),
  });
  assert.equal(beforeExpire.status, 409);

  // 拨快时钟触发真实到期清理。
  const result = await makeMaintenance(Date.now() + (TRASH_RETENTION_DAYS + 2) * DAY).runOnce({ force: true });
  assert.equal(result.ok, true, result.error ?? result.note);
  assert.equal(result.trashRemoved.includes(entry.dirname), true);

  // 清除后同 id 可再用，且拿到空白新会话。
  const afterExpire = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: bot.id, name: 'After Expire', soul: '# 全新\n' }),
  });
  assert.equal(afterExpire.status, 200);
  const threadRes = await app.request(`http://localhost/api/bots/${encodeURIComponent(bot.id)}/thread`);
  assert.equal(threadRes.status, 200);
  const { conversationId: newDm } = (await threadRes.json()) as { conversationId: string };
  assert.notEqual(newDm, oldDm);
  assert.deepEqual(await platform.transcript(newDm), []);
  assert.deepEqual(await platform.transcript(oldDm), []);
});

test('问题1：启动时 pi-bot 在回收站中不会崩溃也不会重建覆盖；回收站不可读时不误判且平台仍可启动', async () => {
  const bootScript = `
    import { DomainStore } from './src/domain/store.js';
    const store = new DomainStore();
    console.log(JSON.stringify({ bots: store.readBotIds() }));
  `;

  // 子场景 A：bots/ 为空且 pi-bot 在回收站里。
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-seed-trash-'));
  try {
    fs.mkdirSync(path.join(dirA, 'bots'), { recursive: true });
    fs.mkdirSync(path.join(dirA, 'trash', 'pi-bot--2026-12-20T00-00-00-000Z'), { recursive: true });
    const out = execFileSync(process.execPath, ['--import', 'tsx', '-e', bootScript], {
      env: { ...process.env, PI_BOT_DATA: dirA },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out.trim().split('\n').at(-1)!) as { bots: string[] };
    assert.deepEqual(parsed.bots, [], 'pi-bot 仍在回收站时不应自动重建覆盖');
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
  }

  // 子场景 B：trash/ 存在但无读权限（非 root 环境）。
  if (process.getuid?.() !== 0) {
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-seed-unreadable-'));
    const trashB = path.join(dirB, 'trash');
    try {
      fs.mkdirSync(path.join(dirB, 'bots'), { recursive: true });
      fs.mkdirSync(trashB, { recursive: true });
      fs.chmodSync(trashB, 0o000);
      const out = execFileSync(process.execPath, ['--import', 'tsx', '-e', bootScript], {
        env: { ...process.env, PI_BOT_DATA: dirB },
        encoding: 'utf8',
      });
      const parsed = JSON.parse(out.trim().split('\n').at(-1)!) as { bots: string[] };
      assert.deepEqual(parsed.bots, [], '回收站不可读时不应误判未占用而创建 pi-bot，也不能启动失败');
    } finally {
      fs.chmodSync(trashB, 0o755);
      fs.rmSync(dirB, { recursive: true, force: true });
    }

    // 主实例运行时 trash/ 不可读 -> POST /api/bots 与 clone 返回 503 且不泄漏路径。
    const rootTrash = trashRoot({ dataDir: ROOT });
    fs.mkdirSync(rootTrash, { recursive: true });
    const cloneSrc = platform.store.createBot({ name: 'Unreadable Clone Src' });
    const prevMode = fs.statSync(rootTrash).mode & 0o777;
    try {
      fs.chmodSync(rootTrash, 0o000);
      platform.store.invalidateTrashListing();

      const resExplicit = await app.request('http://localhost/api/bots', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'unreadable-test-bot', name: 'Unreadable Explicit' }),
      });
      assert.equal(resExplicit.status, 503);
      const bodyExplicit = (await resExplicit.json()) as { error: string };
      assert.equal(bodyExplicit.error.includes(ROOT), false);

      const resAuto = await app.request('http://localhost/api/bots', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Unreadable Auto' }),
      });
      assert.equal(resAuto.status, 503);
      const bodyAuto = (await resAuto.json()) as { error: string };
      assert.equal(bodyAuto.error.includes(ROOT), false);

      const resClone = await app.request(`http://localhost/api/bots/${encodeURIComponent(cloneSrc.id)}/clone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Unreadable Clone' }),
      });
      assert.equal(resClone.status, 503);
      const bodyClone = (await resClone.json()) as { error: string };
      assert.equal(bodyClone.error.includes(ROOT), false);

      const expRes = await app.request('http://localhost:3400/api/bots/export', {
        method: 'POST',
        headers: { ...HOST_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({ ids: [cloneSrc.id] }),
      });
      assert.equal(expRes.status, 200);
      const expZip = Buffer.from(await expRes.arrayBuffer());
      const impForm = new FormData();
      impForm.append('file', new Blob([new Uint8Array(expZip)], { type: 'application/zip' }), 'bundle.zip');
      const impPreview = await app.request('http://localhost:3400/api/bots/transfer/preview', {
        method: 'POST',
        headers: HOST_HEADERS,
        body: impForm,
      });
      assert.equal(impPreview.status, 503);
      const bodyImp = (await impPreview.json()) as { error: string };
      assert.equal(bodyImp.error.includes(ROOT), false);
    } finally {
      fs.chmodSync(rootTrash, prevMode);
      platform.store.invalidateTrashListing();
    }
  }
});

test('问题2：清理先开始后恢复必须 409 拒绝，并发清理跳过同一条目，结束后对话与标记均清除', async () => {
  const { bot, conversationId: dm } = await createBotWithMessage('Race Purge First', 'do not resurrect', 'race-purge-first');
  const entry = await deleteBotApi(bot.id);

  const retention = (platform as any).retention;
  const origPurge = retention.purgeBotConversations.bind(retention);
  const entered = deferred<void>();
  const gate = deferred<void>();
  let purgeCalls = 0;

  retention.purgeBotConversations = async (botId: string, options: unknown) => {
    if (botId === bot.id) {
      purgeCalls += 1;
      entered.resolve();
      await gate.promise;
    }
    return origPurge(botId, options);
  };

  try {
    const maintenancePromise = makeMaintenance(Date.now() + (TRASH_RETENTION_DAYS + 2) * DAY).runOnce({ force: true });
    await entered.promise;

    // 清理进行中：恢复必须明确 409 拒绝，bots/<id> 不能出现。
    const restoreRes = await app.request(`http://localhost/api/trash/${encodeURIComponent(entry.dirname)}/restore`, {
      method: 'POST',
    });
    assert.equal(restoreRes.status, 409);
    const restoreBody = (await restoreRes.json()) as { error: string };
    assert.equal(restoreBody.error, EXPECTED_PURGING_MSG);
    assert.equal(platform.store.getBot(bot.id), undefined);

    // 清理进行中：同 id 新建仍然 409。
    const createRes = await app.request('http://localhost/api/bots', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: bot.id, name: 'Mid Purge Create' }),
    });
    assert.equal(createRes.status, 409);

    // 清理进行中：并发第二次 applyTrashRetention 必须识别 busy 并跳过，不能重入。
    const overlap = await platform.applyTrashRetention([entry]);
    assert.deepEqual(overlap.blocked, [entry.dirname]);
    assert.equal(purgeCalls, 1);

    // 放行清理，等完成。
    gate.resolve();
    const result = await maintenancePromise;
    assert.equal(result.ok, true, result.error ?? result.note);
    assert.equal(result.trashRemoved.includes(entry.dirname), true);
  } finally {
    retention.purgeBotConversations = origPurge;
    gate.resolve();
  }

  assert.equal(fs.existsSync(path.join(trashRoot({ dataDir: ROOT }), entry.dirname)), false);
  assert.equal(fs.existsSync(trashPurgingMarkerPath(entry.dirname, { dataDir: ROOT })), false);
  assert.deepEqual(await platform.transcript(dm), []);
  assert.equal((await platform.listThreads(bot.id)).length, 0);
});

test('问题2：恢复先完成后，已列出的过期清理必须跳过该条目且保留全部对话', async () => {
  const { bot, conversationId: dm } = await createBotWithMessage('Race Restore First', 'keep my history', 'race-restore-first');
  const entry = await deleteBotApi(bot.id);

  // 模拟 sweepTrash 已经先列出了过期条目。
  const expired = expiredTrashEntries({
    dataDir: ROOT,
    now: () => Date.now() + (TRASH_RETENTION_DAYS + 2) * DAY,
  }).filter((item) => item.dirname === entry.dirname);
  assert.equal(expired.length, 1);

  // 用户抢先恢复成功。
  const restoreRes = await app.request(`http://localhost/api/trash/${encodeURIComponent(entry.dirname)}/restore`, {
    method: 'POST',
  });
  assert.equal(restoreRes.status, 200);

  // 随后清理拿到旧快照执行：必须跳过已恢复条目，对话完好无损。
  const outcome = await platform.applyTrashRetention(expired);
  assert.equal(outcome.ok, true, outcome.failures.join(';'));
  assert.equal(outcome.purged, 0);
  assert.deepEqual(outcome.blocked, []);
  assert.equal(platform.store.getBot(bot.id)?.id, bot.id);
  assert.equal((await platform.transcript(dm)).length, 1);
  assert.equal((await platform.listThreads(bot.id)).length, 1);
});

test('问题2：清理中途失败后保留标记阻断恢复；重试后完成清理并释放 id，孤立标记可自愈', async () => {
  const { bot, conversationId: dm } = await createBotWithMessage('Purge Fail Retry', 'retry body', 'purge-fail-retry');
  const entry = await deleteBotApi(bot.id);

  const retention = (platform as any).retention;
  const origPurge = retention.purgeBotConversations.bind(retention);
  let shouldFail = true;
  retention.purgeBotConversations = async (botId: string, options: unknown) => {
    if (botId === bot.id && shouldFail) {
      throw new Error('simulated mid-purge crash');
    }
    return origPurge(botId, options);
  };

  try {
    const first = await platform.applyTrashRetention([entry]);
    assert.equal(first.ok, false);
    assert.deepEqual(first.blocked, [entry.dirname]);
  } finally {
    shouldFail = false;
    retention.purgeBotConversations = origPurge;
  }

  // 失败后（等价于进程崩溃后重启）：标记仍在，恢复必须 409，同 id 创建也必须 409。
  const marker = trashPurgingMarkerPath(entry.dirname, { dataDir: ROOT });
  assert.equal(fs.existsSync(marker), true);
  assert.throws(() => restoreFromTrash(entry.dirname, { dataDir: ROOT }), TrashPurgingError);
  const blockedRestore = await app.request(`http://localhost/api/trash/${encodeURIComponent(entry.dirname)}/restore`, {
    method: 'POST',
  });
  assert.equal(blockedRestore.status, 409);
  assert.equal(((await blockedRestore.json()) as { error: string }).error, EXPECTED_PURGING_MSG);

  // 即使时钟回到保留期前，带 .purging 标记的条目仍会被视为待续清。
  assert.ok(
    expiredTrashEntries({ dataDir: ROOT, now: () => entry.deletedAt }).some((item) => item.dirname === entry.dirname),
  );

  // 重试：完成 DB 清理并同时删除目录和标记。
  const retry = await makeMaintenance(entry.deletedAt).runOnce({ force: true });
  assert.equal(retry.ok, true, retry.error ?? retry.note);
  assert.equal(retry.trashRemoved.includes(entry.dirname), true);
  assert.equal(fs.existsSync(path.join(trashRoot({ dataDir: ROOT }), entry.dirname)), false);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(await platform.transcript(dm), []);

  // 清理完成后 id 恢复可用。
  const reuseRes = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: bot.id, name: 'Reused After Retry' }),
  });
  assert.equal(reuseRes.status, 200);

  // 孤立 .purging 标记（目录已删、进程在删标记前崩掉）：先占住 id，pruneTrash 后自愈清理。
  const orphanBase = `orphan-bot--2026-11-12T03-00-00-000Z`;
  const orphanMarker = path.join(trashRoot({ dataDir: ROOT }), `${orphanBase}${TRASH_PURGING_SUFFIX}`);
  fs.writeFileSync(orphanMarker, `${Date.now()}\n`);
  assert.equal(readTrashedBotIds({ dataDir: ROOT }).has('orphan-bot'), true);
  pruneTrash({ dataDir: ROOT });
  assert.equal(fs.existsSync(orphanMarker), false);
  assert.equal(readTrashedBotIds({ dataDir: ROOT }).has('orphan-bot'), false);
});

test('问题2：多条过期条目清理其中一条时，另一条仍可正常恢复且对话完好', async () => {
  const botA = await createBotWithMessage('Multi Expire A', 'bye A', 'multi-expire-a');
  const botB = await createBotWithMessage('Multi Expire B', 'keep B', 'multi-expire-b');
  // B 先删、A 后删，确保 listTrash（新到旧）里 A 排在 B 前面，先触发 A 的清理再在暂停期间恢复 B。
  const entryB = await deleteBotApi(botB.bot.id);
  const entryA = await deleteBotApi(botA.bot.id);
  const retention = (platform as any).retention;
  const origPurge = retention.purgeBotConversations.bind(retention);
  const enteredA = deferred<void>();
  const gateA = deferred<void>();

  retention.purgeBotConversations = async (botId: string, options: unknown) => {
    if (botId === botA.bot.id) {
      enteredA.resolve();
      await gateA.promise;
    }
    return origPurge(botId, options);
  };

  try {
    const maintenancePromise = makeMaintenance(Date.now() + (TRASH_RETENTION_DAYS + 2) * DAY).runOnce({ force: true });
    await enteredA.promise;

    // 清理 A 期间：A 恢复被 409 拒绝，但 B 恢复必须成功 200。
    const resA = await app.request(`http://localhost/api/trash/${encodeURIComponent(entryA.dirname)}/restore`, {
      method: 'POST',
    });
    assert.equal(resA.status, 409);

    const resB = await app.request(`http://localhost/api/trash/${encodeURIComponent(entryB.dirname)}/restore`, {
      method: 'POST',
    });
    assert.equal(resB.status, 200);

    gateA.resolve();
    const result = await maintenancePromise;
    assert.equal(result.ok, true, result.error ?? result.note);
    assert.equal(result.trashRemoved.includes(entryA.dirname), true);
    assert.equal(result.trashRemoved.includes(entryB.dirname), false);
  } finally {
    retention.purgeBotConversations = origPurge;
    gateA.resolve();
  }

  // A 已清掉，B 仍在且对话完好。
  assert.deepEqual(await platform.transcript(botA.conversationId), []);
  assert.equal((await platform.listThreads(botA.bot.id)).length, 0);
  assert.equal(platform.store.getBot(botB.bot.id)?.id, botB.bot.id);
  assert.equal((await platform.transcript(botB.conversationId)).length, 1);
  assert.equal((await platform.listThreads(botB.bot.id)).length, 1);
});

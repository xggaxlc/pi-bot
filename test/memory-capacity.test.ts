import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-memory-capacity-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

// Seed a legacy `plugins.json` with untouched 1500/2500 limits BEFORE server startup to verify one-time D64 migration.
fs.writeFileSync(
  path.join(data, 'plugins.json'),
  `${JSON.stringify(
    {
      coding: { scope: 'global' },
      memory: {
        scope: 'global',
        config: {
          injection: 'frozen',
          limits: { user: 1500, bot: 2500, topicFile: 8000, maxTopics: 50 },
        },
      },
    },
    null,
    2,
  )}\n`,
  'utf-8',
);

const { app, platform } = await import('../src/server.js');
const { MEMORY_LIMITS } = await import('../src/memory/store.js');
const { buildDistillMessages, parseDistillDecision, validateAndApplyDistillDecision } = await import(
  '../src/memory/distill.js'
);
const { AppMemory } = await import('../src/domain/docs.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const bot = platform.store.createBot({ name: 'CapBot' });

test('D64 defaults upgrade L1 quotas to 4500/2500 and migrate untouched legacy 2500/1500 in plugins.json with backup', () => {
  assert.equal(MEMORY_LIMITS.bot, 4500);
  assert.equal(MEMORY_LIMITS.user, 2500);
  assert.equal(MEMORY_LIMITS.topicFile, 8000);

  const botView = platform.memory.read('bot', bot);
  const userView = platform.memory.read('user', bot);
  assert.equal(botView.limit, 4500, 'legacy 2500 in plugins.json was migrated to 4500');
  assert.equal(userView.limit, 2500, 'legacy 1500 in plugins.json was migrated to 2500');

  const backupRoot = path.join(data, 'backup');
  assert.equal(fs.existsSync(backupRoot), true, 'plugins.json was backed up before migration');
  const backupDirs = fs.readdirSync(backupRoot).filter((d) => d.startsWith('teams-config-'));
  assert.ok(backupDirs.length >= 1, 'backup directory created');
});

test('L3 topic index in MEMORY.md consumes zero L1 quota even when raw file length exceeds limit, and secrets/FTS cleanup work', async () => {
  const customBot = platform.store.createBot({ name: 'QuotaBot' });
  platform.store.saveBot({
    ...customBot,
    plugins: { config: { memory: { limits: { bot: 200 } } } },
  });
  const savedBot = platform.store.getBot(customBot.id)!;
  const dm = await platform.ensureDmThread(savedBot.id);

  // Reject secrets in L3 topic files too.
  const secretAttempt = platform.memory.writeTopic(
    'bot',
    ' leaked.md ',
    '# Secret\n\nsk-proj-1234567890abcdefghijklmno',
    savedBot,
    { botId: savedBot.id, source: 'tool' },
  );
  assert.equal(secretAttempt.ok, false);
  assert.match(secretAttempt.message, /密钥|key/i);

  // Create several topic files whose `<!-- topics -->` index lines exceed 200 chars on their own.
  for (let i = 1; i <= 5; i += 1) {
    const res = platform.memory.writeTopic(
      'bot',
      `subsystem-${i}`,
      `# 子系统专题设计文档编号 ${i} 的完整架构与边界约束说明\n\nTOPICSEARCHTOKEN_${i} 详细内容。`,
      savedBot,
      { botId: savedBot.id, source: 'tool' },
    );
    assert.equal(res.ok, true);
  }

  // Raw MEMORY.md is now > 250 chars because of `<!-- topics -->`, yet L1 `used` is still 0/200!
  const beforeAdd = platform.memory.read('bot', savedBot);
  assert.equal(beforeAdd.used, 0);
  assert.ok(beforeAdd.text.length > 200, 'raw file with topic index exceeds 200 chars');

  // Adding a 150-char L1 entry succeeds because `<!-- topics -->` does NOT count against `limit = 200`.
  const entry150 = `核心红线：${'状态收敛不变量'.repeat(20)}`;
  const added = platform.memory.apply('bot', { action: 'add', content: entry150 }, savedBot, {
    botId: savedBot.id,
    source: 'tool',
  });
  assert.equal(added.ok, true, added.message);
  assert.equal(added.view.used, entry150.length);

  // Deleting a topic removes it from FTS search immediately, and `undo` brings it right back!
  const hitBefore = await platform.searchMemory({
    conversationId: String(dm.id),
    query: 'TOPICSEARCHTOKEN_3',
    scope: 'memory',
    via: 'tool',
  });
  assert.doesNotMatch(hitBefore, /没有找到/);
  assert.match(hitBefore, /subsystem-3\.md/);

  const del = platform.memory.deleteTopic('bot', 'subsystem-3.md', savedBot, {
    botId: savedBot.id,
    source: 'ui',
  });
  assert.equal(del.ok, true);

  const hitAfterDelete = await platform.searchMemory({
    conversationId: String(dm.id),
    query: 'TOPICSEARCHTOKEN_3',
    scope: 'memory',
    via: 'tool',
  });
  assert.match(hitAfterDelete, /没有找到/, 'deleted topic removed from FTS mirror');

  const deleteEvent = platform.memory
    .history('bot', savedBot, 10)
    .find((event) => event.op === 'topic-delete:subsystem-3.md')!;
  assert.ok(deleteEvent, 'topic-delete event recorded');
  const undone = platform.memory.undo(deleteEvent.id, { botId: 'user', source: 'ui' });
  assert.equal(undone.ok, true, undone.message);
  assert.match(platform.memory.readTopic('bot', 'subsystem-3.md', savedBot), /TOPICSEARCHTOKEN_3/);
});

test('archive_to_topic consolidates multiple near-capacity L1 entries into topics/*.md, frees L1 space, and preserves prior topic notes', () => {
  const distillBot = platform.store.createBot({ name: 'ArchiveBot' });
  platform.store.saveBot({
    ...distillBot,
    plugins: { config: { memory: { limits: { bot: 500 } } } },
  });
  const targetBot = platform.store.getBot(distillBot.id)!;
  const actor = { botId: targetBot.id, source: 'tool' as const };

  const e1 = `定时任务防重入（src/runtime/scheduler.ts）：runningRunId 非空时必须跳过周期触发，${'补齐长度'.repeat(22)}`;
  const e2 = `无关条目（src/domain/settings.ts）：modelCompaction 位于顶层，禁止塞入 keys 子树，${'独立事实'.repeat(20)}`;
  const e3 = `定时通知投递（src/runtime/scheduler.ts）：worker 结束后用 requestId sched-notify:<runId> 幂等唤醒主 DM，${'补齐长度'.repeat(18)}`;

  assert.equal(platform.memory.apply('bot', { action: 'add', content: e1 }, targetBot, actor).ok, true);
  assert.equal(platform.memory.apply('bot', { action: 'add', content: e2 }, targetBot, actor).ok, true);
  assert.equal(platform.memory.apply('bot', { action: 'add', content: e3 }, targetBot, actor).ok, true);

  // Pre-seed an existing note in `topics/scheduler.md` to ensure `archive_to_topic` appends without clobbering!
  assert.equal(
    platform.memory.writeTopic('bot', 'scheduler.md', '# 定时任务机制\n\n- 既有笔记：5 段 Cron 支持时区解析。\n', targetBot, actor)
      .ok,
    true,
  );

  const beforeView = platform.memory.read('bot', targetBot);
  const { messages, nearCap, snapshotEntries } = buildDistillMessages({
    taskTitle: '排查定时任务重启恢复',
    taskSpec: '检查 reconcileScheduledTasks 对账逻辑',
    taskAnswer: '启动时清理孤儿 runningRunId。',
    botName: targetBot.name,
    botId: targetBot.id,
    substantiveSteps: [{ callId: 'c1', name: 'read', args: { path: 'src/runtime/scheduler.ts' }, output: 'ok', isError: false }],
    memoryView: beforeView,
    now: Date.now(),
  });
  assert.equal(nearCap, true, `expected nearCap at ${beforeView.used}/${beforeView.limit}`);
  const userPromptText = JSON.stringify(messages[1]);
  assert.match(userPromptText, /scheduler\.md/, 'existing L3 topic index is shown to the distiller');

  const decision = parseDistillDecision(
    JSON.stringify({
      action: 'archive_to_topic',
      topic: 'topics/scheduler.md',
      title: '定时任务机制',
      indices: [1, 3],
      content:
        '- 防重入：`runningRunId` 非空时跳过触发。\n- 通知幂等：`sched-notify:<runId>` 投回主 DM。\n- 启动对账：`reconcileScheduledTasks` 回收孤儿锁。',
      summary: '定时任务（`src/runtime/scheduler.ts`）：详见 `topics/scheduler.md`（防重入锁、幂等通知与启动对账）。',
    }),
  );
  assert.equal(decision.action, 'archive_to_topic');

  const outcome = validateAndApplyDistillDecision({
    decision,
    snapshotEntries,
    nearCap,
    memory: platform.memory,
    bot: targetBot,
    conversationId: null,
  });
  assert.deepEqual(outcome, { status: 'applied', action: 'archive_to_topic' });

  const afterView = platform.memory.read('bot', targetBot);
  assert.ok(afterView.used < beforeView.used - 120, `L1 usage dropped significantly (${beforeView.used} -> ${afterView.used})`);
  assert.equal(afterView.entries.length, 2, 'unrelated entry #2 + new short summary remain in L1');
  assert.equal(afterView.entries[0], e2);
  assert.match(afterView.entries[1]!, /详见 `topics\/scheduler\.md`/);
  assert.match(afterView.text, /<!-- topics -->[\s\S]*scheduler\.md/, 'topic index stays synced in MEMORY.md');

  const mergedTopic = platform.memory.readTopic('bot', 'scheduler.md', targetBot);
  assert.match(mergedTopic, /既有笔记：5 段 Cron 支持时区解析/, 'prior topic content was preserved');
  assert.match(mergedTopic, /reconcileScheduledTasks/, 'newly consolidated points were appended');

  // Guardrail: reject task receipt pollution inside `archive_to_topic`.
  const polluted = parseDistillDecision(
    JSON.stringify({
      action: 'archive_to_topic',
      topic: 'bad',
      title: '污染测试',
      indices: [1],
      content: '已完成 [任务 #tabcdef12] 修复。',
    }),
  );
  const rejected = validateAndApplyDistillDecision({
    decision: polluted,
    snapshotEntries: afterView.entries,
    nearCap: false,
    memory: platform.memory,
    bot: targetBot,
    conversationId: null,
  });
  assert.deepEqual(rejected, { status: 'skipped', reason: 'task_receipt_pollution' });
});

test('#1290: distillation archive does not treat a longer topic block as already holding a shorter fact', () => {
  const subBot = platform.store.createBot({ name: 'DistillSubstringBot' });
  const targetBot = platform.store.getBot(subBot.id)!;
  const actor = { botId: targetBot.id, source: 'tool' as const };
  assert.equal(platform.memory.apply('bot', { action: 'add', content: '- 超时设为 3 秒' }, targetBot, actor).ok, true);
  const topicBefore = '# 超时设置\n\n- 超时设为 3 秒时发生误报，应设为 30 秒\n';
  assert.equal(platform.memory.writeTopic('bot', 'timeout-notes.md', topicBefore, targetBot, actor).ok, true);

  const decision = parseDistillDecision(
    JSON.stringify({
      action: 'archive_to_topic',
      topic: 'timeout-notes.md',
      title: '超时设置',
      indices: [1],
      content: '- 超时设为 3 秒',
    }),
  );
  const outcome = validateAndApplyDistillDecision({
    decision,
    snapshotEntries: platform.memory.read('bot', targetBot).entries,
    nearCap: false,
    memory: platform.memory,
    bot: targetBot,
    conversationId: null,
  });
  assert.deepEqual(outcome, { status: 'applied', action: 'archive_to_topic' });
  assert.equal(
    platform.memory.readTopic('bot', 'timeout-notes.md', targetBot),
    `${topicBefore.trimEnd()}\n\n---\n\n- 超时设为 3 秒\n`,
    'the exact block is appended instead of being swallowed by the longer block',
  );
  assert.equal(platform.memory.read('bot', targetBot).entries.length, 0, 'L1 original removed after the block landed');
});

test('UI memory management routes (/api/memory/:scope/op and /api/memory/:scope/topics/:name) mutate entries, topics, and thread snapshot', async () => {
  const uiBot = platform.store.createBot({ name: 'UiMemBot' });
  const dm = await platform.ensureDmThread(uiBot.id);
  const conversationId = String(dm.id);

  // 1. Add L1 entry via POST /api/memory/bot/op
  const addRes = await app.request('/api/memory/bot/op', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId, action: 'add', content: '第一条 UI 写入的架构记忆' }),
  });
  assert.equal(addRes.status, 200);
  const addPayload = (await addRes.json()) as { ok: boolean; view: { entries: string[] } };
  assert.equal(addPayload.ok, true);
  assert.deepEqual(addPayload.view.entries, ['第一条 UI 写入的架构记忆']);

  // Thread snapshot was immediately refreshed because this was an explicit UI edit!
  const snapAfterAdd = (await platform.harnessInstance.snapshot(AppMemory, dm.id, BACKGROUND_CONTEXT)) as { bot?: string };
  assert.match(snapAfterAdd.bot ?? '', /第一条 UI 写入的架构记忆/);

  // 2. Replace L1 entry via POST /api/memory/bot/op
  const repRes = await app.request('/api/memory/bot/op', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      conversationId,
      action: 'replace',
      oldText: '第一条 UI 写入的架构记忆',
      content: '修订后的 UI 架构记忆',
    }),
  });
  assert.equal(repRes.status, 200);

  // 3. Create, read, and delete L3 topic via /api/memory/bot/topics/:name
  const putTopicRes = await app.request('/api/memory/bot/topics/ui-design.md', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId, text: '# 前端弹窗规范\n\n- 使用 Radix Dialog 与 overscroll-contain。\n' }),
  });
  assert.equal(putTopicRes.status, 200);

  const getTopicRes = await app.request(
    `/api/memory/bot/topics/ui-design.md?conversationId=${encodeURIComponent(conversationId)}`,
  );
  assert.equal(getTopicRes.status, 200);
  const topicJson = (await getTopicRes.json()) as { text: string; limit: number };
  assert.match(topicJson.text, /前端弹窗规范/);
  assert.equal(topicJson.limit, 8000);

  const delTopicRes = await app.request(
    `/api/memory/bot/topics/ui-design.md?conversationId=${encodeURIComponent(conversationId)}`,
    { method: 'DELETE' },
  );
  assert.equal(delTopicRes.status, 200);

  // 4. Remove L1 entry via POST /api/memory/bot/op
  const rmRes = await app.request('/api/memory/bot/op', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId, action: 'remove', oldText: '修订后的 UI 架构记忆' }),
  });
  assert.equal(rmRes.status, 200);
  const rmJson = (await rmRes.json()) as { view: { entries: string[]; topics: string[] } };
  assert.deepEqual(rmJson.view.entries, []);
  assert.deepEqual(rmJson.view.topics, []);
});

test('M-c §6: a non-UI `add` past 80% is refused with the file and audit untouched; a shortening `replace` still works', async () => {
  const { bodyLength } = await import('../src/memory/store.js');
  const cappedRaw = platform.store.createBot({ name: 'EightyBot' });
  platform.store.saveBot({ ...cappedRaw, plugins: { config: { memory: { limits: { bot: 400 } } } } });
  const capped = platform.store.getBot(cappedRaw.id)!;
  const tool = { botId: capped.id, source: 'tool' as const };
  const file = platform.memory.fileFor('bot', capped);
  const long = `容量边界条目：${'填充内容'.repeat(81)}`;

  assert.equal(platform.memory.apply('bot', { action: 'add', content: long }, capped, tool).ok, true);
  const view = platform.memory.read('bot', capped);
  assert.ok(view.used >= Math.floor(view.limit * 0.8), `precondition: ${view.used}/${view.limit} is past 80%`);

  const before = fs.readFileSync(file, 'utf-8');
  const eventsBefore = platform.memory.history('bot', capped, 50).length;
  const rejected = platform.memory.apply('bot', { action: 'add', content: '越过 80% 还想加的一条' }, capped, tool);
  assert.equal(rejected.ok, false, 'a tool add past 80% must be refused, not truncated');
  assert.match(rejected.message, /80%/);
  assert.match(rejected.message, /replace/);
  assert.equal(fs.readFileSync(file, 'utf-8'), before, 'the refused write changed no byte');
  assert.equal(platform.memory.history('bot', capped, 50).length, eventsBefore, 'and recorded no audit row');

  // `ui` is the user: allowed up to the hard limit.
  const ui = platform.memory.apply('bot', { action: 'add', content: '用户自己在 UI 加的一条' }, capped, {
    botId: capped.id,
    source: 'ui',
  });
  assert.equal(ui.ok, true, ui.message);

  const replaced = platform.memory.apply(
    'bot',
    { action: 'replace', oldText: '容量边界条目', content: '容量边界条目：合并后的短句。' },
    capped,
    tool,
  );
  assert.equal(replaced.ok, true, replaced.message);
  assert.ok(replaced.view.used <= 400, `used ${replaced.view.used} must stay under the hard limit`);
  assert.equal(bodyLength(fs.readFileSync(file, 'utf-8')), replaced.view.used, 'the metadata comment is not counted');
});

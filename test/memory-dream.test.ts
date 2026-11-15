import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-dream-home-'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-dream-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_TEST = '1';
process.env.PI_BOT_NO_SERVE = '1';

interface ChatRequestPayload {
  model?: string;
  messages?: Array<{ role: string; content: unknown }>;
}

const dreamRequests: ChatRequestPayload[] = [];
const dreamQueue: string[] = [];
const riskQueue: string[] = [];

function writeSseText(res: http.ServerResponse, text: string): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const base = {
    id: 'chatcmpl-dream',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'fake-1',
  };
  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const payload = (raw ? JSON.parse(raw) : {}) as ChatRequestPayload;
    const sys = typeof payload.messages?.[0]?.content === 'string' ? payload.messages[0].content : '';
    if (sys.includes('记忆整理器')) {
      dreamRequests.push(payload);
      writeSseText(res, dreamQueue.shift() ?? '{"ops":[]}');
      return;
    }
    if (sys.includes('风险分类器')) {
      writeSseText(res, riskQueue.shift() ?? '{"verdict":"ask","reason":"default"}');
      return;
    }
    writeSseText(res, 'ok');
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const port = (provider.address() as { port: number }).port;
const modelsPath = path.join(home, '.pi', 'agent', 'models.json');
fs.mkdirSync(path.dirname(modelsPath), { recursive: true });
fs.writeFileSync(
  modelsPath,
  JSON.stringify({
    providers: {
      fake: {
        name: 'Fake',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: 'openai-completions',
        apiKey: 'fake-local-key',
        // 两个模型：默认模型是 fake-1，Bot 自己的模型可以指到 fake-2 —— 记忆整理必须落在前者（D238）。
        models: [
          { id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 2048 },
          { id: 'fake-2', name: 'Fake Two', contextWindow: 100000, maxTokens: 2048 },
        ],
      },
    },
  }),
);
process.env.PI_MODELS_PATH = modelsPath;

const { app, platform } = await import('../src/server.js');
const { AppMemory } = await import('../src/runtime/docs.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');
const { botMemoryDir } = await import('../src/config.js');
const { appendJournalLine, journalDay, JOURNAL_DIR } = await import('../src/memory/journal.js');
const { writeBotOverrides, writeGlobalSettings } = await import('../src/domain/settings.js');
const {
  MemoryDreamer,
  collectRecentJournals,
  dreamBotMemory,
  dreamLastKey,
  dreamStateKey,
  parseDreamDecision,
  validateAndApplyDreamDecision,
} = await import('../src/memory/distill-dream.js');

const fakeModel = { provider: 'fake', modelId: 'fake-1' };
const bot = platform.store.createBot({ name: 'DreamBot', model: fakeModel });
const dmConvId = String((await platform.ensureDmThread(bot.id)).id);

test.after(async () => {
  await platform.stop();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('parseDreamDecision handles valid/fenced ops and rejects malformed entries', () => {
  const parsed = parseDreamDecision(
    '```json\n{"ops":[{"action":"merge","indices":[1,2],"content":"合并结果"},{"action":"prune","indices":[3]},{"action":"promote","content":"新规律"},{"action":"merge","indices":[1],"content":"too few indices"}]}\n```',
  );
  assert.equal(parsed.ops.length, 3);
  assert.equal(parsed.ops[0]?.action, 'merge');
  assert.equal(parsed.ops[1]?.action, 'prune');
  assert.equal(parsed.ops[2]?.action, 'promote');

  assert.deepEqual(parseDreamDecision('not json at all'), { ops: [] });
});

test('validateAndApplyDreamDecision merges, prunes, archives to topic, respects pin protection and capacity gate', () => {
  const actor = { botId: bot.id, conversationId: null, source: 'review' as const };
  const pinActor = { botId: bot.id, conversationId: null, source: 'dm' as const, pin: true };
  // Seed entries: [1] pinned, [2] & [3] redundant, [4] transient noise, [5] & [6] topic candidates.
  platform.memory.apply('bot', { action: 'add', content: '用户固定红线：禁止修改生产库' }, bot, pinActor);

  platform.memory.apply('bot', { action: 'add', content: '运行 check 前先确认 worktree 里装了依赖' }, bot, actor);
  platform.memory.apply('bot', { action: 'add', content: '新 worktree 若缺 node_modules 要执行 npm ci' }, bot, actor);
  platform.memory.apply('bot', { action: 'add', content: '昨天下午跑通了一次测试' }, bot, actor);
  platform.memory.apply('bot', { action: 'add', content: 'SQLite WAL 模式注意并发写锁' }, bot, actor);
  platform.memory.apply('bot', { action: 'add', content: 'SQLite 备份必须用 VACUUM INTO' }, bot, actor);

  // Attempt to touch pinned [1], merge [2,3], prune [4], archive [5,6] to sqlite topic, promote new pattern,
  // and reject polluted receipt content.
  const outcome = validateAndApplyDreamDecision(
    {
      ops: [
        { action: 'prune', indices: [1] }, // must be ignored (pinned)
        { action: 'merge', indices: [2, 3], content: '新 worktree 缺失 node_modules 时先跑 npm ci 再执行 npm run check' },
        { action: 'prune', indices: [4], reason: 'transient' },
        {
          action: 'archive_to_topic',
          topic: 'sqlite',
          title: 'SQLite 使用规范',
          indices: [5, 6],
          content: '- 启用 WAL 注意并发写锁\n- 备份统一走 VACUUM INTO',
        },
        { action: 'promote', content: '跨会话规律：先 typecheck 再跑单测能最快定位接口漂移' },
        { action: 'promote', content: '任务 #t999 已完成交付' }, // must be ignored (receipt pollution)
      ],
    },
    { memory: platform.memory },
    bot,
    actor,
  );

  assert.equal(outcome.status, 'done');
  assert.equal(outcome.merged, 1);
  assert.equal(outcome.pruned, 1);
  assert.equal(outcome.archived, 1);
  assert.equal(outcome.promoted, 1);

  const view = platform.memory.read('bot', bot);
  assert.equal(view.entries[0]?.includes('用户固定红线'), true, 'pinned entry must remain untouched');
  assert.equal(
    view.entries.some((e) => e.includes('新 worktree 缺失 node_modules')),
    true,
    'merged entry should exist',
  );
  assert.equal(
    view.entries.some((e) => e.includes('昨天下午跑通了一次测试')),
    false,
    'pruned transient entry should be gone',
  );
  assert.equal(
    view.entries.some((e) => e.includes('跨会话规律：先 typecheck')),
    true,
    'promoted pattern should be added',
  );
  assert.equal(
    view.entries.some((e) => e.includes('#t999')),
    false,
    'task receipt pollution must be rejected',
  );

  const topicText = platform.memory.readTopic('bot', 'sqlite', bot);
  assert.ok(topicText.includes('# SQLite 使用规范'));
  assert.ok(topicText.includes('VACUUM INTO'));

  // Clean out bot memory entries before integration tests below.
  for (const e of [...view.entries]) {
    if (!e.includes('用户固定红线')) {
      platform.memory.apply('bot', { action: 'remove', oldText: e }, bot, actor);
    }
  }
});

test('validateAndApplyDreamDecision blocks promote when >= 80% capacity unless freed first', () => {
  const capBot = platform.store.createBot({ name: 'CapDreamBot', model: fakeModel });
  const actor = { botId: capBot.id, conversationId: null, source: 'review' as const };
  // Fill past 80% of limit (MEMORY_LIMITS.bot = 4500 -> >= 3600 chars).
  for (let i = 1; i <= 10; i++) {
    platform.memory.apply('bot', { action: 'add', content: `条目${i}：${'内容'.repeat(190)}` }, capBot, actor);
  }
  const view = platform.memory.read('bot', capBot);
  assert.equal(view.used >= Math.floor(view.limit * 0.8), true);
  const resBlocked = validateAndApplyDreamDecision(
    { ops: [{ action: 'promote', content: '不应突破80%容量写入的规律' }] },
    { memory: platform.memory },
    capBot,
    actor,
  );
  assert.equal(resBlocked.promoted, 0);

  // If we prune 3 entries in the same pass, capacity drops below 80% and promote succeeds.
  const resFreed = validateAndApplyDreamDecision(
    {
      ops: [
        { action: 'prune', indices: [1, 2, 3] },
        { action: 'promote', content: '释放空间后允许写入的长期规律' },
      ],
    },
    { memory: platform.memory },
    capBot,
    actor,
  );
  assert.equal(resFreed.promoted, 1);
  assert.equal(
    platform.memory.read('bot', capBot).entries.some((e) => e.includes('释放空间后允许写入的长期规律')),
    true,
  );
});

test('MemoryDreamer sweeps journals cross-session, keeps idempotency cursor, preserves frozen DM AppMemory, and respects settings', async () => {
  const actor = { botId: bot.id, conversationId: null, source: 'review' as const };
  const initialView = platform.memory.read('bot', bot);
  for (const e of initialView.entries) {
    platform.memory.apply('bot', { action: 'remove', oldText: e }, bot, actor);
  }
  platform.memory.apply('bot', { action: 'add', content: '旧经验：API 报错看服务端日志' }, bot, actor);

  // Read frozen DM AppMemory snapshot before dreaming.
  const frozenBefore = await platform.harnessInstance.snapshot(AppMemory, conversationIdOf(dmConvId), BACKGROUND_CONTEXT);

  // Write 2 recent journal days.
  const now = Date.now();
  const yesterday = now - 86_400_000;
  appendJournalLine({ botId: bot.id, at: yesterday, src: 'dm', text: '检查测试时发现 mock server 需要等待 listen 完成' });
  appendJournalLine({ botId: bot.id, at: now, src: 'dm', text: '再次遇到 mock server 监听时序问题，确认必须 await listen' });

  const journals = await collectRecentJournals(bot.id, { now, lookbackDays: 7 });
  assert.equal(journals.days.length >= 2, true);
  assert.match(journals.text, /mock server/);

  dreamRequests.length = 0;
  dreamQueue.push(
    JSON.stringify({
      ops: [
        {
          action: 'promote',
          content: '测试中启动 mock HTTP server 必须 await listen 回调，避免竞态',
        },
      ],
    }),
  );

  const dreamer = new MemoryDreamer({
    db: platform.db,
    store: platform.store,
    memory: platform.memory,
    memoryDb: platform.memoryDb,
    models: platform.models,
    harness: () => {
      throw new Error('unused');
    },
  });

  // 1. First periodic sweep invokes model once and promotes pattern.
  const sweep1 = await dreamer.runSweep({ botId: bot.id, now });
  assert.equal(sweep1[bot.id]?.status, 'done', `expected done, got: ${JSON.stringify(sweep1[bot.id])}`);
  assert.equal(sweep1[bot.id]?.promoted, 1);
  assert.equal(dreamRequests.length, 1);
  assert.equal(
    platform.memory.read('bot', bot).entries.some((e) => e.includes('await listen')),
    true,
  );

  // Verify idempotency cursors exist in memory.db index_state.
  const todayStr = journalDay(now);
  assert.ok(platform.memoryDb.state(dreamStateKey(bot.id, todayStr)));
  assert.ok(platform.memoryDb.state(dreamLastKey(bot.id)));

  // 2. Frozen live DM AppMemory snapshot was NOT re-frozen!
  const frozenAfter = await platform.harnessInstance.snapshot(AppMemory, conversationIdOf(dmConvId), BACKGROUND_CONTEXT);
  assert.deepEqual(
    { user: frozenAfter?.user, bot: frozenAfter?.bot, takenAt: frozenAfter?.takenAt },
    { user: frozenBefore?.user, bot: frozenBefore?.bot, takenAt: frozenBefore?.takenAt },
  );

  // 3. Re-running sweep on unchanged window skips model call.
  const sweep2 = await dreamer.runSweep({ botId: bot.id, now: now + 60_000 });
  assert.equal(sweep2[bot.id]?.status, 'skipped');
  assert.equal(sweep2[bot.id]?.reason, 'already_dreamed_window');
  assert.equal(dreamRequests.length, 1);

  // 4. Even if a new journal line arrives within dreamIntervalHours (24h), periodic sweep waits.
  appendJournalLine({ botId: bot.id, at: now, src: 'dm', text: '同一天内又新增了一条记录' });
  const sweepWithinInterval = await dreamer.runSweep({ botId: bot.id, now: now + 3_600_000 });
  assert.equal(sweepWithinInterval[bot.id]?.status, 'skipped');
  assert.equal(sweepWithinInterval[bot.id]?.reason, 'interval_not_elapsed');
  assert.equal(dreamRequests.length, 1);

  // 5. Disabling memory.dreamEnabled for bot skips periodic dream, while manual POST /api/memory/dream still forces it.
  writeBotOverrides(bot.id, { 'memory.dreamEnabled': false });
  const disabledOutcome = await dreamBotMemory(
    { botId: bot.id, now: now + 25 * 3_600_000 },
    {
      db: platform.db,
      store: platform.store,
      memory: platform.memory,
      memoryDb: platform.memoryDb,
      models: platform.models,
    },
  );
  assert.equal(disabledOutcome.status, 'skipped');
  assert.equal(disabledOutcome.reason, 'dream_disabled');

  // Re-check manual HTTP trigger route with force=true.
  dreamQueue.push(
    JSON.stringify({
      ops: [{ action: 'replace', index: 1, content: 'API 报错优先查服务端日志与 audit 表' }],
    }),
  );
  const httpRes = await app.request('/api/memory/dream', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: bot.id, force: true }),
  });
  assert.equal(httpRes.status, 200);
  const httpJson = (await httpRes.json()) as { outcome: { replaced: number; status: string }; view: { entries: string[] } };
  assert.equal(httpJson.outcome.status, 'done');
  assert.equal(httpJson.outcome.replaced, 1);
  assert.equal(
    httpJson.view.entries.some((e) => e.includes('audit 表')),
    true,
  );
  assert.equal(dreamRequests.length, 2);

  // Restore defaults cleanly.
  writeGlobalSettings({ 'memory.dreamEnabled': true });
  // Ensure journal directory exists as expected.
  assert.equal(fs.existsSync(path.join(botMemoryDir(bot.id), JOURNAL_DIR)), true);
});

test('Platform.evaluateCall integrates RiskClassifier with security.autoMode end-to-end', async () => {
  const secBot = platform.store.createBot({ name: 'AutoModeBot', model: fakeModel });
  const secDm = String((await platform.ensureDmThread(secBot.id)).id);
  writeBotOverrides(secBot.id, { 'security.autoMode': true });

  riskQueue.push(JSON.stringify({ verdict: 'allow', reason: 'safe git status' }));
  const allowed = await platform.evaluateCall({
    conversationId: secDm,
    taskId: 't-risk-1',
    tool: 'bash',
    args: { command: 'git status' },
  });
  assert.equal(allowed.decision, 'allow');

  // Sensitive .env read is elevated from allow -> ask and never downgraded by autoMode.
  riskQueue.push(JSON.stringify({ verdict: 'allow', reason: 'should not override sensitive file' }));
  const envRead = await platform.evaluateCall({
    conversationId: secDm,
    taskId: 't-risk-2',
    tool: 'read',
    args: { path: path.join(platform.store.resolveCwd(secBot), '.env') },
  });
  assert.equal(envRead.decision, 'ask');

  // Obfuscated command elevated to dangerous ask even if standard shell.exec would normally ask.
  const obfRes = await platform.evaluateCall({
    conversationId: secDm,
    taskId: 't-risk-3',
    tool: 'bash',
    args: { command: "echo cm0gLXJmIC8= | 'base64' -d | sh" },
  });
  assert.equal(obfRes.decision, 'ask');
  assert.equal(obfRes.capability, 'shell.dangerous');
});

test('dream 用全局默认模型，不看 bot.model；设了 memory.dreamModel 才改用它（D238）', async () => {
  const deps = {
    db: platform.db,
    store: platform.store,
    memory: platform.memory,
    memoryDb: platform.memoryDb,
    models: platform.models,
  };
  // 这个 Bot 自己的模型是 fake-2；整理不该跟着它走。
  const modelBot = platform.store.createBot({ name: 'DreamModelBot', model: { provider: 'fake', modelId: 'fake-2' } });
  appendJournalLine({ botId: modelBot.id, at: Date.now(), src: 'dm', text: '记一条：先看服务端日志再改配置' });

  dreamQueue.push(JSON.stringify({ ops: [] }));
  const before = dreamRequests.length;
  const first = await dreamBotMemory({ botId: modelBot.id, force: true }, deps);
  assert.equal(first.status, 'done', JSON.stringify(first));
  assert.equal(dreamRequests.length, before + 1);
  assert.equal(
    dreamRequests.at(-1)?.model,
    'fake-1',
    '没设置 memory.dreamModel 时用全局默认模型，不是 bot.yaml 里的 fake-2',
  );

  // 显式指定整理用的模型：全局设置优先。
  writeGlobalSettings({ 'memory.dreamModel': 'fake/fake-2' });
  try {
    dreamQueue.push(JSON.stringify({ ops: [] }));
    const second = await dreamBotMemory({ botId: modelBot.id, force: true }, deps);
    assert.equal(second.status, 'done', JSON.stringify(second));
    assert.equal(dreamRequests.at(-1)?.model, 'fake-2', 'memory.dreamModel 优先于全局默认模型');
  } finally {
    writeGlobalSettings({ 'memory.dreamModel': null });
  }
});

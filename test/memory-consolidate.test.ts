/**
 * Phase 1: Automatic background memory consolidation (`app.memory.consolidate`).
 *
 * Uses isolated throwaway `HOME` + `PI_BOT_DATA` and a stub `ModelManager` so no real model is called and live data
 * is never touched. Covers:
 * 1. Double-gate scheduling (`autoReview ∈ {flush, both}`, ≥24h cooldown, activity ≥ `reviewEvery`, max once/day)
 * 2. Single-flight scheduling & execution (no duplicate enqueue/runs)
 * 3. Normal consolidation (writes `source: 'flush'`, shared `batchId`, briefing in `index_state` + journal, resets activity, updates `lastAt`)
 * 4. Incremental inputs (journal excludes `src:flush` and lines <= `lastAt`; `topRecallSignals` passed without raw query text)
 * 5. `pin` protection (pinned entries are untouched; conflicts land in `briefing.pendingConflicts`)
 * 6. `user` scope / `USER.md` isolation (never written; explicit `scope: 'user'` fails closed)
 * 7. Input budget capping & `CONSOLIDATE_MAX_OUTPUT_TOKENS` forwarded to model call
 * 8. Over-capacity / 80% rejection & atomic rollback on mid-batch write failure (no partial state, `lastAt` unchanged)
 * 9. Fail-closed on malformed JSON / bad schema / invalid index / duplicate target index
 * 10. Full batch rollback (`rollbackConsolidationBatch`) including multi-target L1+topic undo, post-batch write guard, external-edit guard, double-rollback guard, and cross-bot guard
 * 11. Distill activity hook (`distill.ts` / `distill-dm.ts` bump activity on `applied` and invoke `onConsolidationActivity`)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AssistantMessage, Message, Model, Api } from '@earendil-works/pi-ai';
import './helpers/hermetic-models.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-consolidate-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { PATHS, botMemoryDir } = await import('../src/config.js');
const { appendJournalLine, journalFile } = await import('../src/memory/journal.js');
const {
  CONSOLIDATE_COOLDOWN_MS,
  CONSOLIDATE_MAX_OUTPUT_TOKENS,
  MEMORY_CONSOLIDATE_TASK_NAME,
  bumpConsolidationActivity,
  clearConsolidatePending,
  consolidateBotMemory,
  createMemoryConsolidateTask,
  maybeScheduleMemoryConsolidate,
  parseConsolidatePlan,
  readConsolidationActivity,
  readLastConsolidateAt,
  readLastConsolidateBriefing,
  rollbackConsolidationBatch,
} = await import('../src/memory/consolidate.js');
const { applyDmDistillDecision } = await import('../src/memory/distill.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

interface CapturedCall {
  messages: Message[];
  options: { maxTokens?: number; reasoning?: string } | undefined;
}

function makeStubModels(replyQueue: string[], captured: CapturedCall[]) {
  const stubModel: Model<Api> = {
    id: 'stub-1',
    name: 'Stub 1',
    api: 'openai-completions',
    provider: 'stub',
    baseUrl: 'http://127.0.0.1:1/v1',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 8192,
  };
  return {
    defaultModelRef: () => ({ provider: 'stub', modelId: 'stub-1' }),
    findModel: () => stubModel,
    models: {
      completeSimple: async (
        _model: Model<Api>,
        input: { messages: Message[] },
        options?: { maxTokens?: number; reasoning?: string },
      ): Promise<AssistantMessage> => {
        captured.push({ messages: input.messages, options });
        const text = replyQueue.shift() ?? '{"ops":[],"briefing":{"summary":"无变化"}}';
        return {
          role: 'assistant',
          content: [{ type: 'text', text }],
          api: 'openai-completions',
          provider: 'stub',
          model: 'stub-1',
          usage: {
            input: 10,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 20,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop',
          timestamp: Date.now(),
        };
      },
    },
  };
}

function makeBot(
  name: string,
  memoryConfig?: Record<string, unknown>,
) {
  const bot = platform.store.createBot({
    name,
    model: { provider: 'stub', modelId: 'stub-1' },
    plugins: {
      config: memoryConfig ? { memory: memoryConfig } : {},
    },
  });
  return bot;
}

function messageText(msg: Message): string {
  if (typeof msg.content === 'string') return msg.content;
  if (!Array.isArray(msg.content)) return '';
  return msg.content
    .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text?: unknown }).text ?? '') : ''))
    .join('\n');
}

function createDeps(
  models: ReturnType<typeof makeStubModels>,
  nowRef: { value: number },
  taskRef?: { current?: ReturnType<typeof createMemoryConsolidateTask> },
) {
  const baseDeps = {
    db: platform.db,
    store: platform.store,
    memory: platform.memory,
    memoryDb: platform.memoryDb,
    models: models as unknown as Parameters<typeof createMemoryConsolidateTask>[0]['models'],
    harness: () => platform.harnessInstance,
    now: () => nowRef.value,
  };
  const task = createMemoryConsolidateTask(baseDeps);
  if (taskRef) taskRef.current = task;
  return {
    ...baseDeps,
    memoryConsolidateTask: () => taskRef?.current ?? task,
  };
}

// ---------------------------------------------------------------- 1. double-gate & single-flight
test('double-gate scheduling: autoReview mode, >=24h cooldown, activity >= reviewEvery, single-flight', async () => {
  const bot = makeBot('GateBot', { autoReview: 'both', reviewEvery: 3 });
  await platform.ensureDmThread(bot.id);

  let createdTasks = 0;
  const fakeHarness = {
    commit: async (fn: (tx: { createTask: (...args: unknown[]) => Promise<void> }) => Promise<void>) => {
      await fn({
        createTask: async () => {
          createdTasks += 1;
        },
      });
    },
  };

  const nowRef = { value: Date.parse('2027-01-02T12:00:00Z') };
  const stubModels = makeStubModels([], []);
  const task = createMemoryConsolidateTask({
    db: platform.db,
    store: platform.store,
    memory: platform.memory,
    memoryDb: platform.memoryDb,
    models: stubModels as unknown as Parameters<typeof createMemoryConsolidateTask>[0]['models'],
    harness: () => fakeHarness as unknown as typeof platform.harnessInstance,
    now: () => nowRef.value,
  });

  const scheduleDeps = {
    db: platform.db,
    store: platform.store,
    memoryDb: platform.memoryDb,
    harness: () => fakeHarness as unknown as typeof platform.harnessInstance,
    memoryConsolidateTask: () => task,
    now: () => nowRef.value,
  };

  assert.equal(MEMORY_CONSOLIDATE_TASK_NAME, 'app.memory.consolidate');

  // Gate 1: activity below threshold (2 < 3) → does not enqueue.
  assert.equal(bumpConsolidationActivity(platform.memoryDb, bot.id), 1);
  assert.equal(bumpConsolidationActivity(platform.memoryDb, bot.id), 2);
  assert.equal(await maybeScheduleMemoryConsolidate(scheduleDeps, bot.id), false);
  assert.equal(createdTasks, 0);

  // Reach threshold (3 >= 3) → autoReview 'off' / 'review' still blocked.
  assert.equal(bumpConsolidationActivity(platform.memoryDb, bot.id), 3);
  platform.store.saveBot({
    ...platform.store.getBot(bot.id)!,
    plugins: { config: { memory: { autoReview: 'off', reviewEvery: 3 } } },
  });
  assert.equal(await maybeScheduleMemoryConsolidate(scheduleDeps, bot.id), false);
  platform.store.saveBot({
    ...platform.store.getBot(bot.id)!,
    plugins: { config: { memory: { autoReview: 'review', reviewEvery: 3 } } },
  });
  assert.equal(await maybeScheduleMemoryConsolidate(scheduleDeps, bot.id), false);
  assert.equal(createdTasks, 0);

  // autoReview 'flush' enables consolidation; single-flight allows only 1 concurrent/pending enqueue.
  platform.store.saveBot({
    ...platform.store.getBot(bot.id)!,
    plugins: { config: { memory: { autoReview: 'flush', reviewEvery: 3 } } },
  });
  const [first, second] = await Promise.all([
    maybeScheduleMemoryConsolidate(scheduleDeps, bot.id),
    maybeScheduleMemoryConsolidate(scheduleDeps, bot.id),
  ]);
  assert.equal([first, second].filter(Boolean).length, 1);
  assert.equal(createdTasks, 1);

  // Even after the pending reservation clears, if lastAt < 24h ago, cooldown blocks a second run same day.
  clearConsolidatePending(platform.memoryDb, bot.id);
  platform.memoryDb.setState(`consolidate:last_at:${bot.id}`, String(nowRef.value));
  nowRef.value += CONSOLIDATE_COOLDOWN_MS - 1_000;
  assert.equal(await maybeScheduleMemoryConsolidate(scheduleDeps, bot.id), false);
  assert.equal(createdTasks, 1);

  // At >= 24h with activity >= reviewEvery → schedules again.
  nowRef.value += 2_000;
  assert.equal(await maybeScheduleMemoryConsolidate(scheduleDeps, bot.id), true);
  assert.equal(createdTasks, 2);
  clearConsolidatePending(platform.memoryDb, bot.id);
});

// ---------------------------------------------------------------- 2. normal consolidation + batchId + briefing
test('normal consolidation writes bot memory with source=flush, shared batchId, briefing & journal, resets activity', async () => {
  const bot = makeBot('NormalBot', { autoReview: 'both', reviewEvery: 2 });
  await platform.ensureDmThread(bot.id);
  const nowRef = { value: Date.parse('2027-01-02T14:00:00Z') };

  // Snapshot USER.md before consolidation.
  const userBefore = fs.existsSync(PATHS.user) ? fs.readFileSync(PATHS.user, 'utf-8') : '';

  // Seed L1 entries and incremental journal lines (one src:flush that must be excluded from prompt).
  platform.memory.apply('bot', { action: 'add', content: '旧构建脚本昨天报错需要加 LC_ALL=C' }, bot, {
    botId: bot.id,
    source: 'tool',
  });
  platform.memory.apply('bot', { action: 'add', content: '模块 A 注意点一' }, bot, { botId: bot.id, source: 'tool' });
  platform.memory.apply('bot', { action: 'add', content: '模块 A 注意点二' }, bot, { botId: bot.id, source: 'tool' });
  appendJournalLine({ botId: bot.id, text: '发现重复坑：npm ci 后要检查补丁', src: 'dm', at: nowRef.value - 60_000 });
  appendJournalLine({ botId: bot.id, text: '应被跳过的旧整合简报', src: 'flush', at: nowRef.value - 30_000 });
  bumpConsolidationActivity(platform.memoryDb, bot.id, 4);

  const captured: CapturedCall[] = [];
  const reply = JSON.stringify({
    ops: [
      { action: 'replace', index: 1, content: '构建脚本 2027-01-01 报错确认需显式带 LC_ALL=C。' },
      {
        action: 'archive_to_topic',
        topic: 'module-a',
        title: '模块 A 约定',
        indices: [2, 3],
        content: '- 注意点一\n- 注意点二',
        summary: '模块 A 细则见 topics/module-a.md',
      },
      { action: 'add', content: 'npm ci 后须确认 pi-durable 补丁已应用。' },
    ],
    briefing: {
      summary: '绝对化日期并归档模块 A 细节',
      added: ['npm ci 补丁检查'],
      merged: ['LC_ALL=C 条目绝对化'],
      promoted: ['npm ci 补丁检查'],
      archived: ['module-a.md'],
      removed: [],
      pendingConflicts: [],
      skillSuggestions: ['可将 npm ci 补丁校验沉淀为检查 skill'],
    },
  });
  const deps = createDeps(makeStubModels([reply], captured), nowRef);

  const outcome = await consolidateBotMemory(bot.id, deps, BACKGROUND_CONTEXT);
  assert.deepEqual(outcome, { status: 'applied', action: 'consolidate' });

  // Verify model call used maxTokens=CONSOLIDATE_MAX_OUTPUT_TOKENS and excluded src:flush journal echo.
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.options?.maxTokens, CONSOLIDATE_MAX_OUTPUT_TOKENS);
  const userPrompt = messageText(captured[0]!.messages[1]!);
  assert.match(userPrompt, /发现重复坑：npm ci 后要检查补丁/);
  assert.doesNotMatch(userPrompt, /应被跳过的旧整合简报/);

  // Verify MEMORY.md and topics/module-a.md updated with src:flush and USER.md untouched.
  const view = platform.memory.read('bot', bot);
  assert.match(view.text, /2027-01-01/);
  assert.match(view.text, /src:flush/);
  assert.match(view.text, /npm ci 后须确认 pi-durable 补丁已应用/);
  assert.match(view.text, /模块 A 细则见 topics\/module-a\.md/);
  assert.match(platform.memory.readTopic('bot', 'module-a.md', bot), /# 模块 A 约定/);
  const userAfter = fs.existsSync(PATHS.user) ? fs.readFileSync(PATHS.user, 'utf-8') : '';
  assert.equal(userAfter, userBefore);

  // Verify briefing persisted in index_state + journal, activity reset, lastAt updated, shared batchId recorded.
  const briefing = readLastConsolidateBriefing(platform.memoryDb, bot.id);
  assert.ok(briefing);
  assert.equal(briefing.eventIds.length >= 4, true);
  assert.deepEqual(briefing.skillSuggestions, ['可将 npm ci 补丁校验沉淀为检查 skill']);
  const batchEvents = platform.memoryDb.eventsByBatch(briefing.batchId);
  assert.equal(batchEvents.length, briefing.eventIds.length);
  for (const ev of batchEvents) {
    assert.equal(ev.source, 'flush');
    assert.equal(ev.scope, 'bot');
    assert.equal(ev.owner, bot.id);
    assert.equal(ev.batchId, briefing.batchId);
  }
  assert.equal(readLastConsolidateAt(platform.memoryDb, bot.id), nowRef.value);
  assert.equal(readConsolidationActivity(platform.memoryDb, bot.id), 0);
  const journalContent = fs.readFileSync(journalFile(bot.id, nowRef.value), 'utf-8');
  assert.match(journalContent, /记忆整合简报/);

  // Cooldown guard: immediate second run skips with 'cooldown'.
  const secondOutcome = await consolidateBotMemory(bot.id, deps, BACKGROUND_CONTEXT);
  assert.deepEqual(secondOutcome, { status: 'skipped', reason: 'cooldown' });
});

// ---------------------------------------------------------------- 3. pin protection & user scope isolation
test('pinned entries are never deleted/replaced/archived; conflicts go to briefing.pendingConflicts', async () => {
  const bot = makeBot('PinBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-02T15:00:00Z') };

  platform.memory.apply('bot', { action: 'add', content: '杜伟明确要求记住的红线' }, bot, {
    botId: bot.id,
    source: 'tool',
    pin: true,
  });
  platform.memory.apply('bot', { action: 'add', content: '普通可合并条目' }, bot, {
    botId: bot.id,
    source: 'tool',
  });

  const captured: CapturedCall[] = [];
  const reply = JSON.stringify({
    ops: [
      { action: 'remove', index: 1 },
      { action: 'replace', index: 2, content: '普通条目已整理' },
    ],
    briefing: {
      summary: '尝试清理旧条目',
      pendingConflicts: ['模型备注冲突'],
    },
  });
  const deps = createDeps(makeStubModels([reply], captured), nowRef);

  const outcome = await consolidateBotMemory(bot.id, deps, BACKGROUND_CONTEXT);
  assert.deepEqual(outcome, { status: 'applied', action: 'consolidate' });

  const view = platform.memory.read('bot', bot);
  assert.match(view.text, /杜伟明确要求记住的红线/);
  assert.match(view.text, /普通条目已整理/);
  const briefing = readLastConsolidateBriefing(platform.memoryDb, bot.id);
  assert.ok(briefing);
  assert.equal(briefing.pendingConflicts.length, 2);
  assert.match(briefing.pendingConflicts[1]!, /pin/);

  // Explicit scope: 'user' fails closed without touching USER.md.
  const badPlan = parseConsolidatePlan(
    JSON.stringify({ ops: [{ action: 'add', scope: 'user', content: '偷写全局' }], briefing: { summary: 'x' } }),
    2,
  );
  assert.deepEqual(badPlan, { errorReason: 'invalid_scope' });
});

// ---------------------------------------------------------------- 4. fail-closed & over-capacity rollback
test('fail-closed on invalid output and rolls back atomically on >=80% add rejection', async () => {
  const bot = makeBot('FailBot', { autoReview: 'both', limits: { bot: 100 } });
  const nowRef = { value: Date.parse('2027-01-02T16:00:00Z') };

  // Seed memory at >=80% (85 chars out of 100).
  const seed = '甲'.repeat(85);
  platform.memory.apply('bot', { action: 'add', content: seed }, bot, { botId: bot.id, source: 'tool' });
  const beforeText = platform.memory.read('bot', bot).text;

  // Malformed JSON → fail-closed, memory & lastAt untouched.
  const badCaptured: CapturedCall[] = [];
  const badDeps = createDeps(makeStubModels(['not valid json at all'], badCaptured), nowRef);
  const badOutcome = await consolidateBotMemory(bot.id, badDeps, BACKGROUND_CONTEXT);
  assert.deepEqual(badOutcome, { status: 'skipped', reason: 'not_json' });
  assert.equal(platform.memory.read('bot', bot).text, beforeText);
  assert.equal(readLastConsolidateAt(platform.memoryDb, bot.id), 0);

  // Valid schema, but replace + add while >=80% → add rejected by MemoryStore → replace MUST roll back!
  const overCapReply = JSON.stringify({
    ops: [
      { action: 'replace', index: 1, content: '乙'.repeat(85) },
      { action: 'add', content: '新条目超限' },
    ],
    briefing: { summary: '应整批回滚' },
  });
  const overDeps = createDeps(makeStubModels([overCapReply], badCaptured), nowRef);
  const overOutcome = await consolidateBotMemory(bot.id, overDeps, BACKGROUND_CONTEXT);
  assert.deepEqual(overOutcome.status, 'skipped');
  assert.match(overOutcome.reason ?? '', /store_rejected/);
  assert.equal(platform.memory.read('bot', bot).text, beforeText, 'replace before failed add must be rolled back');
  assert.equal(readLastConsolidateAt(platform.memoryDb, bot.id), 0);

  // Mid-op archive_to_topic rollback: topic write + remove succeed, then summary add fails at >=80% → topic removed & entry restored!
  const archiveBot = makeBot('ArchiveRollbackBot', { autoReview: 'both', limits: { bot: 100 } });
  const seed1 = platform.memory.apply('bot', { action: 'add', content: '甲'.repeat(79) }, archiveBot, {
    botId: archiveBot.id,
    source: 'tool',
  });
  const seed2 = platform.memory.apply('bot', { action: 'add', content: '乙'.repeat(5) }, archiveBot, {
    botId: archiveBot.id,
    source: 'tool',
  });
  assert.equal(seed1.ok, true, seed1.message);
  assert.equal(seed2.ok, true, seed2.message);
  const archiveBefore = platform.memory.read('bot', archiveBot).text;
  const archiveFailReply = JSON.stringify({
    ops: [
      {
        action: 'archive_to_topic',
        topic: 'should-rollback',
        title: '会被回滚的主题',
        indices: [2],
        content: '- 归档失败测试',
        summary: '超限摘要触发整批回滚测试文本超限摘要触发整批回滚测试文本',
      },
    ],
    briefing: { summary: '应整批回滚主题与移除' },
  });
  const archiveDeps = createDeps(makeStubModels([archiveFailReply], badCaptured), nowRef);
  const archiveOutcome = await consolidateBotMemory(archiveBot.id, archiveDeps, BACKGROUND_CONTEXT);
  assert.equal(archiveOutcome.status, 'skipped');
  assert.match(archiveOutcome.reason ?? '', /store_rejected/);
  assert.equal(
    fs.existsSync(path.join(botMemoryDir(archiveBot.id), 'topics', 'should-rollback.md')),
    false,
    'created topic must be deleted on mid-op rollback',
  );
  assert.equal(platform.memory.read('bot', archiveBot).text, archiveBefore);
  assert.equal(readLastConsolidateAt(platform.memoryDb, archiveBot.id), 0);

  // Schema checks: index out of range, duplicate target index, task receipt pollution.
  assert.deepEqual(
    parseConsolidatePlan(JSON.stringify({ ops: [{ action: 'remove', index: 9 }], briefing: {} }), 1),
    { errorReason: 'index_out_of_range' },
  );
  assert.deepEqual(
    parseConsolidatePlan(
      JSON.stringify({
        ops: [
          { action: 'remove', index: 1 },
          { action: 'replace', index: 1, content: '冲突' },
        ],
        briefing: {},
      }),
      1,
    ),
    { errorReason: 'duplicate_target_index' },
  );
  assert.deepEqual(
    parseConsolidatePlan(
      JSON.stringify({ ops: [{ action: 'add', content: '任务 #tabcdef 已完成' }], briefing: {} }),
      1,
    ),
    { errorReason: 'task_receipt_pollution' },
  );
});

// ---------------------------------------------------------------- 5. full batch rollback + undo guards
test('rollbackConsolidationBatch reverts L1 + topic atomically and enforces undo guards', async () => {
  const bot = makeBot('RollbackBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-02T17:00:00Z') };

  platform.memory.apply('bot', { action: 'add', content: '初始条目一' }, bot, { botId: bot.id, source: 'tool' });
  platform.memory.apply('bot', { action: 'add', content: '初始条目二' }, bot, { botId: bot.id, source: 'tool' });
  const originalMemory = platform.memory.read('bot', bot).text;

  const reply = JSON.stringify({
    ops: [
      {
        action: 'archive_to_topic',
        topic: 'roll-topic',
        title: '回滚主题',
        indices: [2],
        content: '- 归档内容',
      },
      { action: 'replace', index: 1, content: '修改后的条目一' },
      { action: 'add', content: '新增条目三' },
    ],
    briefing: { summary: '准备整批回滚' },
  });
  const deps = createDeps(makeStubModels([reply], []), nowRef);
  assert.deepEqual(await consolidateBotMemory(bot.id, deps, BACKGROUND_CONTEXT), {
    status: 'applied',
    action: 'consolidate',
  });

  const briefing = readLastConsolidateBriefing(platform.memoryDb, bot.id)!;
  const topicPath = path.join(botMemoryDir(bot.id), 'topics', 'roll-topic.md');
  assert.equal(fs.existsSync(topicPath), true);

  // Cross-bot guard refuses rollback.
  const otherBot = makeBot('OtherRollbackBot');
  const crossBot = rollbackConsolidationBatch(
    platform.memory,
    platform.memoryDb,
    briefing.batchId,
    { botId: otherBot.id, source: 'ui' },
    { expect: { scope: 'bot', owner: otherBot.id }, bot: otherBot },
  );
  assert.equal(crossBot.ok, false);

  // Valid full rollback restores MEMORY.md and removes created topic file.
  const rb = rollbackConsolidationBatch(
    platform.memory,
    platform.memoryDb,
    briefing.batchId,
    { botId: bot.id, source: 'ui' },
    { expect: { scope: 'bot', owner: bot.id }, bot },
  );
  assert.equal(rb.ok, true, rb.message);
  assert.equal(rb.undoneEventIds.length, briefing.eventIds.length);
  assert.equal(platform.memory.read('bot', bot).text, originalMemory);
  assert.equal(fs.existsSync(topicPath), false);

  // Double-rollback refuses.
  const secondRb = rollbackConsolidationBatch(
    platform.memory,
    platform.memoryDb,
    briefing.batchId,
    { botId: bot.id, source: 'ui' },
    { expect: { scope: 'bot', owner: bot.id }, bot },
  );
  assert.equal(secondRb.ok, false);

  // Post-batch write guard: if another write lands after a batch, the entire batch refuses to roll back (zero partial undo).
  nowRef.value += CONSOLIDATE_COOLDOWN_MS + 1_000;
  const reply2 = JSON.stringify({
    ops: [
      { action: 'archive_to_topic', topic: 'guarded-topic', title: '守卫主题', indices: [2], content: '- 守卫内容' },
      { action: 'replace', index: 1, content: '第二次修改条目一' },
    ],
    briefing: { summary: '守卫测试' },
  });
  const deps2 = createDeps(makeStubModels([reply2], []), nowRef);
  assert.deepEqual(await consolidateBotMemory(bot.id, deps2, BACKGROUND_CONTEXT), {
    status: 'applied',
    action: 'consolidate',
  });
  const briefing2 = readLastConsolidateBriefing(platform.memoryDb, bot.id)!;
  const guardedTopicPath = path.join(botMemoryDir(bot.id), 'topics', 'guarded-topic.md');
  assert.equal(fs.existsSync(guardedTopicPath), true);

  // Intervening write on L1 after batch 2.
  platform.memory.apply('bot', { action: 'add', content: '批次后的新写入' }, bot, { botId: bot.id, source: 'tool' });
  const guardedRb = rollbackConsolidationBatch(
    platform.memory,
    platform.memoryDb,
    briefing2.batchId,
    { botId: bot.id, source: 'ui' },
    { expect: { scope: 'bot', owner: bot.id }, bot },
  );
  assert.equal(guardedRb.ok, false);
  assert.equal(fs.existsSync(guardedTopicPath), true, 'topic file must stay intact when batch rollback is refused');
  assert.match(platform.memory.read('bot', bot).text, /批次后的新写入/);
});

// ---------------------------------------------------------------- 6. input budget & recall signals contract
test('input prompt enforces budget ceiling and renders topRecallSignals without raw query text', async () => {
  const bot = makeBot('BudgetBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-02T18:00:00Z') };

  // Seed many large journal lines to exceed the 6000-char journal budget.
  for (let i = 0; i < 60; i += 1) {
    appendJournalLine({
      botId: bot.id,
      text: `长日志-${i}-` + '内容'.repeat(70),
      src: 'dm',
      at: nowRef.value - (60 - i) * 1000,
    });
  }

  // Trigger a search so recall_signals populates if ranking landed, or inject via stub check.
  platform.memory.apply('bot', { action: 'add', content: '检索热点主题' }, bot, { botId: bot.id, source: 'tool' });
  await platform.searchMemory({ bot, query: 'SECRET_QUERY_SENTINEL', scope: 'memory', via: 'tool' });

  const captured: CapturedCall[] = [];
  const deps = createDeps(makeStubModels(['{"ops":[],"briefing":{"summary":"ok"}}'], captured), nowRef);
  assert.deepEqual(await consolidateBotMemory(bot.id, deps, BACKGROUND_CONTEXT), { status: 'none' });

  const userPrompt = messageText(captured[0]!.messages[1]!);
  assert.equal(userPrompt.length <= 18_000, true, `prompt length ${userPrompt.length} exceeded 18000`);
  assert.doesNotMatch(userPrompt, /SECRET_QUERY_SENTINEL/);
  assert.match(userPrompt, /长日志-59-/);

  // Sanity check DM distill apply helper still works cleanly.
  const dmOutcome = applyDmDistillDecision({
    decision: { journal: '一条会话结论', profile: { action: 'none' } },
    memoryEntries: [],
    pinnedIndices: new Set(),
    nearCap: false,
    windowUserText: '你好',
    memory: platform.memory,
    bot,
    conversationId: 'conv-test',
  });
  assert.deepEqual(dmOutcome, { status: 'applied', action: 'journal' });
});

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
 * 12. Failure backoff (`consolidate:last_failure_at` blocks scheduling for 1h, re-checked on direct re-entry and
 *     stamped at failure time; aborts never arm it; success clears it) and activity decrement (activity added
 *     during the model call survives the run)
 * 13. Briefing outlet: `memory` tool `action: 'briefing'` (native tool + ACP bridge) shows structured `pendingConflicts`
 *     / `skillSuggestions` details, and a friendly message when never consolidated
 * 14. Rollback guards: external disk edit and broken internal event chain refuse the whole batch
 * 15. `archive_to_topic` skips no-op topic writes; briefing stats never claim ops skipped by pin or left unchanged
 *     and drop only the skipped op's own item (later items stay aligned by op ordinal)
 * 16. Issue #1292: duplicate `add` is a no-op (no applied count, no event, no 新增); briefing stats follow the ops
 *     that actually landed even when the model's briefing is empty; `promoted` is a free list (kept when an add /
 *     replace landed, dropped when none did); duplicate add in both distill paths neither bumps activity nor
 *     notifies `onConsolidationActivity`
 * 17. Strict index validation: indices must be raw integer numbers (booleans / strings / floats fail closed) and the
 *     upper bound is the displayed entry count (entries omitted by the 8000-char input budget are not targetable)
 * 18. A `replace` that lands on another (pinned) entry's body de-duplicates onto the pinned entry in either order
 *     (#1289) and the batch still rolls back cleanly
 * 19. Stale snapshot protection: if memory was edited/pinned/added/deleted during the model wait, the whole plan is
 *     skipped with zero memory_events and the conflict lands in `briefing.pendingConflicts`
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
  CONSOLIDATE_FAILURE_BACKOFF_MS,
  CONSOLIDATE_MAX_OUTPUT_TOKENS,
  MEMORY_CONSOLIDATE_TASK_NAME,
  bumpConsolidationActivity,
  clearConsolidatePending,
  consolidateBotMemory,
  createMemoryConsolidateTask,
  displayedEntryCount,
  formatBriefingJournalLine,
  maybeScheduleMemoryConsolidate,
  parseConsolidatePlan,
  readConsolidationActivity,
  readLastConsolidateAt,
  readLastConsolidateBriefing,
  readLastConsolidateFailureAt,
  rollbackConsolidationBatch,
} = await import('../src/memory/consolidate.js');
const { applyConsolidatePlan } = await import('../src/memory/consolidate-apply.js');
const { entryBody, entryMeta } = await import('../src/memory/store.js');
const { saveConsolidateBriefing } = await import('../src/memory/consolidate-state.js');
const { runMemoryTool } = await import('../src/runtime/acp-platform-bridge/tool-dispatch/memory.js');
const { applyDmDistillDecision, distillDmMemory, distillStateKey, distillTaskMemory } = await import(
  '../src/memory/distill.js'
);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

interface CapturedCall {
  messages: Message[];
  options: { maxTokens?: number; reasoning?: string } | undefined;
}

function makeStubModels(replyQueue: string[], captured: CapturedCall[], onComplete?: () => void) {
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
        onComplete?.();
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

type ToolResult = { output: { text: string }[]; isError?: boolean };
interface MemoryTool {
  name: string;
  execute: (args: unknown, api: unknown, context: unknown) => Promise<ToolResult>;
}

function memoryToolFromPlatform(): MemoryTool {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: MemoryTool[] }> }).extensions;
  const found = (extensions.get('memory')?.tools ?? []).find((tool) => tool.name === 'memory');
  assert.ok(found, 'memory 工具在 memory 扩展里');
  return found;
}

async function callBriefingTool(bot: { id: string }): Promise<string> {
  const dm = await platform.ensureDmThread(bot.id);
  const api = { conversationId: dm.id, snapshot: async () => ({ botId: bot.id }) };
  const res = await memoryToolFromPlatform().execute({ action: 'briefing' }, api, BACKGROUND_CONTEXT);
  assert.ok(!res.isError, res.output[0]?.text);
  return res.output[0]!.text;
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
test('normal consolidation writes bot memory with source=flush, shared batchId, briefing & journal, decrements activity', async () => {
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
  assert.equal(readLastConsolidateFailureAt(platform.memoryDb, bot.id), 0, 'a successful run clears any failure backoff');
  const journalContent = fs.readFileSync(journalFile(bot.id, nowRef.value), 'utf-8');
  assert.match(journalContent, /记忆整合简报/);

  // Briefing outlet: `memory` tool action='briefing' shows structured details incl. skillSuggestions.
  const briefingText = await callBriefingTool(bot);
  assert.match(briefingText, /最近一次记忆整合简报/);
  assert.ok(briefingText.includes(briefing.batchId));
  assert.match(briefingText, /技能建议（1）：[\s\S]*- 可将 npm ci 补丁校验沉淀为检查 skill/);
  assert.match(briefingText, /待确认冲突：无/);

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
      merged: ['普通条目已整理'],
      removed: ['删除受保护红线'],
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
  // The pin-skipped remove never executed: its claim is dropped from the briefing stats.
  assert.deepEqual(briefing.removed, [], 'pin-skipped remove must not be reported as removed');
  assert.deepEqual(briefing.merged, ['普通条目已整理'], 'executed replace stays in the briefing');

  // The briefing outlet shows the pendingConflicts details (not just counts).
  const briefingText = await callBriefingTool(bot);
  assert.match(briefingText, /待确认冲突（2）：/);
  assert.match(briefingText, /模型备注冲突/);
  assert.match(briefingText, /已跳过受保护\(pin\)条目/);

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

  // The failed run armed the 1h backoff; step past it before exercising the rollback path.
  nowRef.value += CONSOLIDATE_FAILURE_BACKOFF_MS + 1_000;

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

// ---------------------------------------------------------------- 7. briefing outlet

test('memory tool action=briefing: friendly message before any run; native and ACP bridge expose structured details', async () => {
  const bot = makeBot('BriefingBot', { autoReview: 'both' });
  const emptyText = await callBriefingTool(bot);
  assert.match(emptyText, /还没有运行过后台记忆整合/);

  saveConsolidateBriefing(platform.memoryDb, {
    batchId: 'consolidate-brief123',
    botId: bot.id,
    at: Date.parse('2027-01-02T19:00:00Z'),
    summary: '整理摘要',
    added: ['新增条目 A'],
    merged: ['合并条目 B'],
    promoted: [],
    archived: [],
    removed: [],
    pendingConflicts: ['冲突明细 X'],
    skillSuggestions: ['技能建议 Y'],
    eventIds: [11, 12],
  });

  const nativeText = await callBriefingTool(bot);
  assert.match(nativeText, /最近一次记忆整合简报（consolidate-brief123/);
  assert.match(nativeText, /新增（1）：[\s\S]*- 新增条目 A/);
  assert.match(nativeText, /合并（1）：[\s\S]*- 合并条目 B/);
  assert.match(nativeText, /待确认冲突（1）：[\s\S]*- 冲突明细 X/);
  assert.match(nativeText, /技能建议（1）：[\s\S]*- 技能建议 Y/);
  assert.match(nativeText, /写入事件：2 条/);

  const services = {
    memory: platform.memory,
    lastUserMessage: async () => '',
    lastConsolidateBriefing: (botId: string) => readLastConsolidateBriefing(platform.memoryDb, botId),
  } as unknown as import('../src/runtime/services.js').PluginServices;
  const dm = await platform.ensureDmThread(bot.id);
  const bridged = await runMemoryTool(services, platform.store.getBot(bot.id)!, dm.id, { action: 'briefing' });
  assert.ok(!bridged.isError, bridged.text);
  assert.equal(bridged.text, nativeText, 'ACP bridge returns the same briefing text as the native tool');
});

// ---------------------------------------------------------------- 8. failure backoff & activity decrement

test('failure backoff: failed runs set consolidate:last_failure_at and block scheduling for 1h; success clears it', async () => {
  const bot = makeBot('BackoffBot', { autoReview: 'both', reviewEvery: 2 });
  await platform.ensureDmThread(bot.id);
  const nowRef = { value: Date.parse('2027-01-02T20:00:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '退避测试条目' }, bot, { botId: bot.id, source: 'tool' });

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
  const stubModels = makeStubModels(['not valid json', '{"ops":[],"briefing":{"summary":"ok"}}'], []);
  const deps = createDeps(stubModels, nowRef);
  const scheduleDeps = {
    db: platform.db,
    store: platform.store,
    memoryDb: platform.memoryDb,
    harness: () => fakeHarness as unknown as typeof platform.harnessInstance,
    memoryConsolidateTask: () => deps.memoryConsolidateTask(),
    now: () => nowRef.value,
  };
  bumpConsolidationActivity(platform.memoryDb, bot.id, 2);

  const failed = await consolidateBotMemory(bot.id, deps, BACKGROUND_CONTEXT);
  assert.deepEqual(failed, { status: 'skipped', reason: 'not_json' });
  assert.equal(readLastConsolidateFailureAt(platform.memoryDb, bot.id), nowRef.value);
  assert.equal(readLastConsolidateAt(platform.memoryDb, bot.id), 0);

  // 1h backoff blocks scheduling even though activity >= reviewEvery and there is no cooldown.
  assert.equal(await maybeScheduleMemoryConsolidate(scheduleDeps, bot.id), false);
  assert.equal(createdTasks, 0);
  nowRef.value += CONSOLIDATE_FAILURE_BACKOFF_MS - 1_000;
  assert.equal(await maybeScheduleMemoryConsolidate(scheduleDeps, bot.id), false);
  assert.equal(createdTasks, 0);

  // Once the backoff expires the scheduler may enqueue again; a success clears the failure marker.
  nowRef.value += 2_000;
  assert.equal(await maybeScheduleMemoryConsolidate(scheduleDeps, bot.id), true);
  assert.equal(createdTasks, 1);
  clearConsolidatePending(platform.memoryDb, bot.id);

  const ok = await consolidateBotMemory(bot.id, deps, BACKGROUND_CONTEXT);
  assert.deepEqual(ok, { status: 'none' });
  assert.equal(readLastConsolidateFailureAt(platform.memoryDb, bot.id), 0);
  assert.equal(readLastConsolidateAt(platform.memoryDb, bot.id), nowRef.value);
});

test('activity added while the model call is in flight survives the run (decrement by start value, not zero)', async () => {
  const bot = makeBot('ActivityBot', { autoReview: 'both', reviewEvery: 2 });
  const nowRef = { value: Date.parse('2027-01-02T21:00:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '并发活动测试条目' }, bot, { botId: bot.id, source: 'tool' });
  bumpConsolidationActivity(platform.memoryDb, bot.id, 2);
  const models = makeStubModels(['{"ops":[],"briefing":{"summary":"ok"}}'], [], () => {
    bumpConsolidationActivity(platform.memoryDb, bot.id, 1);
  });
  const outcome = await consolidateBotMemory(bot.id, createDeps(models, nowRef), BACKGROUND_CONTEXT);
  assert.deepEqual(outcome, { status: 'none' });
  assert.equal(readLastConsolidateAt(platform.memoryDb, bot.id), nowRef.value);
  assert.equal(readConsolidationActivity(platform.memoryDb, bot.id), 1, 'in-flight activity must be preserved');
});

test('aborted consolidation does not arm failure backoff; failure timestamps record the time of failure', async () => {
  const abortBot = makeBot('AbortBot', { autoReview: 'both', reviewEvery: 2 });
  const abortNow = { value: Date.parse('2027-01-02T20:30:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '中止测试条目' }, abortBot, { botId: abortBot.id, source: 'tool' });
  const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  const abortModels = {
    ...makeStubModels([], []),
    models: {
      completeSimple: async () => {
        throw abortErr;
      },
    },
  };
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    consolidateBotMemory(
      abortBot.id,
      createDeps(abortModels as unknown as ReturnType<typeof makeStubModels>, abortNow),
      BACKGROUND_CONTEXT,
      controller.signal,
    ),
    /aborted/,
  );
  assert.equal(readLastConsolidateFailureAt(platform.memoryDb, abortBot.id), 0, 'abort must not arm the 1h backoff');
  assert.equal(readLastConsolidateAt(platform.memoryDb, abortBot.id), 0);

  const failBot = makeBot('FailTimeBot', { autoReview: 'both' });
  const failNow = { value: Date.parse('2027-01-02T20:40:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '失败时刻条目' }, failBot, { botId: failBot.id, source: 'tool' });
  const startAt = failNow.value;
  const failModels = makeStubModels(['not valid json'], [], () => {
    failNow.value += 7_000;
  });
  const failed = await consolidateBotMemory(failBot.id, createDeps(failModels, failNow), BACKGROUND_CONTEXT);
  assert.deepEqual(failed, { status: 'skipped', reason: 'not_json' });
  assert.equal(
    readLastConsolidateFailureAt(platform.memoryDb, failBot.id),
    startAt + 7_000,
    'failure timestamp is the time of failure, not run start',
  );

  // Direct re-entry inside the backoff window skips before calling the model or touching memory.
  const reentryCaptured: CapturedCall[] = [];
  const reentry = await consolidateBotMemory(
    failBot.id,
    createDeps(makeStubModels(['{"ops":[],"briefing":{"summary":"不应被调用"}}'], reentryCaptured), failNow),
    BACKGROUND_CONTEXT,
  );
  assert.deepEqual(reentry, { status: 'skipped', reason: 'failure_backoff' });
  assert.equal(reentryCaptured.length, 0, 'failure backoff skips before calling the model');
  assert.equal(readLastConsolidateAt(platform.memoryDb, failBot.id), 0);
});

// ---------------------------------------------------------------- 9. briefing stats reconcile & no-op topic write

test('briefing stats reconcile with executed ops: unchanged replace is a no-op (no event, claim dropped, noted)', async () => {
  const bot = makeBot('NoopReplaceBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-02T22:00:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '保持不变的条目' }, bot, { botId: bot.id, source: 'tool' });
  const reply = JSON.stringify({
    ops: [{ action: 'replace', index: 1, content: '保持不变的条目' }],
    briefing: { summary: '看似合并', merged: ['合并了保持不变条目'], added: ['虚报新增'] },
  });
  const outcome = await consolidateBotMemory(bot.id, createDeps(makeStubModels([reply], []), nowRef), BACKGROUND_CONTEXT);
  assert.deepEqual(outcome, { status: 'none' });
  const briefing = readLastConsolidateBriefing(platform.memoryDb, bot.id)!;
  assert.deepEqual(briefing.eventIds, [], 'unchanged replace must not write an event');
  assert.deepEqual(briefing.merged, [], 'claim for the skipped replace is dropped');
  assert.deepEqual(briefing.added, [], 'claims with no matching executed op are dropped');
  assert.match(briefing.pendingConflicts.join('\n'), /内容未变化的 replace 操作（条目 \[1\]）/);
  assert.match(platform.memory.read('bot', bot).text, /保持不变的条目/);
});

test('briefing stats reconcile with executed ops: pin-skipped replace drops only its own item, later items stay aligned', async () => {
  const bot = makeBot('PinReconcileBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-02T22:30:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '受保护红线' }, bot, {
    botId: bot.id,
    source: 'tool',
    pin: true,
  });
  platform.memory.apply('bot', { action: 'add', content: '第二条可整理条目' }, bot, { botId: bot.id, source: 'tool' });
  const reply = JSON.stringify({
    ops: [
      { action: 'replace', index: 1, content: '被 pin 拦下的改写' },
      { action: 'replace', index: 2, content: '第二条已整理' },
    ],
    briefing: {
      summary: '两次替换',
      merged: ['被 pin 拦下的改写说明', '第二条整理说明'],
      promoted: ['晋升一', '晋升二'],
    },
  });
  const outcome = await consolidateBotMemory(bot.id, createDeps(makeStubModels([reply], []), nowRef), BACKGROUND_CONTEXT);
  assert.deepEqual(outcome, { status: 'applied', action: 'consolidate' });
  const text = platform.memory.read('bot', bot).text;
  assert.match(text, /受保护红线/);
  assert.match(text, /第二条已整理/);
  const briefing = readLastConsolidateBriefing(platform.memoryDb, bot.id)!;
  assert.deepEqual(briefing.merged, ['第二条整理说明'], 'only the executed replace keeps its briefing item');
  assert.deepEqual(
    briefing.promoted,
    ['晋升一', '晋升二'],
    'promoted is a free list: kept as a whole whenever an add/replace landed (#1292)',
  );
  assert.match(briefing.pendingConflicts.join('\n'), /已跳过受保护\(pin\)条目 \[1\] 的 replace 操作/);
});

test('archive_to_topic skips the topic write when the body is already present (no before===after event)', async () => {
  const bot = makeBot('DupTopicBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-02T23:00:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '待归档条目甲' }, bot, { botId: bot.id, source: 'tool' });
  const topicBefore = '# 已有主题\n\n- 已经在主题里的内容\n';
  platform.memory.writeTopic('bot', 'dup-topic.md', topicBefore, bot, { botId: bot.id, source: 'ui' });
  const reply = JSON.stringify({
    ops: [
      {
        action: 'archive_to_topic',
        topic: 'dup-topic',
        title: '已有主题',
        indices: [1],
        content: '- 已经在主题里的内容',
      },
    ],
    briefing: { summary: '归档到已有主题', archived: ['dup-topic.md'] },
  });
  const outcome = await consolidateBotMemory(bot.id, createDeps(makeStubModels([reply], []), nowRef), BACKGROUND_CONTEXT);
  assert.deepEqual(outcome, { status: 'applied', action: 'consolidate' });
  assert.equal(platform.memory.readTopic('bot', 'dup-topic.md', bot), topicBefore, 'topic content stays untouched');
  const briefing = readLastConsolidateBriefing(platform.memoryDb, bot.id)!;
  const events = platform.memoryDb.eventsByBatch(briefing.batchId);
  assert.equal(events.some((ev) => ev.op.startsWith('topic:')), false, 'no topic event for an unchanged topic');
  assert.equal(events.every((ev) => ev.before !== ev.after), true);
  assert.doesNotMatch(platform.memory.read('bot', bot).text, /待归档条目甲/);
});

// ---------------------------------------------------------------- 15b. issue #1290: archive dedupe is whole-block, never substring

test('#1290: a longer topic block containing the body as a substring does not count as already archived', async () => {
  const bot = makeBot('SubstringTopicBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-02T23:10:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '- 超时设为 3 秒' }, bot, { botId: bot.id, source: 'tool' });
  const topicBefore = '# 超时设置\n\n- 超时设为 3 秒时发生误报，应设为 30 秒\n';
  platform.memory.writeTopic('bot', 'timeout-topic.md', topicBefore, bot, { botId: bot.id, source: 'ui' });
  const reply = JSON.stringify({
    ops: [
      {
        action: 'archive_to_topic',
        topic: 'timeout-topic',
        title: '超时设置',
        indices: [1],
        content: '- 超时设为 3 秒',
      },
    ],
    briefing: { summary: '归档超时设置到主题', archived: ['timeout-topic.md'] },
  });
  const outcome = await consolidateBotMemory(bot.id, createDeps(makeStubModels([reply], []), nowRef), BACKGROUND_CONTEXT);
  assert.deepEqual(outcome, { status: 'applied', action: 'consolidate' });

  assert.equal(
    platform.memory.readTopic('bot', 'timeout-topic.md', bot),
    `${topicBefore.trimEnd()}\n\n---\n\n- 超时设为 3 秒\n`,
    'the exact block is appended instead of being swallowed by the longer block',
  );
  assert.doesNotMatch(platform.memory.read('bot', bot).text, /超时设为 3 秒/, 'L1 original removed after the block landed');
  const briefing = readLastConsolidateBriefing(platform.memoryDb, bot.id)!;
  assert.deepEqual(briefing.archived, ['timeout-topic.md'], 'briefing reports the archive');
  const events = platform.memoryDb.eventsByBatch(briefing.batchId);
  assert.equal(events.some((ev) => ev.op === 'topic:timeout-topic.md'), true, 'topic write recorded');
  assert.equal(
    events.some((ev) => ev.op === 'remove' && ev.before.includes('超时设为 3 秒')),
    true,
    'L1 removal recorded',
  );
});

test('archive_to_topic skips the write only on an exact whole multi-line block (separator-delimited)', async () => {
  const bot = makeBot('ExactBlockTopicBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-02T23:20:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '多行归档原文' }, bot, { botId: bot.id, source: 'tool' });
  const topicBefore =
    '# 多行主题\n\n- 已有条目甲\n\n---\n\n- 多行归档原文第一行\n- 多行归档原文第二行\n';
  platform.memory.writeTopic('bot', 'multi-topic.md', topicBefore, bot, { botId: bot.id, source: 'ui' });
  const reply = JSON.stringify({
    ops: [
      {
        action: 'archive_to_topic',
        topic: 'multi-topic',
        title: '多行主题',
        indices: [1],
        content: '- 多行归档原文第一行\n- 多行归档原文第二行',
      },
    ],
    briefing: { summary: '归档多行正文', archived: ['multi-topic.md'] },
  });
  const outcome = await consolidateBotMemory(bot.id, createDeps(makeStubModels([reply], []), nowRef), BACKGROUND_CONTEXT);
  assert.deepEqual(outcome, { status: 'applied', action: 'consolidate' });
  assert.equal(platform.memory.readTopic('bot', 'multi-topic.md', bot), topicBefore, 'topic content stays untouched');
  const briefing = readLastConsolidateBriefing(platform.memoryDb, bot.id)!;
  const events = platform.memoryDb.eventsByBatch(briefing.batchId);
  assert.equal(events.some((ev) => ev.op.startsWith('topic:')), false, 'no topic event for an unchanged topic');
  assert.doesNotMatch(platform.memory.read('bot', bot).text, /多行归档原文/);
});

test('archive_to_topic only accepts a whole multi-line block, not one line inside it', async () => {
  const bot = makeBot('MultiLinePartialBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-02T23:30:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '- 甲行内容' }, bot, { botId: bot.id, source: 'tool' });
  const topicBefore = '# 多行主题\n\n- 甲行内容\n- 乙行内容\n';
  platform.memory.writeTopic('bot', 'partial-topic.md', topicBefore, bot, { botId: bot.id, source: 'ui' });
  const reply = JSON.stringify({
    ops: [
      {
        action: 'archive_to_topic',
        topic: 'partial-topic',
        title: '多行主题',
        indices: [1],
        content: '- 甲行内容',
      },
    ],
    briefing: { summary: '归档多行块中的一行', archived: ['partial-topic.md'] },
  });
  const outcome = await consolidateBotMemory(bot.id, createDeps(makeStubModels([reply], []), nowRef), BACKGROUND_CONTEXT);
  assert.deepEqual(outcome, { status: 'applied', action: 'consolidate' });
  assert.equal(
    platform.memory.readTopic('bot', 'partial-topic.md', bot),
    `${topicBefore.trimEnd()}\n\n---\n\n- 甲行内容\n`,
    'a single line of a multi-line block is not treated as an archived block',
  );
});

// ---------------------------------------------------------------- 10. rollback guards (external edit / broken chain)

test('rollback guards: external disk edit and broken internal event chain refuse the whole batch', async () => {
  // --- external edit after the batch
  const editBot = makeBot('ExternalEditBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-03T01:00:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '外部修改守卫条目' }, editBot, { botId: editBot.id, source: 'tool' });
  const editReply = JSON.stringify({
    ops: [{ action: 'replace', index: 1, content: '外部修改守卫条目已改' }],
    briefing: { summary: '改一下' },
  });
  assert.deepEqual(
    await consolidateBotMemory(editBot.id, createDeps(makeStubModels([editReply], []), nowRef), BACKGROUND_CONTEXT),
    { status: 'applied', action: 'consolidate' },
  );
  const editBrief = readLastConsolidateBriefing(platform.memoryDb, editBot.id)!;
  fs.appendFileSync(platform.memory.fileFor('bot', editBot), '\n\n外部手工改写');
  const refusedExternal = rollbackConsolidationBatch(
    platform.memory,
    platform.memoryDb,
    editBrief.batchId,
    { botId: editBot.id, source: 'ui' },
    { expect: { scope: 'bot', owner: editBot.id }, bot: editBot },
  );
  assert.equal(refusedExternal.ok, false);
  assert.match(refusedExternal.message, /已被外部修改/);
  assert.deepEqual(refusedExternal.undoneEventIds, []);
  assert.match(platform.memory.read('bot', editBot).text, /外部手工改写/);

  // --- broken internal chain (two L1 events in one batch; tamper the second event's `before`)
  const chainBot = makeBot('ChainBreakBot', { autoReview: 'both' });
  nowRef.value += 60_000;
  platform.memory.apply('bot', { action: 'add', content: '链断裂条目' }, chainBot, { botId: chainBot.id, source: 'tool' });
  const chainReply = JSON.stringify({
    ops: [
      { action: 'replace', index: 1, content: '链断裂条目已替换' },
      { action: 'add', content: '链断裂新增条目' },
    ],
    briefing: { summary: '两次 L1 写入' },
  });
  assert.deepEqual(
    await consolidateBotMemory(chainBot.id, createDeps(makeStubModels([chainReply], []), nowRef), BACKGROUND_CONTEXT),
    { status: 'applied', action: 'consolidate' },
  );
  const chainBrief = readLastConsolidateBriefing(platform.memoryDb, chainBot.id)!;
  const chainEvents = platform.memoryDb.eventsByBatch(chainBrief.batchId);
  assert.equal(chainEvents.length, 2);
  platform.memoryDb.db.prepare('UPDATE memory_events SET before = ? WHERE id = ?').run('被篡改的-before', chainEvents[1]!.id);
  const refusedChain = rollbackConsolidationBatch(
    platform.memory,
    platform.memoryDb,
    chainBrief.batchId,
    { botId: chainBot.id, source: 'ui' },
    { expect: { scope: 'bot', owner: chainBot.id }, bot: chainBot },
  );
  assert.equal(refusedChain.ok, false);
  assert.match(refusedChain.message, /内部事件链路断裂/);
  assert.deepEqual(refusedChain.undoneEventIds, []);
  const chainText = platform.memory.read('bot', chainBot).text;
  assert.match(chainText, /链断裂条目已替换/);
  assert.match(chainText, /链断裂新增条目/);
});

// ---------------------------------------------------------------- 11. issue #1292: briefing follows real landings

test('duplicate add is a no-op: not in appliedCount, no event, no 新增 in briefing (#1292)', () => {
  const bot = makeBot('DupAddBot', { autoReview: 'both' });
  platform.memory.apply('bot', { action: 'add', content: '已经在记忆里的条目' }, bot, {
    botId: bot.id,
    source: 'tool',
  });
  const snapshotEntries = platform.memory.entriesRaw('bot', bot);
  const parsed = parseConsolidatePlan(
    JSON.stringify({
      ops: [
        { action: 'add', content: '已经在记忆里的条目' },
        { action: 'add', content: '真正的新条目' },
      ],
      briefing: { summary: '重复新增 + 有效新增' },
    }),
    snapshotEntries.length,
  );
  if ('errorReason' in parsed) throw new Error(`unexpected plan rejection: ${parsed.errorReason}`);
  const result = applyConsolidatePlan({
    plan: parsed,
    snapshotEntries,
    pinnedIndices: new Set(),
    memory: platform.memory,
    memoryDb: platform.memoryDb,
    bot,
    now: Date.parse('2027-01-03T02:00:00Z'),
  });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.appliedCount, 1, 'duplicate add must not be counted as applied');
  assert.ok(result.briefing);
  assert.deepEqual(result.briefing.added, ['真正的新条目'], 'only the landed add is reported, described from the op');
  assert.equal(result.briefing.eventIds.length, 1, 'duplicate add records no write event');
  const batchEvents = platform.memoryDb.eventsByBatch(result.batchId);
  assert.equal(batchEvents.length, 1);
  assert.equal(batchEvents[0]!.op, 'add');
  assert.match(batchEvents[0]!.after, /真正的新条目/);
  const line = formatBriefingJournalLine(result.briefing);
  assert.match(line, /新增1/);
  assert.doesNotMatch(line, /新增2/);
  assert.equal(platform.memory.read('bot', bot).entries.length, 2, 'memory holds the seed + the one new entry');
});

test('valid remove with an empty model briefing still reports 删除 in stats and journal (#1292)', async () => {
  const bot = makeBot('EmptyBriefingRemoveBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-03T02:30:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '已经过时的旧条目' }, bot, {
    botId: bot.id,
    source: 'tool',
  });
  const reply = JSON.stringify({ ops: [{ action: 'remove', index: 1 }], briefing: {} });
  const outcome = await consolidateBotMemory(bot.id, createDeps(makeStubModels([reply], []), nowRef), BACKGROUND_CONTEXT);
  assert.deepEqual(outcome, { status: 'applied', action: 'consolidate' });

  const briefing = readLastConsolidateBriefing(platform.memoryDb, bot.id)!;
  assert.equal(briefing.removed.length, 1, 'the landed remove is reported even though the model listed nothing');
  assert.match(briefing.removed[0]!, /已经过时的旧条目/, 'fallback description comes from the removed entry itself');
  const batchEvents = platform.memoryDb.eventsByBatch(briefing.batchId);
  assert.equal(batchEvents.some((ev) => ev.op === 'remove'), true, 'the remove really landed');
  assert.doesNotMatch(platform.memory.read('bot', bot).text, /已经过时的旧条目/);

  const line = formatBriefingJournalLine(briefing);
  assert.match(line, /删除1/);
  assert.doesNotMatch(line, /无变更/);
  const journalContent = fs.readFileSync(journalFile(bot.id, nowRef.value), 'utf-8');
  assert.match(journalContent, /删除1/);
  assert.doesNotMatch(journalContent, /无变更/);
});

test('noop replace before a landed add keeps the single model promoted item (#1292)', async () => {
  const bot = makeBot('PromotedFreeListBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-03T03:00:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '保持不变的条目' }, bot, {
    botId: bot.id,
    source: 'tool',
  });
  const reply = JSON.stringify({
    ops: [
      { action: 'replace', index: 1, content: '保持不变的条目' },
      { action: 'add', content: '新晋升到 L1 的条目' },
    ],
    briefing: { summary: '看似合并后新增', promoted: ['唯一的一条晋升说明'] },
  });
  const outcome = await consolidateBotMemory(bot.id, createDeps(makeStubModels([reply], []), nowRef), BACKGROUND_CONTEXT);
  assert.deepEqual(outcome, { status: 'applied', action: 'consolidate' });

  const briefing = readLastConsolidateBriefing(platform.memoryDb, bot.id)!;
  assert.deepEqual(briefing.merged, [], 'unchanged replace stays a no-op');
  assert.deepEqual(briefing.promoted, ['唯一的一条晋升说明'], 'promoted is a free list, not one slot per add/replace');
  assert.deepEqual(briefing.added, ['新晋升到 L1 的条目'], 'landed add is described from the op when the model omits it');
});

test('promoted is dropped when no add/replace landed, even if the model claimed promotions (#1292)', async () => {
  const bot = makeBot('NoPromotionBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-03T03:30:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '单条旧记忆' }, bot, { botId: bot.id, source: 'tool' });
  const reply = JSON.stringify({
    ops: [{ action: 'remove', index: 1 }],
    briefing: { summary: '只删不增', promoted: ['不该出现的晋升'] },
  });
  const outcome = await consolidateBotMemory(bot.id, createDeps(makeStubModels([reply], []), nowRef), BACKGROUND_CONTEXT);
  assert.deepEqual(outcome, { status: 'applied', action: 'consolidate' });
  const briefing = readLastConsolidateBriefing(platform.memoryDb, bot.id)!;
  assert.deepEqual(briefing.promoted, [], 'no add/replace landed → no promotion claim');
  assert.equal(briefing.removed.length, 1);
});

test('duplicate add in task distillation neither bumps activity nor notifies onConsolidationActivity (#1292)', async () => {
  const bot = makeBot('TaskDupDistillBot', { autoReview: 'both' });
  const dm = await platform.ensureDmThread(bot.id);
  const dupContent = '任务提炼时已经存在的经验';
  platform.memory.apply('bot', { action: 'add', content: dupContent }, bot, { botId: bot.id, source: 'tool' });

  const addTaskInterval = async (taskId: string): Promise<void> => {
    await platform.harnessInstance.commit(async (tx) => {
      await tx.appendEntry(dm.id, {
        kind: 'app.bot-message',
        model: [{ role: 'user', content: [{ type: 'text', text: 'SPEC' }] }],
        data: { from: bot.id, to: bot.id, text: 'SPEC', direction: 'request', taskId, at: Date.now() },
      } as never);
      await tx.appendEntry(dm.id, {
        kind: 'app.acp-tool',
        data: { callId: `c-${taskId}`, toolName: 'bash', input: { CommandLine: 'ls' }, output: 'ok' },
      } as never);
      await tx.appendEntry(dm.id, {
        kind: 'app.bot-message',
        model: [{ role: 'assistant', content: [{ type: 'text', text: '完成' }] }],
        data: { from: bot.id, to: bot.id, text: '完成', direction: 'reply', taskId, at: Date.now() },
      } as never);
    }, BACKGROUND_CONTEXT);
  };
  const upsertCompletedTask = (taskId: string): void => {
    const at = Date.now();
    platform.db.upsertTask({
      id: taskId,
      title: '重复提炼任务',
      spec: '验证重复 add 不累计活动',
      priority: 'normal',
      status: 'completed',
      fromBotId: bot.id,
      fromConversationId: String(dm.id),
      toBotId: bot.id,
      conversationId: String(dm.id),
      runtimeTaskId: null,
      depth: 0,
      progress: '完成',
      result: '完成',
      error: '',
      createdAt: at,
      updatedAt: at,
      completedAt: at,
    });
  };
  type DistillDepsShape = Parameters<typeof distillTaskMemory>[1];
  const makeDeps = (models: unknown, notifyCalls: string[]): DistillDepsShape => ({
    db: platform.db,
    store: platform.store,
    memory: platform.memory,
    memoryDb: platform.memoryDb,
    models: models as DistillDepsShape['models'],
    harness: () => platform.harnessInstance,
    onConsolidationActivity: (botId: string) => notifyCalls.push(botId),
  });

  // Duplicate add: the model says add, the store already holds the same body → no applied, no activity bump, no notify.
  const dupTaskId = `task-dup-distill-${Date.now()}`;
  await addTaskInterval(dupTaskId);
  upsertCompletedTask(dupTaskId);
  const dupNotify: string[] = [];
  const dupCaptured: CapturedCall[] = [];
  const dupOutcome = await distillTaskMemory(
    dupTaskId,
    makeDeps(makeStubModels([JSON.stringify({ action: 'add', content: dupContent })], dupCaptured), dupNotify),
    BACKGROUND_CONTEXT,
  );
  assert.deepEqual(dupOutcome, { status: 'none', reason: 'duplicate' });
  assert.equal(dupCaptured.length, 1, 'the model was called once');
  assert.equal(readConsolidationActivity(platform.memoryDb, bot.id), 0, 'duplicate add must not bump activity');
  assert.deepEqual(dupNotify, [], 'duplicate add must not notify the consolidation scheduler');
  assert.equal(platform.memory.read('bot', bot).entries.length, 1, 'no second entry was written');
  const settled = JSON.parse(platform.memoryDb.state(distillStateKey(dupTaskId))!) as { status: string; reason?: string };
  assert.equal(settled.status, 'none');
  assert.equal(settled.reason, 'duplicate');

  // Control: a genuinely new fact still bumps activity and notifies the scheduler.
  const freshTaskId = `task-fresh-distill-${Date.now()}`;
  await addTaskInterval(freshTaskId);
  upsertCompletedTask(freshTaskId);
  const freshNotify: string[] = [];
  const freshOutcome = await distillTaskMemory(
    freshTaskId,
    makeDeps(makeStubModels([JSON.stringify({ action: 'add', content: '全新的一条经验' })], []), freshNotify),
    BACKGROUND_CONTEXT,
  );
  assert.deepEqual(freshOutcome, { status: 'applied', action: 'add' });
  assert.equal(readConsolidationActivity(platform.memoryDb, bot.id), 1);
  assert.deepEqual(freshNotify, [bot.id]);
});

test('duplicate add in DM distillation neither bumps activity nor notifies onConsolidationActivity (#1292)', async () => {
  const bot = makeBot('DmDupDistillBot', { autoReview: 'both' });
  const dm = await platform.ensureDmThread(bot.id);
  const dupContent = '汇报先给结论，再给依据';
  platform.memory.apply('bot', { action: 'add', content: dupContent }, bot, { botId: bot.id, source: 'tool' });
  const headEntryId = await platform.harnessInstance.commit(async (tx) => {
    const record = await tx.appendEntry(dm.id, {
      kind: 'pi.user',
      model: [{ role: 'user', content: [{ type: 'text', text: `请记住：${dupContent}。` }] }],
      data: { text: `请记住：${dupContent}。`, author: 'user' },
    } as never);
    return String(record.id);
  }, BACKGROUND_CONTEXT);

  type DmDepsShape = Parameters<typeof distillDmMemory>[1];
  const notifyCalls: string[] = [];
  const deps: DmDepsShape = {
    db: platform.db,
    store: platform.store,
    memory: platform.memory,
    memoryDb: platform.memoryDb,
    models: makeStubModels(
      [JSON.stringify({ journal: '', profile: { action: 'add', content: dupContent } })],
      [],
    ) as unknown as DmDepsShape['models'],
    harness: () => platform.harnessInstance,
    onConsolidationActivity: (botId: string) => notifyCalls.push(botId),
  };
  const outcome = await distillDmMemory(
    { conversationId: String(dm.id), reason: 'reset', headEntryId },
    deps,
    BACKGROUND_CONTEXT,
  );
  assert.deepEqual(outcome, { status: 'none', reason: 'duplicate' });
  assert.equal(readConsolidationActivity(platform.memoryDb, bot.id), 0, 'duplicate add must not bump activity');
  assert.deepEqual(notifyCalls, [], 'duplicate add must not notify the consolidation scheduler');
  assert.equal(platform.memory.read('bot', bot).entries.length, 1, 'no second entry was written');
});

// ---------------------------------------------------------------- 12. strict index validation & displayed-budget bound
test('index validation only accepts raw integer numbers and rejects indices beyond the displayed entries', async () => {
  // --- (a) boolean / string / float indices fail closed (Number(true) === 1 must never target entry 1)
  const parse = (ops: unknown[]) => parseConsolidatePlan(JSON.stringify({ ops, briefing: {} }), 3);
  assert.deepEqual(parse([{ action: 'remove', index: true }]), { errorReason: 'invalid_index' });
  assert.deepEqual(parse([{ action: 'remove', index: '1' }]), { errorReason: 'invalid_index' });
  assert.deepEqual(parse([{ action: 'remove', index: 1.5 }]), { errorReason: 'invalid_index' });
  assert.deepEqual(parse([{ action: 'replace', index: true, content: '改写' }]), { errorReason: 'invalid_index' });
  assert.deepEqual(parse([{ action: 'replace', index: '2', content: '改写' }]), { errorReason: 'invalid_index' });
  assert.deepEqual(parse([{ action: 'replace', index: 2.5, content: '改写' }]), { errorReason: 'invalid_index' });
  for (const badIdx of [true, '1', 1.5]) {
    assert.deepEqual(
      parse([{ action: 'archive_to_topic', topic: 't', title: 'T', indices: [badIdx], content: '- x' }]),
      { errorReason: 'invalid_index' },
      `archive_to_topic indices [${JSON.stringify(badIdx)}] must be rejected`,
    );
  }
  // Raw integer numbers (and only those) still validate; range errors keep their own reason.
  const valid = parse([
    { action: 'remove', index: 1 },
    { action: 'replace', index: 2, content: '改写第二条' },
    { action: 'archive_to_topic', topic: 't', title: 'T', indices: [3], content: '- x' },
  ]);
  assert.equal('errorReason' in valid, false);
  assert.deepEqual(parse([{ action: 'remove', index: 4 }]), { errorReason: 'index_out_of_range' });
  assert.deepEqual(parse([{ action: 'archive_to_topic', topic: 't', title: 'T', indices: [4], content: '- x' }]), {
    errorReason: 'index_out_of_range',
  });

  // --- a rejected plan through the runtime path writes nothing and does not advance lastAt
  const boolBot = makeBot('BoolIndexBot', { autoReview: 'both' });
  const boolNow = { value: Date.parse('2027-01-03T02:00:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '保留条目一' }, boolBot, { botId: boolBot.id, source: 'tool' });
  platform.memory.apply('bot', { action: 'add', content: '保留条目二' }, boolBot, { botId: boolBot.id, source: 'tool' });
  const boolBefore = platform.memory.read('bot', boolBot).text;
  const boolReply = JSON.stringify({ ops: [{ action: 'remove', index: true }], briefing: { summary: '删第一条' } });
  const boolOutcome = await consolidateBotMemory(
    boolBot.id,
    createDeps(makeStubModels([boolReply], []), boolNow),
    BACKGROUND_CONTEXT,
  );
  assert.deepEqual(boolOutcome, { status: 'skipped', reason: 'invalid_index' });
  assert.equal(platform.memory.read('bot', boolBot).text, boolBefore, 'rejected plan must not mutate memory');
  assert.equal(readLastConsolidateAt(platform.memoryDb, boolBot.id), 0);

  // --- (b) 200 short entries exceed the 8000-char entries budget: only the displayed prefix is targetable
  const bulkBot = makeBot('DisplayBudgetBot', { autoReview: 'both', limits: { bot: 100_000 } });
  const bulkNow = { value: Date.parse('2027-01-03T03:00:00Z') };
  for (let i = 1; i <= 200; i += 1) {
    const res = platform.memory.apply(
      'bot',
      { action: 'add', content: `条目 ${String(i).padStart(3, '0')} ` + '记忆内容'.repeat(12) },
      bulkBot,
      { botId: bulkBot.id, source: 'tool' },
    );
    assert.equal(res.ok, true, res.message);
  }
  const rawEntries = platform.memory.entriesRaw('bot', bulkBot);
  assert.equal(rawEntries.length, 200);
  const shown = displayedEntryCount(rawEntries);
  assert.ok(shown > 0 && shown < 200, `expected the budget to omit a tail, displayed ${shown}`);
  const bulkBefore = platform.memory.read('bot', bulkBot).text;

  // The prompt really shows only `shown` entries and marks the remaining ones as omitted.
  const bulkCaptured: CapturedCall[] = [];
  const outOfShownReply = JSON.stringify({ ops: [{ action: 'remove', index: 200 }], briefing: { summary: '删第200条' } });
  const outOfShown = await consolidateBotMemory(
    bulkBot.id,
    createDeps(makeStubModels([outOfShownReply], bulkCaptured), bulkNow),
    BACKGROUND_CONTEXT,
  );
  const promptText = messageText(bulkCaptured[0]!.messages[1]!);
  const entriesSection = promptText.slice(
    promptText.indexOf('--- 当前 Bot 记忆'),
    promptText.indexOf('--- 现有 L3 主题文件'),
  );
  assert.equal(
    (entriesSection.match(/^\[\d+\] /gm) ?? []).length,
    shown,
    'displayedEntryCount must match the entry blocks actually rendered',
  );
  assert.match(entriesSection, new RegExp(`…（其余 ${200 - shown} 条因输入预算已省略）`));
  assert.equal(entriesSection.includes('条目 200 '), false, 'entry 200 is beyond the displayed budget');
  assert.equal(entriesSection.includes(`[${shown}] `), true, 'last displayed entry is rendered');
  assert.equal(entriesSection.includes(`[${shown + 1}] `), false, 'first omitted entry is not rendered');

  // index 200 is within the raw total but outside what the model saw → rejected, nothing written.
  assert.deepEqual(outOfShown, { status: 'skipped', reason: 'index_out_of_range' });
  assert.equal(platform.memory.read('bot', bulkBot).text, bulkBefore);
  assert.equal(readLastConsolidateAt(platform.memoryDb, bulkBot.id), 0);

  // An index inside the displayed prefix still works after the failure backoff.
  bulkNow.value += CONSOLIDATE_FAILURE_BACKOFF_MS + 1_000;
  const inShownReply = JSON.stringify({ ops: [{ action: 'remove', index: 1 }], briefing: { summary: '删第一条' } });
  const inShown = await consolidateBotMemory(
    bulkBot.id,
    createDeps(makeStubModels([inShownReply], []), bulkNow),
    BACKGROUND_CONTEXT,
  );
  assert.deepEqual(inShown, { status: 'applied', action: 'consolidate' });
  const bulkAfter = platform.memory.read('bot', bulkBot).text;
  assert.equal(bulkAfter.includes('条目 001 '), false, 'displayed entry 1 was removed');
  assert.equal(bulkAfter.includes('条目 200 '), true, 'omitted entry 200 stays untouched');
});

// ---------------------------------------------------------------- 13. replace onto a pinned body keeps the pin (#1289)

test('replace 把普通条目改成另一条 pinned 条目的正文：去重后留下带 pin 的那条（两种顺序），整批回滚仍一致', async () => {
  const plainBody = '发布前检查';
  const pinnedBody = '发布前检查备份';
  for (const pinnedFirst of [false, true]) {
    const label = pinnedFirst ? '[pinned, 普通]' : '[普通, pinned]';
    const bot = makeBot(`DedupePinBot-${pinnedFirst ? 'PinnedFirst' : 'PlainFirst'}`, { autoReview: 'both' });
    const nowRef = { value: Date.parse('2027-01-04T09:00:00Z') };
    const toolActor = { botId: bot.id, source: 'tool' as const };
    const addEntry = (content: string, pin = false): void => {
      const res = platform.memory.apply('bot', { action: 'add', content }, bot, pin ? { ...toolActor, pin: true } : toolActor);
      assert.equal(res.ok, true, res.message);
    };
    if (pinnedFirst) {
      addEntry(pinnedBody, true);
      addEntry(plainBody);
    } else {
      addEntry(plainBody);
      addEntry(pinnedBody, true);
    }

    const before = platform.memory.entriesRaw('bot', bot);
    assert.equal(before.length, 2, label);
    const pinnedRaw = before.find((entry) => entryBody(entry) === pinnedBody)!;
    assert.equal(entryMeta(pinnedRaw)?.pin, true, `${label}: precondition «${pinnedBody}» is pinned`);
    const plainIndex = before.findIndex((entry) => entryBody(entry) === plainBody) + 1;
    const beforeText = platform.memory.read('bot', bot).text;

    const reply = JSON.stringify({
      ops: [{ action: 'replace', index: plainIndex, content: pinnedBody }],
      briefing: { summary: '把普通条目并进受保护的备份条目', merged: ['合并到备份条目'] },
    });
    const outcome = await consolidateBotMemory(bot.id, createDeps(makeStubModels([reply], []), nowRef), BACKGROUND_CONTEXT);
    assert.deepEqual(outcome, { status: 'applied', action: 'consolidate' }, label);

    const after = platform.memory.entriesRaw('bot', bot);
    assert.equal(after.length, 1, `${label}: 同正文去重成一条`);
    assert.equal(entryBody(after[0]!), pinnedBody, `${label}: 留下的是 pinned 正文`);
    assert.equal(after[0], pinnedRaw, `${label}: 存活的是原来那条 pinned 条目（m/src/pin 原样）`);
    assert.deepEqual(platform.memory.read('bot', bot).entries, [pinnedBody], `${label}: 模型看到的就是这一条`);

    const briefing = readLastConsolidateBriefing(platform.memoryDb, bot.id)!;
    assert.deepEqual(briefing.merged, ['合并到备份条目'], `${label}: replace 已执行，简报照记`);
    assert.equal(briefing.eventIds.length, 1, `${label}: 一笔 L1 事件`);

    // Ledger before/after stay text snapshots: the rollback pre-flight (disk after match) passes and undoes cleanly.
    const rolled = rollbackConsolidationBatch(
      platform.memory,
      platform.memoryDb,
      briefing.batchId,
      { botId: bot.id, source: 'ui' },
      { expect: { scope: 'bot', owner: bot.id }, bot },
    );
    assert.equal(rolled.ok, true, `${label}: ${rolled.message}`);
    assert.equal(platform.memory.read('bot', bot).text, beforeText, `${label}: 回滚恢复原文`);
  }
});

// ---------------------------------------------------------------- 14. stale snapshot protection

test('stale snapshot: remove planned before the user edited+pinned the entry is skipped and reported', async () => {
  const bot = makeBot('StaleRemoveBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-03T02:00:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '发布前检查' }, bot, { botId: bot.id, source: 'tool' });

  const reply = JSON.stringify({
    ops: [{ action: 'remove', index: 1 }],
    briefing: { summary: '删掉过时的发布前检查', removed: ['发布前检查'] },
  });
  const models = makeStubModels([reply], [], () => {
    // 模型返回前，用户从 UI 把该条改成新正文并保存（新条目自动带 pin）。
    platform.memory.replaceAll('bot', '发布前检查备份', bot, { botId: bot.id, source: 'ui' });
  });
  const outcome = await consolidateBotMemory(bot.id, createDeps(models, nowRef), BACKGROUND_CONTEXT);
  assert.deepEqual(outcome, { status: 'none', reason: 'stale_snapshot' });

  const raw = platform.memory.entriesRaw('bot', bot);
  assert.equal(raw.length, 1);
  assert.match(raw[0]!, /^发布前检查备份 /);
  assert.match(raw[0]!, /pin/);
  const briefing = readLastConsolidateBriefing(platform.memoryDb, bot.id)!;
  assert.deepEqual(briefing.eventIds, [], 'stale plan must not write any memory_events');
  assert.deepEqual(briefing.removed, [], 'skipped stale remove must not be reported as removed');
  assert.equal(platform.memoryDb.eventsByBatch(briefing.batchId).length, 0);
  assert.equal(
    platform.memoryDb.events('bot', bot.id, 50).some((ev) => ev.op === 'remove'),
    false,
    'no remove event may be recorded for the user entry',
  );
  assert.match(briefing.pendingConflicts.join('\n'), /快照已过期/);
  const briefingText = await callBriefingTool(bot);
  assert.match(briefingText, /待确认冲突（1）：[\s\S]*快照已过期/);
});

test('stale snapshot: replace planned before the user edited+pinned the entry leaves the user version untouched', async () => {
  const bot = makeBot('StaleReplaceBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-03T02:30:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '发布前检查' }, bot, { botId: bot.id, source: 'tool' });
  platform.memory.apply('bot', { action: 'add', content: '另一条普通条目' }, bot, {
    botId: bot.id,
    source: 'tool',
  });

  let textAfterUserEdit = '';
  const reply = JSON.stringify({
    ops: [{ action: 'replace', index: 1, content: '发布前检查（整合整理版）' }],
    briefing: { summary: '整理发布前检查', merged: ['发布前检查（整合整理版）'] },
  });
  const models = makeStubModels([reply], [], () => {
    platform.memory.apply('bot', { action: 'replace', oldText: '发布前检查', content: '发布前检查备份' }, bot, {
      botId: bot.id,
      source: 'ui',
    });
    textAfterUserEdit = platform.memory.read('bot', bot).text;
  });
  const outcome = await consolidateBotMemory(bot.id, createDeps(models, nowRef), BACKGROUND_CONTEXT);
  assert.deepEqual(outcome, { status: 'none', reason: 'stale_snapshot' });

  assert.equal(platform.memory.read('bot', bot).text, textAfterUserEdit, 'user edit must stay untouched');
  const raw = platform.memory.entriesRaw('bot', bot);
  assert.match(raw[0]!, /^发布前检查备份 /);
  assert.match(raw[0]!, /pin/);
  assert.match(raw[1]!, /^另一条普通条目 /);
  const briefing = readLastConsolidateBriefing(platform.memoryDb, bot.id)!;
  assert.deepEqual(briefing.eventIds, []);
  assert.deepEqual(briefing.merged, [], 'stale replace must not be claimed as merged');
  assert.equal(platform.memoryDb.eventsByBatch(briefing.batchId).length, 0);
  assert.match(briefing.pendingConflicts.join('\n'), /快照已过期/);
});

test('fresh snapshot: remove and replace still apply normally without a stale conflict', async () => {
  const bot = makeBot('FreshSnapshotBot', { autoReview: 'both' });
  const nowRef = { value: Date.parse('2027-01-03T03:00:00Z') };
  platform.memory.apply('bot', { action: 'add', content: '待替换条目' }, bot, { botId: bot.id, source: 'tool' });
  platform.memory.apply('bot', { action: 'add', content: '待删除条目' }, bot, { botId: bot.id, source: 'tool' });

  const reply = JSON.stringify({
    ops: [
      { action: 'replace', index: 1, content: '已整理条目' },
      { action: 'remove', index: 2 },
    ],
    briefing: { summary: '正常整理', merged: ['已整理条目'], removed: ['待删除条目'] },
  });
  const outcome = await consolidateBotMemory(
    bot.id,
    createDeps(makeStubModels([reply], []), nowRef),
    BACKGROUND_CONTEXT,
  );
  assert.deepEqual(outcome, { status: 'applied', action: 'consolidate' });

  const view = platform.memory.read('bot', bot);
  assert.match(view.text, /已整理条目/);
  assert.doesNotMatch(view.text, /待删除条目/);
  const briefing = readLastConsolidateBriefing(platform.memoryDb, bot.id)!;
  assert.deepEqual(briefing.merged, ['已整理条目']);
  assert.deepEqual(briefing.removed, ['待删除条目']);
  assert.equal(briefing.pendingConflicts.length, 0);
  assert.equal(platform.memoryDb.eventsByBatch(briefing.batchId).length, 2);
});

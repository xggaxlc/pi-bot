import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * C1-d / D148: `report_to_user` writes one display-only `app.work-progress` entry, where the user can see it.
 *
 * No usable model anywhere (`provider: 'nope'`): an accepted `assign_task` / `spawn_subagent` still opens its
 * session before the model call fails, which is the boundary these cases pin. The clock is injected
 * (`{ now }`) for the rate window — nothing here sleeps to pass 60 seconds.
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-work-progress-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { PROGRESS_WINDOW_MS } = await import('../src/runtime/platform.js');

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };
const alpha = platform.store.createBot({ name: 'ALPHA-WP', model: noModel });
const beta = platform.store.createBot({ name: 'BETA-WP', model: noModel });
const alphaDm = String((await platform.ensureDmThread(alpha.id)).id);
const betaDm = String((await platform.ensureDmThread(beta.id)).id);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Raw entry kinds of a conversation — the only way to see an entry the view deliberately hides. */
async function rawEntries(conversationId: string): Promise<Array<{ id: string; kind: string; data?: unknown }>> {
  const conversation = await platform.harnessInstance.conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) return [];
  const page = await conversation.entries({ order: 'ascending' }, 500, undefined, ctx);
  return page.items as unknown as Array<{ id: string; kind: string; data?: unknown }>;
}

async function rawKinds(conversationId: string): Promise<string[]> {
  return (await rawEntries(conversationId)).map((record) => record.kind);
}

/** The projected work-progress entries of a conversation (what the UI actually receives). */
async function progressOf(conversationId: string) {
  return (await platform.transcript(conversationId, 500)).filter((entry) => entry.role === 'work-progress');
}

async function waitFor<T>(read: () => T | undefined | '', what: string): Promise<T> {
  for (let i = 0; i < 120; i += 1) {
    const value = read();
    if (value) return value as T;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

type SubagentRow = Parameters<typeof platform.db.upsertSubagent>[0];
const subagentRow = (id: string, parentConversationId: string, botId: string, conversationId: string | null, status: SubagentRow['status']): SubagentRow => {
  const now = Date.now();
  return {
    id,
    botId,
    parentConversationId,
    subagentConversationId: conversationId,
    runtimeTaskId: null,
    title: id,
    spec: 'spec',
    status,
    progress: '',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
};

// ------------------------------------------------------------------ writes

test('主对话：非 decision 一律拒绝且不写库，只允许 decision 挂决定卡', async () => {
  const beforeCount = (await rawEntries(alphaDm)).length;
  for (const kind of [undefined, 'progress', 'result', 'blocked', 'plan_change'] as const) {
    const res = await platform.reportToUser(
      { fromBotId: alpha.id, conversationId: alphaDm, text: '主对话直接说话', ...(kind ? { kind } : {}) },
      { now: Date.now() },
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, 'dm_non_decision');
    assert.match(res.message, /主对话里可以直接回复用户/);
    assert.match(res.message, /这次没有写出。/);
  }
  assert.equal((await rawEntries(alphaDm)).length, beforeCount, 'nothing written for DM non-decision');

  const decision = await platform.reportToUser(
    {
      fromBotId: alpha.id,
      conversationId: alphaDm,
      text: '主对话拍板',
      kind: 'decision',
      options: [{ label: '方案一' }, { label: '方案二' }],
    },
    { now: Date.now() },
  );
  assert.equal(decision.ok, true);
  assert.equal(decision.code, 'written');
  assert.equal(decision.terminate, true);
  const card = (await progressOf(alphaDm)).at(-1)!;
  assert.equal(card.workId, `dm:${alphaDm}`);
  assert.equal(card.progressKind, 'decision');
});

test('定时任务会话：report_to_user 一律拒绝，引导走 routine_complete', async () => {
  const created = await platform.createScheduledTask({
    botId: alpha.id,
    title: '定时巡检拒绝测试',
    prompt: '检查一下',
    kind: 'every',
    every: '1h',
    enabled: false,
    timezone: 'UTC',
  });
  assert.equal(created.ok, true, created.ok ? undefined : created.message);
  const scheduleId = created.schedule.id;
  try {
    const trigger = await platform.triggerScheduledTaskNow(scheduleId);
    assert.equal(trigger.ok, true, trigger.ok ? undefined : trigger.message);
    const workerConv = await waitFor(
      () => platform.db.listScheduledTaskRuns({ scheduleId })[0]?.workerConversationId ?? undefined,
      'routine worker conversation',
    );
    const progressRes = await platform.reportToUser(
      { fromBotId: alpha.id, conversationId: workerConv, text: '巡检中', kind: 'progress' },
      { now: Date.now() },
    );
    assert.equal(progressRes.ok, false);
    assert.equal(progressRes.code, 'bad_session');
    assert.match(progressRes.message, /routine_complete/);

    const decisionRes = await platform.reportToUser(
      {
        fromBotId: alpha.id,
        conversationId: workerConv,
        text: '要不要修复',
        kind: 'decision',
        options: [{ label: '修' }, { label: '不修' }],
      },
      { now: Date.now() },
    );
    assert.equal(decisionRes.ok, false);
    assert.equal(decisionRes.code, 'routine_decision');
  } finally {
    await platform.deleteScheduledTask(scheduleId);
  }
});

test('result 与 blocked 不进限频窗口，连写两条都在（分身向父会话写）', async () => {
  const spawned = await platform.work.spawnSubagent({
    conversationId: alphaDm,
    spec: 'WP-RES 分身结果测试',
    title: '分身结果测试',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;
  const subConv = await waitFor(() => platform.db.getSubagent(runId)?.subagentConversationId, 'subagent conv');

  const base = Date.now();
  const first = await platform.reportToUser(
    { fromBotId: alpha.id, conversationId: subConv, text: '结论一', kind: 'result' },
    { now: base },
  );
  const second = await platform.reportToUser(
    { fromBotId: alpha.id, conversationId: subConv, text: '结论二', kind: 'result' },
    { now: base + 1 },
  );
  assert.equal(first.code, 'written');
  assert.equal(second.code, 'written');
  const results = (await progressOf(alphaDm)).filter((entry) => entry.workId === runId && entry.progressKind === 'result');
  assert.deepEqual(
    results.map((entry) => entry.text),
    ['结论一', '结论二'],
  );
});

test('分身会话：只写上级会话，分身自己的会话不写', async () => {
  const spawned = await platform.work.spawnSubagent({
    conversationId: alphaDm,
    spec: 'WP-SUB 分身进展写到上一级',
    title: '分身进展',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;
  const subagentConversation = await waitFor(
    () => platform.db.getSubagent(runId)?.subagentConversationId,
    'subagent conversation',
  );

  const result = await platform.reportToUser(
    { fromBotId: alpha.id, conversationId: subagentConversation, text: '分身读了一半', kind: 'progress' },
    { now: Date.now() + 61_000 },
  );
  assert.equal(result.ok, true, result.message);
  assert.equal(result.message, '已写到上一级会话的工作卡，没有直接出现在用户的聊天里。');

  const card = (await progressOf(alphaDm)).at(-1)!;
  assert.equal(card.workId, runId, 'work id is the subagent id');
  assert.equal(card.text, '分身读了一半');
  assert.deepEqual(await progressOf(subagentConversation), [], 'the subagent session gets no copy');
});

test('工单会话：只写派单方会话，执行方 dm 与工单会话都不写', async () => {
  const assigned = await platform.assignTask({
    fromConversationId: alphaDm,
    toBotId: beta.id,
    title: 'WP-ORDER 工单进展',
    spec: 'WP-ORDER 把进展写到派单方',
  });
  assert.equal(assigned.ok, true, assigned.message);
  const taskId = assigned.task!.id;
  const taskConversation = await waitFor(
    () => platform.db.getTask(taskId)?.taskConversationId,
    'work-order conversation',
  );

  const result = await platform.reportToUser(
    { fromBotId: beta.id, conversationId: taskConversation, text: '第一条进展', kind: 'progress' },
    { now: Date.now() + 122_000 },
  );
  assert.equal(result.ok, true, result.message);

  const card = (await progressOf(alphaDm)).at(-1)!;
  assert.equal(card.workId, taskId);
  assert.equal(card.text, '第一条进展');
  assert.deepEqual(await progressOf(betaDm), [], 'the executor dm gets nothing');
  assert.deepEqual(await progressOf(taskConversation), [], 'the work-order session gets nothing');
});

// --------------------------------------------------------------- rate limit

test('限频只挡 progress / plan_change，60 秒刚好放行', async () => {
  const gamma = platform.store.createBot({ name: 'GAMMA-WP', model: noModel });
  const gammaDm = String((await platform.ensureDmThread(gamma.id)).id);
  const spawned = await platform.work.spawnSubagent({
    conversationId: gammaDm,
    spec: 'WP-RATE 限频测试',
    title: '限频测试',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;
  const gammaSub = await waitFor(() => platform.db.getSubagent(runId)?.subagentConversationId, 'gamma subagent conv');

  const t0 = Date.now();
  const write = (kind: 'progress' | 'plan_change' | 'result' | 'blocked', offsetMs: number) =>
    platform.reportToUser({ fromBotId: gamma.id, conversationId: gammaSub, text: `${kind}@${offsetMs}`, kind }, { now: t0 + offsetMs });

  const first = await write('progress', 0);
  assert.equal(first.code, 'written');

  const merged = await write('plan_change', 1_000);
  assert.equal(merged.ok, true, 'a merged report is not an error');
  assert.equal(merged.code, 'merged');
  assert.match(merged.message, /这 60 秒内已有一条进展/);
  assert.match(merged.message, /约 59 秒后可以再写/);

  const bucket = `${gammaDm}:${runId}`;
  assert.equal(platform.db.lastProgressAt(bucket), t0);

  const result = await write('result', 2_000);
  assert.equal(result.code, 'written', 'result is never rate limited');
  assert.equal(platform.db.lastProgressAt(bucket), t0, 'result does not move the window');

  const blocked = await write('blocked', 3_000);
  assert.equal(blocked.code, 'written');

  const stillMerged = await write('progress', 4_000);
  assert.equal(stillMerged.code, 'merged', 'blocked does not move the window either');

  const atWindow = await write('progress', PROGRESS_WINDOW_MS);
  assert.equal(atWindow.code, 'written', 'exactly 60s later is allowed');
  assert.equal(platform.db.lastProgressAt(bucket), t0 + PROGRESS_WINDOW_MS);

  const texts = (await progressOf(gammaDm)).filter((entry) => entry.workId === runId).map((entry) => entry.text);
  assert.deepEqual(texts, ['progress@0', 'result@2000', 'blocked@3000', `progress@${PROGRESS_WINDOW_MS}`]);
});

// ------------------------------------------------------------- validation

test('参数不合法时不写 entry，文案说明这次没有写出', async () => {
  const before = (await rawKinds(betaDm)).length;
  const bad = async (input: Parameters<typeof platform.reportToUser>[0]) =>
    platform.reportToUser({ fromBotId: beta.id, conversationId: betaDm, ...input } as never, { now: Date.now() });

  for (const [input, expected] of [
    [{ text: '   ' }, /text 不能为空。/],
    [
      { text: 'x'.repeat(501), kind: 'result' },
      /text 超出 500 字上限（当前 501 字），请精简至 500 字以内（长背景先发在普通回复里）后重试。/,
    ],
    [
      { text: 'x'.repeat(501), kind: 'blocked' },
      /text 超出 500 字上限（当前 501 字），请精简至 500 字以内（长背景先发在普通回复里）后重试。/,
    ],
    [
      { text: 'x'.repeat(501), kind: 'decision', options: [{ label: 'a' }, { label: 'b' }] },
      /text 超出 500 字上限（当前 501 字），请精简至 500 字以内（长背景先发在普通回复里）后重试。/,
    ],
    [{ text: 'ok', kind: 'nope' }, /kind 只能是/],
    [{ text: 'ok', options: [{ label: 'a' }] }, /只有 kind 为 decision 时才能带 options。/],
    [{ text: 'q', kind: 'decision', options: [{ label: 'a' }] }, /决定卡需要 2 到 4 个选项。/],
    [
      { text: 'q', kind: 'decision', options: [{ label: 'a' }, { label: 'b' }, { label: 'c' }, { label: 'd' }, { label: 'e' }] },
      /决定卡需要 2 到 4 个选项。/,
    ],
    [
      { text: 'q', kind: 'decision', options: [{ label: 'a'.repeat(41) }, { label: 'b' }] },
      /第 1 个选项不合法。/,
    ],
    [
      { text: 'q', kind: 'decision', options: [{ label: '其他…' }, { label: 'b' }] },
      /不要自己加「其他…」/,
    ],
  ] as const) {
    const result = await bad(input as never);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'bad_args');
    assert.match(result.message, expected as RegExp);
    assert.match(result.message, /这次没有写出。/);
  }
  assert.equal((await rawKinds(betaDm)).length, before, 'nothing was written');
});

test('progress / plan_change 超过 500 字时自动截断至 500 码点并附提示', async () => {
  const deltaBot = platform.store.createBot({ name: 'DELTA-WP', model: noModel });
  const deltaDm = String((await platform.ensureDmThread(deltaBot.id)).id);
  const spawned = await platform.work.spawnSubagent({
    conversationId: deltaDm,
    spec: 'WP-CLIP 截断测试',
    title: '截断测试',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const deltaSub = await waitFor(() => platform.db.getSubagent(spawned.runId!)?.subagentConversationId, 'delta subagent conv');
  const longText = '🚀'.repeat(505);
  const t0 = Date.now();
  const res = await platform.reportToUser(
    { fromBotId: deltaBot.id, conversationId: deltaSub, text: longText, kind: 'progress' },
    { now: t0 },
  );
  assert.equal(res.ok, true, res.message);
  assert.equal(res.code, 'written');
  assert.match(res.message, /已写出进展（原长 505 字，已自动截断至 500 字上限，并在卡片上标了「已截断」；长背景请直接写在普通回复里）。/);

  const card = (await progressOf(deltaDm)).at(-1)!;
  assert.equal(Array.from(card.text).length, 500);
  assert.ok(card.text.endsWith('…'));

  const planRes = await platform.reportToUser(
    { fromBotId: deltaBot.id, conversationId: deltaSub, text: '步'.repeat(512), kind: 'plan_change' },
    { now: t0 + PROGRESS_WINDOW_MS },
  );
  assert.equal(planRes.ok, true, planRes.message);
  assert.match(planRes.message, /已写出进展（原长 512 字，已自动截断至 500 字上限，并在卡片上标了「已截断」；长背景请直接写在普通回复里）。/);
});

test('两个推荐只保留第一项，并说明', async () => {
  const gamma = platform.store.createBot({ name: 'GAMMA-OPT', model: noModel });
  const gammaDm = String((await platform.ensureDmThread(gamma.id)).id);
  const result = await platform.reportToUser(
    {
      fromBotId: gamma.id,
      conversationId: gammaDm,
      text: '按哪个改？',
      kind: 'decision',
      options: [
        { label: '按 #7', recommended: true },
        { label: '按 #9', recommended: true },
      ],
    },
    { now: Date.now() },
  );
  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /多个推荐只保留了第一项。/);
  const card = (await progressOf(gammaDm)).at(-1)!;
  assert.deepEqual(card.options, [
    { id: 'o1', label: '按 #7', recommended: true },
    { id: 'o2', label: '按 #9' },
  ]);
  assert.equal(card.allowCustom, true);
  assert.equal(platform.db.getWorkDecision(card.id)?.workId, `dm:${gammaDm}`, 'a dm decision hangs on dm:<id>');
});

// --------------------------------------------------------- decision answers

test('决定卡：回答幂等、未知卡与错工作都拒绝、上级时间线不插气泡', async () => {
  const spawned = await platform.work.spawnSubagent({
    conversationId: alphaDm,
    spec: 'WP-DEC 决定卡',
    title: '决定卡',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;
  const run = platform.db.getSubagent(runId)!;
  const subagentConversation = await waitFor(
    () => platform.db.getSubagent(runId)?.subagentConversationId,
    'subagent conversation',
  );
  // Keep the work live: these cases are about the answer path, not about how a failed run looks.
  platform.db.upsertSubagent({ ...platform.db.getSubagent(runId)!, ...subagentRow(runId, alphaDm, alpha.id, subagentConversation, 'running') });

  const ask = (text: string, options: Array<{ label: string; recommended?: boolean }>, offsetMs: number) =>
    platform.reportToUser(
      { fromBotId: alpha.id, conversationId: subagentConversation, text, kind: 'decision', options },
      { now: Date.now() + offsetMs },
    );

  const first = await ask('先按哪个改？', [{ label: '按 #7' }, { label: '按 #9' }], 200_000);
  assert.equal(first.ok, true, first.message);
  assert.equal(first.message.startsWith('已在上一级会话挂出决定卡（2 个选项）'), true);
  const firstCard = (await progressOf(alphaDm)).at(-1)!;
  assert.equal(firstCard.workId, run.id);

  // A newer card on the same work supersedes the unanswered older one.
  const second = await ask('换一个问法：按哪个？', [{ label: '甲' }, { label: '乙', recommended: true }], 201_000);
  assert.equal(second.ok, true, second.message);
  const secondCard = (await progressOf(alphaDm)).at(-1)!;
  assert.equal(platform.decisionOf(firstCard.id)?.closedReason, 'superseded');

  const post = (progressId: string, body: unknown, workId = run.id) =>
    app.request(`/api/work/${encodeURIComponent(workId)}/decisions/${progressId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const superseded = await post(firstCard.id, { optionId: 'o1' });
  assert.equal(superseded.status, 409);
  assert.deepEqual(await superseded.json(), { error: '已关闭', closedReason: 'superseded' });

  const unknown = await post('99999999', { optionId: 'o1' });
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: '决定卡不存在' });

  const wrongWork = await post(secondCard.id, { optionId: 'o1' }, 'sa-someone-else');
  assert.equal(wrongWork.status, 404);
  assert.deepEqual(await wrongWork.json(), { error: '这张决定卡不属于这项工作' });

  const noChoice = await post(secondCard.id, { optionId: 'o1', text: '都要' });
  assert.equal(noChoice.status, 400);
  const badOption = await post(secondCard.id, { optionId: 'zzz' });
  assert.equal(badOption.status, 400);
  assert.deepEqual(await badOption.json(), { error: '没有这个选项' });

  const parentBefore = (await rawEntries(alphaDm)).length;
  const answer = await post(secondCard.id, { optionId: 'o2' });
  assert.equal(answer.status, 200);
  const answered = (await answer.json()) as { answer: { optionId?: string; text?: string; at: number } };
  assert.equal(answered.answer.optionId, 'o2');
  assert.equal(typeof answered.answer.at, 'number');

  // No bubble, no note: the parent timeline is exactly as long as before the answer (D140 / D148).
  assert.equal((await rawEntries(alphaDm)).length, parentBefore);
  const projected = (await progressOf(alphaDm)).find((entry) => entry.id === secondCard.id)!;
  assert.equal(projected.answeredWith?.optionId, 'o2');
  assert.equal(projected.closedReason, undefined);

  // The asking conversation got exactly one structured input, and it is not a timeline row.
  const answerEntries = (await rawEntries(subagentConversation)).filter((record) => record.kind === 'app.work-answer');
  assert.equal(answerEntries.length, 1);
  assert.deepEqual(
    (await platform.transcript(subagentConversation, 500)).filter((entry) => entry.kind === 'app.work-answer'),
    [],
    'the answer entry never projects into the timeline',
  );

  const again = await post(secondCard.id, { optionId: 'o2' });
  assert.equal(again.status, 200, 'the same answer replays as 200');
  assert.deepEqual(await again.json(), answered);
  assert.equal(
    (await rawEntries(subagentConversation)).filter((record) => record.kind === 'app.work-answer').length,
    1,
    'a replay does not deliver twice',
  );

  const different = await post(secondCard.id, { optionId: 'o1' });
  assert.equal(different.status, 409);
  const conflict = (await different.json()) as { error: string; answer: { optionId?: string } };
  assert.equal(conflict.error, '已经回答过');
  assert.equal(conflict.answer.optionId, 'o2');
  assert.equal(platform.db.getWorkDecision(secondCard.id)?.answer?.optionId, 'o2', 'the first answer is the record');

  // A stopped work closes an unanswered card, but never an answered one.
  const third = await ask('还改吗？', [{ label: '改' }, { label: '不改' }], 202_000);
  assert.equal(third.ok, true, third.message);
  const thirdCard = (await progressOf(alphaDm)).at(-1)!;
  platform.db.upsertSubagent({ ...platform.db.getSubagent(runId)!, status: 'cancelled', completedAt: Date.now() });
  const stopped = await post(thirdCard.id, { optionId: 'o1' });
  assert.equal(stopped.status, 409);
  assert.deepEqual(await stopped.json(), { error: '已关闭', closedReason: 'stopped' });
  const stillAnswered = await post(secondCard.id, { optionId: 'o2' });
  assert.equal(stillAnswered.status, 200, 'an answered card stays a record after the work stops');
});

test('旧式 app.note 仍然是 note，不受这次改动影响', async () => {
  const conversation = await platform.harnessInstance.conversation(conversationIdOf(alphaDm), ctx);
  await conversation!.submit(
    { type: 'write', entry: { kind: 'app.note', data: { text: '平台自己的系统提示', level: 'info', at: Date.now() } } },
    ctx,
  );
  const notes = (await platform.transcript(alphaDm, 500)).filter((entry) => entry.role === 'note');
  assert.equal(notes.at(-1)?.text, '平台自己的系统提示');
});

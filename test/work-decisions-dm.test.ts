import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import './helpers/hermetic-models.js';
import type { PlatformEvent } from '../src/runtime/events.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-work-decisions-dm-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };
const alpha = platform.store.createBot({ name: 'ALPHA-DEC', model: noModel });
const beta = platform.store.createBot({ name: 'BETA-DEC', model: noModel });
const alphaDm = String((await platform.ensureDmThread(alpha.id)).id);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function rawEntries(conversationId: string): Promise<Array<{ id: string; kind: string; data?: unknown; model?: unknown }>> {
  const conversation = await platform.harnessInstance.conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) return [];
  const page = await conversation.entries({ order: 'ascending' }, 500, undefined, ctx);
  return page.items as unknown as Array<{ id: string; kind: string; data?: unknown; model?: unknown }>;
}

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

function postDecision(workId: string, progressId: string, body: unknown) {
  return app.request(`/api/work/${encodeURIComponent(workId)}/decisions/${encodeURIComponent(progressId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('主对话决定卡：提交单选回答会投递 app.work-answer 并发送 decision_resolved SSE 事件', async () => {
  const events: PlatformEvent[] = [];
  const unsub = platform.events.subscribe((event) => events.push(event));

  try {
    const created = await platform.reportToUser(
      {
        fromBotId: alpha.id,
        conversationId: alphaDm,
        text: '选择部署方案',
        kind: 'decision',
        options: [
          { label: '蓝绿发布', description: '  零停机切换流量  ', recommended: true },
          { label: '停机更新', description: '维护窗口直接重启' },
        ],
      },
      { now: Date.now() },
    );
    assert.equal(created.ok, true, created.message);
    assert.match(created.message, /直接结束本轮等待用户选择/);

    const card = (await progressOf(alphaDm)).find((entry) => entry.id === created.progressId)!;
    const workId = `dm:${alphaDm}`;
    assert.equal(card.workId, workId);
    assert.deepEqual(card.options, [
      { id: 'o1', label: '蓝绿发布', description: '零停机切换流量', recommended: true },
      { id: 'o2', label: '停机更新', description: '维护窗口直接重启' },
    ]);
    assert.equal(card.multiSelect, undefined);

    const beforeCount = (await rawEntries(alphaDm)).filter((entry) => entry.kind === 'app.work-answer').length;
    const response = await postDecision(workId, card.id, { optionId: 'o1' });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { answer: { optionId?: string; at: number } };
    assert.equal(body.answer.optionId, 'o1');

    // DM conversation receives structured input with app.work-answer
    const answers = (await rawEntries(alphaDm)).filter((entry) => entry.kind === 'app.work-answer');
    assert.equal(answers.length, beforeCount + 1);
    const latestAnswer = answers.at(-1)!;
    assert.deepEqual(
      {
        progressId: (latestAnswer.data as { progressId?: string }).progressId,
        workId: (latestAnswer.data as { workId?: string }).workId,
        optionId: (latestAnswer.data as { optionId?: string }).optionId,
      },
      { progressId: card.id, workId, optionId: 'o1' },
    );
    const modelMsgs = latestAnswer.model as Array<{ role?: string; content?: string }> | undefined;
    assert.equal(modelMsgs?.[0]?.content, '用户选择了「蓝绿发布」。按这个继续，不要再问一遍。');

    // SSE event published once on insert
    const resolved = events.filter(
      (event): event is Extract<PlatformEvent, { type: 'decision_resolved' }> =>
        event.type === 'decision_resolved' && event.data.progressId === card.id,
    );
    assert.equal(resolved.length, 1);
    assert.deepEqual(resolved[0].data, {
      conversationId: alphaDm,
      workId,
      progressId: card.id,
      answer: body.answer,
    });

    // Idempotent replay does NOT emit a second event or deliver twice
    const replay = await postDecision(workId, card.id, { optionId: 'o1' });
    assert.equal(replay.status, 200);
    assert.equal(
      events.filter((event) => event.type === 'decision_resolved' && event.data.progressId === card.id).length,
      1,
    );
    assert.equal(
      (await rawEntries(alphaDm)).filter((entry) => entry.kind === 'app.work-answer').length,
      beforeCount + 1,
    );

    // Multi-select payload rejected on single-select card
    const secondCard = await platform.reportToUser(
      {
        fromBotId: alpha.id,
        conversationId: alphaDm,
        text: '再选一次',
        kind: 'decision',
        options: [{ label: '方案甲' }, { label: '方案乙' }],
      },
      { now: Date.now() },
    );
    assert.equal(secondCard.ok, true);
    const badMulti = await postDecision(workId, secondCard.progressId!, { optionIds: ['o1'] });
    assert.equal(badMulti.status, 400);
  } finally {
    unsub();
  }
});

test('multiSelect 与 option.description 校验、投影、多选投递与幂等', async () => {
  const gamma = platform.store.createBot({ name: 'GAMMA-MULTI', model: noModel });
  const gammaDm = String((await platform.ensureDmThread(gamma.id)).id);
  const workId = `dm:${gammaDm}`;

  // Validation checks
  const nonDecisionMulti = await platform.reportToUser(
    { fromBotId: gamma.id, conversationId: gammaDm, text: '普通进展', kind: 'progress', multiSelect: true },
    { now: Date.now() },
  );
  assert.equal(nonDecisionMulti.ok, false);
  assert.equal(nonDecisionMulti.code, 'bad_args');
  assert.match(nonDecisionMulti.message, /multiSelect/);

  const longDesc = await platform.reportToUser(
    {
      fromBotId: gamma.id,
      conversationId: gammaDm,
      text: '描述太长',
      kind: 'decision',
      options: [{ label: 'A', description: 'x'.repeat(121) }, { label: 'B' }],
    },
    { now: Date.now() },
  );
  assert.equal(longDesc.ok, false);
  assert.equal(longDesc.code, 'bad_args');
  assert.match(longDesc.message, /第 1 个选项不合法/);

  // Create multi-select card
  const created = await platform.reportToUser(
    {
      fromBotId: gamma.id,
      conversationId: gammaDm,
      text: '需要启用哪些能力？',
      kind: 'decision',
      multiSelect: true,
      options: [
        { label: '日志审计', description: '记录关键操作' },
        { label: '自动备份', description: '' },
        { label: '告警通知', description: '异常时推送' },
      ],
    },
    { now: Date.now() },
  );
  assert.equal(created.ok, true, created.message);

  const card = (await progressOf(gammaDm)).find((entry) => entry.id === created.progressId)!;
  assert.equal(card.multiSelect, true);
  assert.deepEqual(card.options, [
    { id: 'o1', label: '日志审计', description: '记录关键操作' },
    { id: 'o2', label: '自动备份' },
    { id: 'o3', label: '告警通知', description: '异常时推送' },
  ]);

  // Validation on multi-select answer
  assert.equal((await postDecision(workId, card.id, { optionId: 'o1' })).status, 400);
  assert.equal((await postDecision(workId, card.id, { optionIds: [] })).status, 400);
  assert.equal((await postDecision(workId, card.id, { optionIds: ['o1', 'o1'] })).status, 400);
  assert.equal((await postDecision(workId, card.id, { optionIds: ['o1', 'nope'] })).status, 400);
  assert.equal((await postDecision(workId, card.id, { optionIds: ['o1'], text: '补充' })).status, 400);

  // Submit valid multi-select answer
  const answered = await postDecision(workId, card.id, { optionIds: ['o1', 'o3'] });
  assert.equal(answered.status, 200);
  const body = (await answered.json()) as { answer: { optionIds?: string[]; at: number } };
  assert.deepEqual(body.answer.optionIds, ['o1', 'o3']);

  const stored = platform.db.getWorkDecision(card.id);
  assert.deepEqual(stored?.answer?.optionIds, ['o1', 'o3']);
  assert.equal(stored?.answer?.optionId, undefined);

  const projected = (await progressOf(gammaDm)).find((entry) => entry.id === card.id)!;
  assert.deepEqual(projected.answeredWith?.optionIds, ['o1', 'o3']);

  const answerEntry = (await rawEntries(gammaDm)).filter((entry) => entry.kind === 'app.work-answer').at(-1)!;
  const modelMsgs = answerEntry.model as Array<{ role?: string; content?: string }> | undefined;
  assert.equal(modelMsgs?.[0]?.content, '用户选择了「日志审计」、「告警通知」。按这个继续，不要再问一遍。');

  // Replay and conflict
  const replay = await postDecision(workId, card.id, { optionIds: ['o1', 'o3'] });
  assert.equal(replay.status, 200);
  const conflict = await postDecision(workId, card.id, { optionIds: ['o1', 'o2'] });
  assert.equal(conflict.status, 409);

  // Custom text also works on a multi-select card
  const customCard = await platform.reportToUser(
    {
      fromBotId: gamma.id,
      conversationId: gammaDm,
      text: '第二轮多选',
      kind: 'decision',
      multiSelect: true,
      options: [{ label: '甲' }, { label: '乙' }],
    },
    { now: Date.now() },
  );
  assert.equal(customCard.ok, true);
  const customResp = await postDecision(workId, customCard.progressId!, { text: '先只保留基础功能' });
  assert.equal(customResp.status, 200);
  const customData = (await customResp.json()) as { answer: { text?: string } };
  assert.equal(customData.answer.text, '先只保留基础功能');
});

test('已完成（completed）的任务与分身会关闭未回答决定卡，closedReason 为 completed 且拒绝 409', async () => {
  const assigned = await platform.assignTask({
    fromConversationId: alphaDm,
    toBotId: beta.id,
    title: 'COMPLETED-DEC 任务',
    spec: '测试 completed 关闭决定卡',
  });
  assert.equal(assigned.ok, true, assigned.message);
  const taskId = assigned.task!.id;
  const taskConversation = await waitFor(
    () => platform.db.getTask(taskId)?.taskConversationId,
    'task conversation',
  );

  // Mark running while creating card
  platform.db.upsertTask({ ...platform.db.getTask(taskId)!, status: 'running', updatedAt: Date.now() });
  const taskCard = await platform.reportToUser(
    {
      fromBotId: beta.id,
      conversationId: taskConversation,
      text: '任务中提问',
      kind: 'decision',
      options: [{ label: 'A' }, { label: 'B' }],
    },
    { now: Date.now() },
  );
  assert.equal(taskCard.ok, true, taskCard.message);
  assert.equal(platform.decisionOf(taskCard.progressId!), undefined);

  // Complete the task -> card becomes closedReason: 'completed'
  platform.db.upsertTask({ ...platform.db.getTask(taskId)!, status: 'completed', completedAt: Date.now() });
  assert.equal(platform.decisionOf(taskCard.progressId!)?.closedReason, 'completed');
  const projectedTaskCard = (await progressOf(alphaDm)).find((entry) => entry.id === taskCard.progressId)!;
  assert.equal(projectedTaskCard.closedReason, 'completed');

  const taskAnswer = await postDecision(taskId, taskCard.progressId!, { optionId: 'o1' });
  assert.equal(taskAnswer.status, 409);
  assert.deepEqual(await taskAnswer.json(), { error: '已关闭', closedReason: 'completed' });

  // Also verify subagent completed -> closedReason: 'completed'
  const spawned = await platform.work.spawnSubagent({
    conversationId: alphaDm,
    spec: 'COMPLETED-SUB 分身',
    title: '完成分身',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;
  const subConversation = await waitFor(
    () => platform.db.getSubagent(runId)?.subagentConversationId,
    'subagent conversation',
  );
  platform.db.upsertSubagent({ ...platform.db.getSubagent(runId)!, status: 'running', updatedAt: Date.now() });
  const subCard = await platform.reportToUser(
    {
      fromBotId: alpha.id,
      conversationId: subConversation,
      text: '分身提问',
      kind: 'decision',
      options: [{ label: '继续' }, { label: '跳过' }],
    },
    { now: Date.now() },
  );
  assert.equal(subCard.ok, true, subCard.message);
  platform.db.upsertSubagent({ ...platform.db.getSubagent(runId)!, status: 'completed', completedAt: Date.now() });
  assert.equal(platform.decisionOf(subCard.progressId!)?.closedReason, 'completed');

  const subAnswer = await postDecision(runId, subCard.progressId!, { optionId: 'o1' });
  assert.equal(subAnswer.status, 409);
  assert.deepEqual(await subAnswer.json(), { error: '已关闭', closedReason: 'completed' });
});

test('投递失败时只清空答案列、保留决定卡行，重试可成功送达', async () => {
  const delta = platform.store.createBot({ name: 'DELTA-RETRY', model: noModel });
  const deltaDm = String((await platform.ensureDmThread(delta.id)).id);
  const workId = `dm:${deltaDm}`;

  const created = await platform.reportToUser(
    {
      fromBotId: delta.id,
      conversationId: deltaDm,
      text: '重试测试',
      kind: 'decision',
      options: [{ label: '选一' }, { label: '选二' }],
    },
    { now: Date.now() },
  );
  assert.equal(created.ok, true, created.message);
  const progressId = created.progressId!;

  const events: PlatformEvent[] = [];
  const unsub = platform.events.subscribe((event) => events.push(event));

  // Simulate asker.submit throwing on the first attempt
  const deltaConv = await platform.harnessInstance.conversation(conversationIdOf(deltaDm), ctx);
  const proto = Object.getPrototypeOf(deltaConv) as { submit: (...args: unknown[]) => Promise<unknown> };
  const origSubmit = proto.submit;
  let failNextSubmit = true;
  proto.submit = async function (this: unknown, ...args: unknown[]) {
    if (failNextSubmit) {
      failNextSubmit = false;
      throw new Error('simulated delivery failure');
    }
    return await origSubmit.apply(this, args);
  };

  try {
    const first = await postDecision(workId, progressId, { optionId: 'o2' });
    assert.equal(first.status, 500);
    assert.deepEqual(await first.json(), { error: '没送出' });

    // Row MUST still exist with cleared answer columns (NOT deleted)
    const afterFailure = platform.db.getWorkDecision(progressId);
    assert.ok(afterFailure, 'decision row must be preserved on delivery failure');
    assert.equal(afterFailure.answer, undefined);
    assert.equal(
      events.filter((event) => event.type === 'decision_resolved' && event.data.progressId === progressId).length,
      0,
    );

    // Retry succeeds cleanly and delivers app.work-answer
    const retry = await postDecision(workId, progressId, { optionId: 'o2' });
    assert.equal(retry.status, 200);
    const body = (await retry.json()) as { answer: { optionId?: string; at: number } };
    assert.equal(body.answer.optionId, 'o2');

    assert.equal(platform.db.getWorkDecision(progressId)?.answer?.optionId, 'o2');
    const answerEntries = (await rawEntries(deltaDm)).filter((entry) => entry.kind === 'app.work-answer');
    assert.equal(answerEntries.length, 1);
    assert.equal(
      events.filter((event) => event.type === 'decision_resolved' && event.data.progressId === progressId).length,
      1,
    );
  } finally {
    proto.submit = origSubmit;
    unsub();
  }
});

test('多题决定卡（questions + answers）：校验、投影、顺序规范化、投递、幂等与 409 冲突', async () => {
  const epsilon = platform.store.createBot({ name: 'EPSILON-MULTI-Q', model: noModel });
  const epsilonDm = String((await platform.ensureDmThread(epsilon.id)).id);
  const workId = `dm:${epsilonDm}`;

  // Validation on creation
  const nonDecisionQ = await platform.reportToUser(
    {
      fromBotId: epsilon.id,
      conversationId: epsilonDm,
      text: '普通进展带 questions',
      kind: 'progress',
      questions: [{ prompt: 'Q1', options: [{ label: 'A' }, { label: 'B' }] }],
    },
    { now: Date.now() },
  );
  assert.equal(nonDecisionQ.ok, false);
  assert.equal(nonDecisionQ.code, 'bad_args');

  const emptyQ = await platform.reportToUser(
    {
      fromBotId: epsilon.id,
      conversationId: epsilonDm,
      text: '空问题',
      kind: 'decision',
      questions: [],
    },
    { now: Date.now() },
  );
  assert.equal(emptyQ.ok, false);
  assert.equal(emptyQ.code, 'bad_args');

  const tooManyQ = await platform.reportToUser(
    {
      fromBotId: epsilon.id,
      conversationId: epsilonDm,
      text: '太多问题',
      kind: 'decision',
      questions: [1, 2, 3, 4, 5].map((n) => ({
        prompt: `问题 ${n}`,
        options: [{ label: 'A' }, { label: 'B' }],
      })),
    },
    { now: Date.now() },
  );
  assert.equal(tooManyQ.ok, false);
  assert.equal(tooManyQ.code, 'bad_args');

  const bothOptionsAndQ = await platform.reportToUser(
    {
      fromBotId: epsilon.id,
      conversationId: epsilonDm,
      text: '冲突字段',
      kind: 'decision',
      options: [{ label: 'X' }, { label: 'Y' }],
      questions: [{ prompt: 'Q1', options: [{ label: 'A' }, { label: 'B' }] }],
    },
    { now: Date.now() },
  );
  assert.equal(bothOptionsAndQ.ok, false);
  assert.equal(bothOptionsAndQ.code, 'bad_args');

  const topMultiWithQ = await platform.reportToUser(
    {
      fromBotId: epsilon.id,
      conversationId: epsilonDm,
      text: '顶层 multiSelect 冲突',
      kind: 'decision',
      multiSelect: true,
      questions: [{ prompt: 'Q1', options: [{ label: 'A' }, { label: 'B' }] }],
    },
    { now: Date.now() },
  );
  assert.equal(topMultiWithQ.ok, false);
  assert.equal(topMultiWithQ.code, 'bad_args');

  const dupQuestionId = await platform.reportToUser(
    {
      fromBotId: epsilon.id,
      conversationId: epsilonDm,
      text: '重复 id',
      kind: 'decision',
      questions: [
        { id: 'dup', prompt: 'Q1', options: [{ label: 'A' }, { label: 'B' }] },
        { id: 'dup', prompt: 'Q2', options: [{ label: 'C' }, { label: 'D' }] },
      ],
    },
    { now: Date.now() },
  );
  assert.equal(dupQuestionId.ok, false);
  assert.equal(dupQuestionId.code, 'bad_args');

  // Create valid 3-question card (single-select, multi-select, custom-text target)
  const created = await platform.reportToUser(
    {
      fromBotId: epsilon.id,
      conversationId: epsilonDm,
      text: '确认初始化配置',
      kind: 'decision',
      questions: [
        {
          prompt: '选择数据库引擎',
          options: [
            { label: 'SQLite', description: '单文件零运维', recommended: true },
            { label: 'PostgreSQL', description: '多实例高并发' },
          ],
        },
        {
          id: 'features',
          prompt: '启用哪些附加模块？',
          multiSelect: true,
          options: [
            { label: '审计日志' },
            { label: '指标监控' },
            { label: '自动备份' },
          ],
        },
        {
          prompt: '部署目标环境',
          options: [
            { label: 'Docker' },
            { label: 'Systemd' },
          ],
        },
      ],
    },
    { now: Date.now() },
  );
  assert.equal(created.ok, true, created.message);
  assert.match(created.message, /3 个问题/);

  const card = (await progressOf(epsilonDm)).find((entry) => entry.id === created.progressId)!;
  assert.equal(card.text, '确认初始化配置');
  assert.deepEqual(card.questions, [
    {
      id: 'q1',
      prompt: '选择数据库引擎',
      allowCustom: true,
      options: [
        { id: 'o1', label: 'SQLite', description: '单文件零运维', recommended: true },
        { id: 'o2', label: 'PostgreSQL', description: '多实例高并发' },
      ],
    },
    {
      id: 'features',
      prompt: '启用哪些附加模块？',
      multiSelect: true,
      allowCustom: true,
      options: [
        { id: 'o1', label: '审计日志' },
        { id: 'o2', label: '指标监控' },
        { id: 'o3', label: '自动备份' },
      ],
    },
    {
      id: 'q3',
      prompt: '部署目标环境',
      allowCustom: true,
      options: [
        { id: 'o1', label: 'Docker' },
        { id: 'o2', label: 'Systemd' },
      ],
    },
  ]);

  // Validation on answering multi-question card
  assert.equal((await postDecision(workId, card.id, { optionId: 'o1' })).status, 400);
  assert.equal((await postDecision(workId, card.id, { answers: [] })).status, 400);
  // Missing q3
  assert.equal(
    (
      await postDecision(workId, card.id, {
        answers: [
          { questionId: 'q1', optionId: 'o1' },
          { questionId: 'features', optionIds: ['o1'] },
        ],
      })
    ).status,
    400,
  );
  // Unknown questionId
  assert.equal(
    (
      await postDecision(workId, card.id, {
        answers: [
          { questionId: 'q1', optionId: 'o1' },
          { questionId: 'features', optionIds: ['o1'] },
          { questionId: 'nope', optionId: 'o1' },
        ],
      })
    ).status,
    400,
  );
  // Duplicate questionId
  assert.equal(
    (
      await postDecision(workId, card.id, {
        answers: [
          { questionId: 'q1', optionId: 'o1' },
          { questionId: 'q1', optionId: 'o2' },
          { questionId: 'features', optionIds: ['o1'] },
        ],
      })
    ).status,
    400,
  );

  const events: PlatformEvent[] = [];
  const unsub = platform.events.subscribe((event) => events.push(event));
  try {
    // Submit out-of-order answers (mix of single-select, multi-select, and custom text)
    const submitted = await postDecision(workId, card.id, {
      answers: [
        { questionId: 'q3', text: 'Kubernetes 集群' },
        { questionId: 'features', optionIds: ['o1', 'o3'] },
        { questionId: 'q1', optionId: 'o1' },
      ],
    });
    assert.equal(submitted.status, 200);
    const body = (await submitted.json()) as {
      answer: { answers?: Array<{ questionId: string; optionId?: string; optionIds?: string[]; text?: string }>; at: number };
    };
    const expectedCanonical = [
      { questionId: 'q1', optionId: 'o1' },
      { questionId: 'features', optionIds: ['o1', 'o3'] },
      { questionId: 'q3', text: 'Kubernetes 集群' },
    ];
    assert.deepEqual(body.answer.answers, expectedCanonical);

    // Stored in DB and projected in ThreadEntry
    assert.deepEqual(platform.db.getWorkDecision(card.id)?.answer?.answers, expectedCanonical);
    const projected = (await progressOf(epsilonDm)).find((entry) => entry.id === card.id)!;
    assert.deepEqual(projected.answeredWith?.answers, expectedCanonical);

    // Delivered entry has answers and formatted summary in questions order
    const answerEntry = (await rawEntries(epsilonDm)).filter((entry) => entry.kind === 'app.work-answer').at(-1)!;
    assert.deepEqual((answerEntry.data as { answers?: unknown }).answers, expectedCanonical);
    const modelMsgs = answerEntry.model as Array<{ role?: string; content?: string }> | undefined;
    assert.equal(
      modelMsgs?.[0]?.content,
      [
        '用户完成了选择：',
        '1. 选择数据库引擎：选择了「SQLite」',
        '2. 启用哪些附加模块？：选择了「审计日志」、「自动备份」',
        '3. 部署目标环境：写了「Kubernetes 集群」',
        '按这些选择继续，不要再问一遍。',
      ].join('\n'),
    );

    // Idempotent 200 replay (even in canonical order) emits no second event/delivery
    const replay = await postDecision(workId, card.id, { answers: expectedCanonical });
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), body);
    assert.equal(
      events.filter((event) => event.type === 'decision_resolved' && event.data.progressId === card.id).length,
      1,
    );
    assert.equal(
      (await rawEntries(epsilonDm)).filter((entry) => entry.kind === 'app.work-answer').length,
      1,
    );

    // 409 conflict when any sub-answer changes
    const conflict = await postDecision(workId, card.id, {
      answers: [
        { questionId: 'q1', optionId: 'o2' },
        { questionId: 'features', optionIds: ['o1', 'o3'] },
        { questionId: 'q3', text: 'Kubernetes 集群' },
      ],
    });
    assert.equal(conflict.status, 409);
    const conflictBody = (await conflict.json()) as { error: string; answer: { answers?: unknown } };
    assert.equal(conflictBody.error, '已经回答过');
    assert.deepEqual(conflictBody.answer.answers, expectedCanonical);
  } finally {
    unsub();
  }

  // Single-question card rejects answers
  const singleCard = await platform.reportToUser(
    {
      fromBotId: epsilon.id,
      conversationId: epsilonDm,
      text: '单题卡',
      kind: 'decision',
      options: [{ label: '是' }, { label: '否' }],
    },
    { now: Date.now() },
  );
  assert.equal(singleCard.ok, true);
  assert.equal(
    (
      await postDecision(workId, singleCard.progressId!, {
        answers: [{ questionId: 'q1', optionId: 'o1' }],
      })
    ).status,
    400,
  );
});

test('决定卡提问指引只出现在主对话提示词中，不出现在 subagent 与 work-order 快照', () => {
  const snapshotsDir = path.resolve('test/__snapshots__/prompts');
  const dmText = fs.readFileSync(path.join(snapshotsDir, 'assistant-dm.txt'), 'utf-8');
  const subagentText = fs.readFileSync(path.join(snapshotsDir, 'subagent.txt'), 'utf-8');
  const workOrderText = fs.readFileSync(path.join(snapshotsDir, 'work-order.txt'), 'utf-8');

  const marker = '挂出交互卡，不要在正文手写编号列表';
  const longBgMarker = '长背景先发在普通回复正文里';
  assert.equal(dmText.includes(marker), true);
  assert.equal(dmText.includes(longBgMarker), true);
  assert.equal(subagentText.includes(marker), false);
  assert.equal(subagentText.includes(longBgMarker), false);
  assert.equal(workOrderText.includes(marker), false);
  assert.equal(workOrderText.includes(longBgMarker), false);
  assert.equal(subagentText.includes('prompts/thread/dm.md'), false);
  assert.equal(subagentText.includes('调 report_to_user（decision）'), false);
  assert.equal(workOrderText.includes('调 report_to_user（decision）'), false);
});

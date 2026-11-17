import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { ConversationBusy } from '@earendil-works/pi-durable';

/**
 * C1-e / D149: continuing a private subagent (`spawn_subagent` with `continueId`).
 *
 * A **scripted model provider** is what makes a round genuinely "in flight": the provider refuses to answer until the
 * test says so, so "interject while the spec has not settled" is a real queued submission, not a sleep and not a forged
 * `LiveDoc.run`. The provider is routed by the **last** user message, which names the turn:
 *
 *   `HOLD:<key>`     — keep the response open; `release(key, text)` answers it later.
 *   `ANSWER:<text>`  — answer immediately with that text.
 *   (neither)        — answer `ok` (the parent dm's report turns).
 *
 * `conversationBusy` is the platform's real implementation (harness `LiveDoc` + `InboxDoc`): replacing it with a stub
 * would make the ordering cases green for the wrong reason.
 *
 * Case 1 is the observation the spec asks for **before** the product relies on it: does the parent's
 * `abort(ctx, { background: true })` reach a round that was started after the first one went terminal? It asserts that
 * `reached` is a boolean, never which — the guarantee is `cancelSubagent` on the row, not the tree abort.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-subagent-continue-'));
const data = path.join(root, 'data');
fs.mkdirSync(data, { recursive: true });
const log = (...args: unknown[]) => console.error('[subagent-continue]', ...args);

// ------------------------------------------------------------------ scripted provider
const held = new Map<string, http.ServerResponse>();
const callLog: { text: string; at: number }[] = [];

const sse = (res: http.ServerResponse) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
};
const chunk = (res: http.ServerResponse, delta: unknown, finish: string | null = null) =>
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-scripted',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'scripted-1',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`,
  );
const sendAnswer = (res: http.ServerResponse, text: string) => {
  sse(res);
  chunk(res, { role: 'assistant', content: text });
  chunk(res, {}, 'stop');
  res.write('data: [DONE]\n\n');
  res.end();
};
const sendError = (res: http.ServerResponse) => {
  res.writeHead(500, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'scripted provider failure', type: 'invalid_request_error' } }));
};

const messageText = (message: { content?: unknown } | undefined): string => {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) =>
        typeof part === 'string' ? part : typeof (part as { text?: string })?.text === 'string' ? (part as { text: string }).text : '',
      )
      .join('\n');
  }
  return '';
};

const lastUserText = (body: unknown): string => {
  const messages = (body as { messages?: { role?: string; content?: unknown }[] })?.messages ?? [];
  const users = messages.filter((message) => message.role === 'user');
  return messageText(users[users.length - 1]);
};

const marker = (text: string, name: string): string | undefined => {
  const match = new RegExp(`${name}:([^\\n]*)`).exec(text);
  return match ? match[1]!.trim() : undefined;
};

const provider = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', () => {
    let body: unknown = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // keep {} — answered below
    }
    const text = lastUserText(body);
    callLog.push({ text, at: Date.now() });
    const hold = marker(text, 'HOLD');
    if (hold) {
      held.set(hold, res);
      return;
    }
    if (marker(text, 'BREAK')) {
      sendError(res);
      return;
    }
    sendAnswer(res, marker(text, 'ANSWER') ?? 'ok');
  });
});
await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', () => resolve()));
const providerPort = (provider.address() as import('node:net').AddressInfo).port;

const modelsPath = path.join(root, 'models.json');
fs.writeFileSync(
  modelsPath,
  JSON.stringify({
    $schema: 'https://pi.agent/models.json',
    providers: {
      scripted: {
        name: 'Scripted provider',
        api: 'openai-completions',
        apiKey: 'sk-test',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        models: [{ id: 'scripted-1', name: 'Scripted 1', contextWindow: 100000 }],
      },
    },
  }),
  { mode: 0o600 },
);

process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = modelsPath;

const { platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');
const { createSubagentTask, migrateSubagentV1 } = await import('../src/runtime/subagent.js');
const { AppThread } = await import('../src/runtime/docs.js');

const ctx = BACKGROUND_CONTEXT;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

after(async () => {
  await platform.stop();
  provider.close();
  fs.rmSync(root, { recursive: true, force: true });
});

// ------------------------------------------------------------------ helpers
function waitFor(label: string, check: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const start = Date.now();
  return (async () => {
    while (Date.now() - start < ms) {
      if (await check()) return;
      await sleep(25);
    }
    assert.fail(`超时：${label}`);
  })();
}

/** Answer a request the provider is holding open. */
function release(key: string, text: string): void {
  const res = held.get(key);
  assert.ok(res, `没有挂起的请求 ${key}`);
  held.delete(key);
  sendAnswer(res, text);
}

const live = (status: string): boolean => status === 'queued' || status === 'running';
const runOf = (id: string) => platform.db.getSubagent(id)!;
const sessionOf = (id: string) => String(runOf(id).subagentConversationId);
const waitTerminal = async (id: string) => {
  await waitFor(`分身 #${id} 结束`, () => {
    const row = runOf(id);
    if (live(row.status)) return false;
    return row.status === 'cancelled' || (row.progress !== '排队中' && row.progress !== '执行中');
  });
};
const waitStatus = (id: string, status: string) => waitFor(`分身 #${id} 变成 ${status}`, () => runOf(id).status === status);

const bot = (name: string) =>
  platform.store.createBot({ name, model: { provider: 'scripted', modelId: 'scripted-1' } });
const dmOf = async (botId: string) => String((await platform.ensureDmThread(botId)).id);

const spawn = (conversationId: string, spec: string, title = spec.split(' ')[0]!) =>
  platform.work.spawnSubagent({ conversationId, spec, title });
const continueRun = (conversationId: string, continueId: string, spec: string, title = spec.split(' ')[0]!) =>
  platform.work.spawnSubagent({ conversationId, continueId, spec, title });

const transcript = (conversationId: string) => platform.transcript(conversationId, 500);
const botMessages = async (conversationId: string, needle: string) =>
  (await transcript(conversationId)).filter((entry) => entry.text.includes(needle));

interface SubmissionRow {
  id: number;
  conversationId: number;
  requestId: string;
  status: string;
}
/** Read `runtime.db` directly: submission ids are the durable ordering key (no timestamps in that table). */
function submissions(prefix: string): SubmissionRow[] {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    // Scan and filter in JS: request ids are stored JSON-quoted, and the table is tiny in a test.
    const rows = db.prepare('SELECT id, conversation_id, request_id, status FROM submissions ORDER BY id').all() as {
      id: number;
      conversation_id: number;
      request_id: string | null;
      status: string;
    }[];
    return rows
      .map((row) => ({
        id: Number(row.id),
        conversationId: Number(row.conversation_id),
        requestId: String(row.request_id ?? '').replace(/^"|"$/g, ''),
        status: String(row.status),
      }))
      .filter((row) => row.requestId.startsWith(prefix));
  } finally {
    db.close();
  }
}

// ------------------------------------------------------------------ 1. the observation (spec §5)
test('父会话 abort 是否打到终态后新开的一轮：只观测，不押产品', async () => {
  const alpha = bot('OBS-ALPHA');
  const alphaDm = await dmOf(alpha.id);

  const first = await spawn(alphaDm, 'OBS-R1 HOLD:obs-r1');
  assert.equal(first.ok, true, first.message);
  await waitFor('第一轮在跑', () => held.has('obs-r1'));
  release('obs-r1', 'OBS-R1-ANSWER 第一轮结论');
  await waitTerminal(first.runId!);
  assert.equal(runOf(first.runId!).status, 'completed');

  // Round 2 hangs: the round is genuinely in flight while the parent aborts.
  const second = await continueRun(alphaDm, first.runId!, 'OBS-R2 HOLD:obs-r2');
  assert.equal(second.ok, true, second.message);
  const round2 = second.runId!;
  await waitFor('第二轮在跑', () => held.has('obs-r2'));
  assert.notEqual(round2, first.runId);
  assert.equal(sessionOf(round2), sessionOf(first.runId!), '续用轮跑在同一个会话里');

  const parent = await platform.harnessInstance.conversation(conversationIdOf(alphaDm), ctx);
  assert.ok(parent, '父会话句柄');

  // No `background`: a background task is out of scope, so the running round must survive.
  await parent!.abort(ctx);
  await sleep(300);
  assert.equal(runOf(round2).status, 'running', '不带 background 的 abort 不停后台任务');

  // With `background`: this is the observation. `reached` is a boolean; the test does not assert which.
  await parent!.abort(ctx, { background: true });
  await sleep(500);
  const reached = !live(runOf(round2).status);
  const observed = `parent background abort reached=${reached}`;
  log(observed);

  // The product guarantee is the row, not the tree: cancel explicitly, then the session must be idle.
  if (runOf(round2).status !== 'cancelled') {
    const stopped = await platform.work.cancelSubagent({ runId: round2, fromBotId: alpha.id, reason: '观测收尾' });
    assert.equal(stopped.ok, true, `${observed} / ${stopped.message}`);
  }
  assert.equal(runOf(round2).status, 'cancelled', observed);
  await waitFor('子会话不再跑', async () => !(await platform.conversationBusy(sessionOf(round2))));

  // Both rounds stay in the ledger with their own status: history is not rewritten by the abort.
  assert.equal(runOf(first.runId!).status, 'completed', '历史行保持原终态');
});

// ------------------------------------------------------------------ 2. finished round → another round
test('已结束的分身再用 continueId：同一会话开新一轮，新行、新 runId、round+1', async () => {
  const alpha = bot('CONT-ALPHA');
  const alphaDm = await dmOf(alpha.id);

  const first = await spawn(alphaDm, 'CONT-R1 ANSWER:CONT-R1-ANSWER 第一轮结论');
  assert.equal(first.ok, true, first.message);
  await waitTerminal(first.runId!);
  const row1 = runOf(first.runId!);
  assert.equal(row1.status, 'completed');
  assert.equal(row1.continueOf, null, '第一轮没有前置行');
  assert.equal(row1.round, 1);
  const session = String(row1.subagentConversationId);

  const sessionsBefore = platform.db.listSubagents({ botId: alpha.id, limit: 100 }).length;
  const second = await continueRun(alphaDm, first.runId!, 'CONT-R2 ANSWER:CONT-R2-ANSWER 第二轮结论');
  assert.equal(second.ok, true, second.message);
  assert.match(second.message, /开第 2 轮/);
  assert.notEqual(second.runId, first.runId);
  await waitTerminal(second.runId!);

  const row2 = runOf(second.runId!);
  assert.equal(row2.status, 'completed');
  assert.equal(row2.continueOf, first.runId, 'continue_of 指向上一轮');
  assert.equal(row2.round, 2);
  assert.equal(row2.subagentConversationId, session, '复用同一个会话，不新建');
  assert.equal(platform.db.listSubagents({ botId: alpha.id, limit: 100 }).length, sessionsBefore + 1);

  // Two spec submissions in the same conversation, each with its own request id.
  const specs = submissions('subagent:').filter((row) => row.conversationId === conversationIdOf(session));
  assert.deepEqual(
    specs.map((row) => row.requestId),
    [`subagent:${first.runId}`, `subagent:${second.runId}`],
  );
  // Two reports into the parent, different request ids.
  const reports = submissions('subagent-report:').filter((row) => row.conversationId === conversationIdOf(alphaDm));
  assert.deepEqual(
    reports.map((row) => row.requestId).slice(-2),
    [`subagent-report:${first.runId}`, `subagent-report:${second.runId}`],
  );
  await waitFor('第二轮的回投落在父会话里', async () =>
    (await transcript(alphaDm)).some((entry) => entry.notice === 'subagent-done' && entry.text.includes('CONT-R2-ANSWER')),
  );

  // 12. the thread document still names the first round.
  const thread = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(session), ctx);
  assert.equal(thread?.taskId, first.runId, '线程文档上的 taskId 仍是第一轮');
  assert.equal(thread?.kind, 'task', '分身会话的线程类型（与工单会话一致）');
});

// ------------------------------------------------------------------ 3 + 4. live round → steer, ordering
test('运行中的分身：continueId 变成插话，不建行；插话先于回报，回报里是插话之后的回答', async () => {
  const alpha = bot('STEER-ALPHA');
  const alphaDm = await dmOf(alpha.id);

  const first = await spawn(alphaDm, 'STEER-R1 HOLD:steer-r1');
  assert.equal(first.ok, true, first.message);
  const runId = first.runId!;
  await waitFor('第一轮在跑', () => held.has('steer-r1'));
  await waitFor('平台认为会话在忙', async () => platform.conversationBusy(sessionOf(runId)));
  const rowsBefore = platform.db.listSubagents({ botId: alpha.id, limit: 100 }).length;
  const roundBefore = runOf(runId).round;

  const steered = await continueRun(alphaDm, runId, 'STEER-TEXT 把范围缩小到 C1-e ANSWER:STEER-ANSWER 插话后的结论');
  assert.equal(steered.ok, true, steered.message);
  assert.equal(steered.runId, runId, '插话不产生新 runId');
  assert.match(steered.message, /已插话到分身/);
  assert.match(steered.message, /（steer）|（followUp）/, '文案说清用哪一种提交');
  assert.match(steered.message, /已转到后台，完成后会回来/, '插话也要求收尾');
  assert.equal(platform.db.listSubagents({ botId: alpha.id, limit: 100 }).length, rowsBefore, '插话不建行');
  assert.equal(runOf(runId).round, roundBefore, '插话不增加 round');

  const interjections = submissions(`subagent-steer:${runId}:`);
  assert.equal(interjections.length, 1, '一条插话提交');
  assert.notEqual(interjections[0]!.status, 'done', '插话还排着（spec 未 settle）');

  // Let the spec turn finish: the queued interjection is answered in the same round, and only then does it report.
  release('steer-r1', 'STEER-R1-ANSWER spec 那轮的文本');
  await waitFor('插话被处理', () => callLog.some((call) => call.text.includes('STEER-TEXT')));
  await waitTerminal(runId);
  assert.equal(runOf(runId).status, 'completed');

  const reports = submissions(`subagent-report:${runId}`);
  assert.equal(reports.length, 1, '父会话只收到一条回报');
  await waitFor('插话在账上被结算', () => submissions(`subagent-steer:${runId}:`)[0]?.status === 'done');
  const notices = (await transcript(alphaDm)).filter((entry) => entry.notice === 'subagent-done');
  const mine = notices.filter((entry) => entry.text.includes(`#${runId}`));
  assert.equal(mine.length, 1, '一条回投');
  assert.match(mine[0]!.text, /STEER-ANSWER 插话后的结论/, '正文是插话之后的助手文本');
  assert.equal(mine[0]!.text.includes('spec 那轮的文本'), false, '回报不是 spec 那一轮的半截文本');
  assert.ok(reports[0]!.id > interjections[0]!.id, '回报提交晚于插话提交');
  // The interjection is in the session as an entry of its own.
  assert.equal((await botMessages(sessionOf(runId), 'STEER-TEXT')).length, 1);
});

// ------------------------------------------------------------------ 4b. the busy fallback（替身会话）
test('插话提交撞上 ConversationBusy：改发 followUp，文案说明已排队，requestId 不变', async () => {
  const work = platform.work as unknown as {
    steerSubagent(input: { runId: string; conversation: unknown; botId: string; text: string }): Promise<{
      ok: boolean;
      message: string;
      runId?: string;
    }>;
  };
  const attempts: { whenBusy?: string; requestId?: string }[] = [];
  const conversation = {
    submit: async (draft: { whenBusy?: string; requestId?: string }) => {
      attempts.push({ whenBusy: draft.whenBusy, requestId: draft.requestId });
      if (draft.whenBusy === 'steer') throw new ConversationBusy(1 as never);
      return { id: 1, status: 'queued' };
    },
  };

  const result = await work.steerSubagent({ runId: 'sa-stub', conversation, botId: 'bot-a', text: '插话正文' });
  assert.deepEqual(
    attempts.map((attempt) => attempt.whenBusy),
    ['steer', 'followUp'],
    '插话被拒后改发排队',
  );
  assert.equal(attempts[0]!.requestId, attempts[1]!.requestId, '同一个幂等键，不是第二条消息');
  assert.match(String(attempts[0]!.requestId), /^subagent-steer:sa-stub:/);
  assert.equal(result.ok, true);
  assert.equal(result.runId, 'sa-stub', 'details.runId 仍是被插的那个');
  assert.match(result.message, /已插话到分身 #sa-stub（followUp）/);
  assert.match(result.message, /它会在这一轮结束后被处理/);
  assert.match(result.message, /分身正忙，已改为排队，不会插进当前工具轮/);
});

// ------------------------------------------------------------------ 5. terminal parent work order
test('父会话是已终态的工单：拒绝续用，也不写新行', async () => {
  const alpha = bot('WORKORDER-ALPHA');
  const beta = bot('WORKORDER-BETA');
  const alphaDm = await dmOf(alpha.id);

  const assigned = await platform.assignTask({ fromConversationId: alphaDm, toBotId: beta.id, title: '先结束', spec: 'WO-SPEC' });
  assert.equal(assigned.ok, true, assigned.message);
  const taskId = assigned.task!.id;
  await waitFor('工单记下会话', () => Boolean(platform.db.getTask(taskId)?.taskConversationId));
  const session = String(platform.db.getTask(taskId)!.taskConversationId);
  await waitTerminalTask(taskId);

  const spawned = await spawn(session, 'WO-R1 HOLD:wo-r1');
  assert.equal(spawned.ok, true, spawned.message);
  await waitFor('分身在建会话', () => held.has('wo-r1'));
  release('wo-r1', 'WO-R1-ANSWER 第一轮');
  await waitTerminal(spawned.runId!);

  const rowsBefore = platform.db.listSubagents({ botId: alpha.id, limit: 100 }).length;
  const refused = await continueRun(session, spawned.runId!, 'WO-R2 应该被拒');
  assert.equal(refused.ok, false);
  assert.match(refused.message, /任务已经结束/);
  assert.equal(platform.db.listSubagents({ botId: alpha.id, limit: 100 }).length, rowsBefore, '没有新行');
  const sessionEntries = await transcript(String(runOf(spawned.runId!).subagentConversationId));
  assert.equal(sessionEntries.some((entry) => entry.text.includes('WO-R2')), false, '子会话没有新 input');
});

async function waitTerminalTask(taskId: string): Promise<void> {
  await waitFor(`工单 #${taskId} 结束`, () => {
    const status = platform.db.getTask(taskId)!.status;
    return status !== 'queued' && status !== 'running';
  });
}

// ------------------------------------------------------------------ 6. session gone
test('子会话已经不在：拒绝续用，不新建会话顶上', async () => {
  const alpha = bot('GONE-ALPHA');
  const alphaDm = await dmOf(alpha.id);
  const spawned = await spawn(alphaDm, 'GONE-R1 ANSWER:GONE-R1-ANSWER 第一轮');
  assert.equal(spawned.ok, true, spawned.message);
  await waitTerminal(spawned.runId!);

  const row = runOf(spawned.runId!);
  platform.db.upsertSubagent({ ...row, subagentConversationId: '990099' });

  const rowsBefore = platform.db.listSubagents({ botId: alpha.id, limit: 100 }).length;
  const refused = await continueRun(alphaDm, spawned.runId!, 'GONE-R2 应该被拒');
  assert.equal(refused.ok, false);
  assert.match(refused.message, /会话已经不在了/);
  assert.equal(platform.db.listSubagents({ botId: alpha.id, limit: 100 }).length, rowsBefore, '没有新行');
  assert.equal(platform.db.listSubagents({ botId: alpha.id, limit: 100 }).some((entry) => entry.subagentConversationId === '990099'), true);
});

// ------------------------------------------------------------------ 7. three continuations, chain
test('连续续用三次：round 1→4，每行 continue_of 是紧邻的上一行；取消与失败都不删会话', async () => {
  const alpha = bot('CHAIN-ALPHA');
  const alphaDm = await dmOf(alpha.id);

  const r1 = await spawn(alphaDm, 'CHAIN-R1 ANSWER:CHAIN-R1-ANSWER 一');
  assert.equal(r1.ok, true, r1.message);
  await waitTerminal(r1.runId!);
  const session = sessionOf(r1.runId!);

  // round 2: cancel while it runs.
  const r2 = await continueRun(alphaDm, r1.runId!, 'CHAIN-R2 HOLD:chain-r2');
  assert.equal(r2.ok, true, r2.message);
  await waitFor('第二轮在跑', () => held.has('chain-r2'));
  const cancelled = await platform.work.cancelSubagent({ runId: r2.runId!, fromBotId: alpha.id, reason: '测试取消' });
  assert.equal(cancelled.ok, true, cancelled.message);
  await waitStatus(r2.runId!, 'cancelled');
  held.delete('chain-r2');

  // round 3: the provider fails the turn → the row is `failed`.
  const r3 = await continueRun(alphaDm, r2.runId!, 'CHAIN-R3 BREAK:1 no-answer');
  assert.equal(r3.ok, true, r3.message);
  await waitTerminal(r3.runId!);
  assert.equal(runOf(r3.runId!).status, 'failed');

  // round 4: answers again, in the same session as rounds 1–3.
  const r4 = await continueRun(alphaDm, r3.runId!, 'CHAIN-R4 ANSWER:CHAIN-R4-ANSWER 四');
  assert.equal(r4.ok, true, r4.message);
  await waitTerminal(r4.runId!);
  assert.equal(runOf(r4.runId!).status, 'completed');

  const chain = [r1.runId!, r2.runId!, r3.runId!, r4.runId!];
  assert.deepEqual(
    chain.map((id) => runOf(id!).round),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    chain.map((id) => runOf(id!).continueOf),
    [null, r1.runId, r2.runId, r3.runId],
    '每行指向紧邻的上一行，不是第一轮',
  );
  assert.deepEqual(
    chain.map((id) => runOf(id!).subagentConversationId),
    [session, session, session, session],
    '取消与失败都不换会话',
  );
});

// ------------------------------------------------------------------ 8. permissions
test('别的会话、别的 Bot、工单 id 来续用：各自命中对应文案，看板与分身行都不变', async () => {
  const alpha = bot('PERM-ALPHA');
  const beta = bot('PERM-BETA');
  const other = bot('PERM-OTHER');
  const alphaDm = await dmOf(alpha.id);
  const otherDm = await dmOf(other.id);

  const spawned = await spawn(alphaDm, 'PERM-R1 ANSWER:PERM-R1-ANSWER 一');
  assert.equal(spawned.ok, true, spawned.message);
  await waitTerminal(spawned.runId!);
  const runId = spawned.runId!;

  const refusedOtherSession = await continueRun(otherDm, runId, 'PERM-R2 别的会话');
  assert.equal(refusedOtherSession.ok, false);
  assert.match(refusedOtherSession.message, /不属于当前 Bot/, '别的 Bot 先撞 Bot 检查（规则 5 在 6 前）');

  const refusedOtherBot = await continueRun(otherDm, runId, 'PERM-R3 别的 Bot');
  assert.equal(refusedOtherBot.ok, false);
  assert.match(refusedOtherBot.message, /不属于当前 Bot/);

  const asTask = await platform.assignTask({ fromConversationId: alphaDm, toBotId: beta.id, title: '拿工单 id 续用', spec: 'PERM-WO' });
  assert.equal(asTask.ok, true, asTask.message);
  const refusedWorkOrder = await continueRun(alphaDm, asTask.task!.id, 'PERM-R5 工单 id');
  assert.equal(refusedWorkOrder.ok, false);
  assert.match(refusedWorkOrder.message, /这是任务/);

  // A conversation of the same bot that did not open this run: a work order executed by alpha.
  const inbound = await platform.assignTask({ fromConversationId: otherDm, toBotId: alpha.id, title: '给 alpha 的工单', spec: 'PERM-IN' });
  assert.equal(inbound.ok, true, inbound.message);
  await waitFor('入站工单记下会话', () => Boolean(platform.db.getTask(inbound.task!.id)?.taskConversationId));
  const inboundSession = String(platform.db.getTask(inbound.task!.id)!.taskConversationId);
  const refusedSameBotOtherConversation = await continueRun(inboundSession, runId, 'PERM-R7 同 Bot 另一个会话');
  assert.equal(refusedSameBotOtherConversation.ok, false);
  assert.match(refusedSameBotOtherConversation.message, /只有开出分身/);

  const refusedMissing = await continueRun(alphaDm, 'sa-does-not-exist', 'PERM-R6 不存在');
  assert.equal(refusedMissing.ok, false);
  assert.match(refusedMissing.message, /没有分身/);

  assert.equal(runOf(runId).status, 'completed', '分身行不变');
  assert.equal(platform.db.getTask(asTask.task!.id)!.title, '拿工单 id 续用');
});

// ------------------------------------------------------------------ 9. non-tip + quota
test('不是最新一轮就拒绝；插话不占名额，开新一轮占名额', async () => {
  const alpha = bot('QUOTA-ALPHA');
  const alphaDm = await dmOf(alpha.id);

  const r1 = await spawn(alphaDm, 'QUOTA-R1 ANSWER:QUOTA-R1-ANSWER 一');
  assert.equal(r1.ok, true, r1.message);
  await waitTerminal(r1.runId!);

  const r2 = await continueRun(alphaDm, r1.runId!, 'QUOTA-R2 HOLD:quota-r2');
  assert.equal(r2.ok, true, r2.message);
  await waitFor('第二轮在跑', () => held.has('quota-r2'));

  const stale = await continueRun(alphaDm, r1.runId!, 'QUOTA-STALE 用第一轮 id');
  assert.equal(stale.ok, false);
  assert.match(stale.message, /不是最新一轮/);
  assert.match(stale.message, new RegExp(`#${r2.runId}`));
  assert.equal((await botMessages(sessionOf(r1.runId!), 'QUOTA-STALE')).length, 0, '不插话');

  // An interjection takes no slot: the same live round accepts another one while the quota is full.
  const runningBefore = platform.db.countRunningSubagents(alpha.id);
  const steered = await continueRun(alphaDm, r2.runId!, 'QUOTA-STEER 插话不占名额');
  assert.equal(steered.ok, true, steered.message);
  assert.match(steered.message, /已插话到分身/);
  assert.equal(platform.db.countRunningSubagents(alpha.id), runningBefore, '插话不增加在跑分身数');

  // Finish it, then fill the quota by hand: a *new round* needs a slot, an interjection does not.
  release('quota-r2', 'QUOTA-R2-ANSWER 第二轮结论');
  await waitTerminal(r2.runId!);

  // Two finished rounds are not "running", so no slot problem: prove the refusal with a manually filled quota.
  for (const id of ['sa-quota-a', 'sa-quota-b']) {
    platform.db.upsertSubagent({
      id,
      botId: alpha.id,
      parentConversationId: alphaDm,
      subagentConversationId: null,
      runtimeTaskId: null,
      continueOf: null,
      round: 1,
      title: id,
      spec: 'quota',
      status: 'running',
      progress: '占位',
      result: '',
      error: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      completedAt: null,
    });
  }
  const refused = await continueRun(alphaDm, r2.runId!, 'QUOTA-R4 应该被满员拒');
  assert.equal(refused.ok, false);
  assert.match(refused.message, /已经有 2 个分身在跑（并发上限 2）/);
  assert.equal(platform.db.getSubagent('sa-quota-a')!.status, 'running');
  for (const id of ['sa-quota-a', 'sa-quota-b']) {
    platform.db.upsertSubagent({ ...platform.db.getSubagent(id)!, status: 'cancelled', progress: '清理', updatedAt: Date.now(), completedAt: Date.now() });
  }
});

// ------------------------------------------------------------------ 10. cancel a continuation round
test('取消续用轮：该行 cancelled、历史行不动、会话里的提交被 abort', async () => {
  const alpha = bot('CANCEL-ALPHA');
  const alphaDm = await dmOf(alpha.id);

  const r1 = await spawn(alphaDm, 'CANCEL-R1 ANSWER:CANCEL-R1-ANSWER 一');
  assert.equal(r1.ok, true, r1.message);
  await waitTerminal(r1.runId!);

  const r2 = await continueRun(alphaDm, r1.runId!, 'CANCEL-R2 HOLD:cancel-r2');
  assert.equal(r2.ok, true, r2.message);
  await waitFor('第二轮在跑', () => held.has('cancel-r2'));

  const stopped = await platform.work.cancelSubagent({ runId: r2.runId!, fromBotId: alpha.id, reason: '测试取消' });
  assert.equal(stopped.ok, true, stopped.message);
  await waitStatus(r2.runId!, 'cancelled');
  assert.equal(runOf(r1.runId!).status, 'completed', '历史行保持原终态');
  await waitFor('会话不再忙', async () => !(await platform.conversationBusy(sessionOf(r1.runId!))));
  const spec = submissions(`subagent:${r2.runId}`)[0];
  assert.ok(spec, '第二轮有自己的 spec 提交');
  assert.equal(spec!.status !== 'queued', true, '提交已收敛（abort 到位）');
  held.delete('cancel-r2');

  // A later round still uses the same session: cancelling does not throw it away.
  const r3 = await continueRun(alphaDm, r2.runId!, 'CANCEL-R3 ANSWER:CANCEL-R3-ANSWER 三');
  assert.equal(r3.ok, true, r3.message);
  await waitTerminal(r3.runId!);
  assert.equal(sessionOf(r3.runId!), sessionOf(r1.runId!));
});

// ------------------------------------------------------------------ 11. migrate v1 → v2
test('app.subagent_run v1 → v2 的 migrate：三条合法夹具，缺 startedAt 与 fromVersion=2 必须抛', () => {
  const input = {
    runId: 'sa-migrate',
    title: '迁移',
    spec: 'spec',
    botId: 'bot-a',
    parentConversationId: '1',
    timeoutMin: 30,
  } as never;

  assert.deepEqual(migrateSubagentV1(input, { phase: 'open' } as never, 1), {
    input: { runId: 'sa-migrate', title: '迁移', spec: 'spec', botId: 'bot-a', parentConversationId: '1', timeoutMin: 30 },
    checkpoint: { phase: 'open' },
  });

  const run = migrateSubagentV1(input, { phase: 'run', subagentConversationId: '42', startedAt: 1700 } as never, 1);
  assert.deepEqual(run.checkpoint, { phase: 'run', subagentConversationId: '42', startedAt: 1700 }, '留在 run，不改写成 drain');

  const report = migrateSubagentV1(
    input,
    { phase: 'report', subagentConversationId: '42', answer: '结论', status: 'completed' } as never,
    1,
  );
  assert.deepEqual(report.checkpoint, { phase: 'report', subagentConversationId: '42', answer: '结论', status: 'completed' });
  // `answer` that is not a string falls back to ''.
  const noAnswer = migrateSubagentV1(input, { phase: 'report', subagentConversationId: '42', answer: null, status: 'failed' } as never, 1);
  assert.deepEqual((noAnswer.checkpoint as { answer: string }).answer, '');

  // Extra input keys are dropped; `reusedConversationId` is never invented.
  const extra = migrateSubagentV1({ ...(input as object), workerConversationId: '9', fresh: true } as never, { phase: 'open' } as never, 1);
  assert.equal('reusedConversationId' in extra.input, false);
  assert.equal('workerConversationId' in (extra.input as object), false);

  assert.throws(() => migrateSubagentV1(input, { phase: 'run', subagentConversationId: '42' } as never, 1), /startedAt/);
  assert.throws(
    () => migrateSubagentV1(input, { phase: 'run', subagentConversationId: '42', startedAt: 1 } as never, 2),
    /不支持从版本 2/,
  );
  assert.throws(() => migrateSubagentV1(input, { phase: 'drain', subagentConversationId: '42', startedAt: 1 } as never, 1), /不认识/);
  assert.throws(
    () => migrateSubagentV1(input, { phase: 'report', subagentConversationId: '42', answer: '', status: 'nope' } as never, 1),
    /status/,
  );
  assert.throws(() => migrateSubagentV1({ runId: 'x' } as never, { phase: 'open' } as never, 1), /缺少/);
  assert.throws(
    () => migrateSubagentV1({ ...(input as object), timeoutMin: '30' } as never, { phase: 'open' } as never, 1),
    /timeoutMin/,
  );
});

test('app.subagent_run 定义本身就是 v2，并且带 migrate', () => {
  const definition = createSubagentTask({} as never);
  assert.equal(definition.definition.version, 2);
  assert.equal(typeof definition.definition.migrate, 'function');
});

// ------------------------------------------------------------------ 12. messageSubagent & messageTask guidance
test('message_task 收到分身 runId 或会话 id 时按归属引导：原会话引导 spawn_subagent(continueId)，其他会话/Bot 拒绝', async () => {
  const alpha = bot('GUIDE-ALPHA');
  const beta = bot('GUIDE-BETA');
  const alphaDm = await dmOf(alpha.id);
  const betaDm = await dmOf(beta.id);

  const spawned = await spawn(alphaDm, 'GUIDE-R1 ANSWER:GUIDE-R1-ANSWER 一');
  assert.equal(spawned.ok, true, spawned.message);
  await waitTerminal(spawned.runId!);
  const runId = spawned.runId!;
  const subConvId = sessionOf(runId);

  const byRunId = await platform.messageTask({
    taskId: runId,
    text: '补充条件',
    mode: 'steer',
    fromBotId: alpha.id,
    fromConversationId: alphaDm,
  });
  assert.equal(byRunId.ok, false);
  assert.match(byRunId.message, /私有分身/);
  assert.match(byRunId.message, /spawn_subagent/);
  assert.match(byRunId.message, new RegExp(`continueId="${runId}"`));

  const byConvId = await platform.messageTask({
    taskId: subConvId,
    text: '补充条件',
    mode: 'steer',
    fromBotId: alpha.id,
    fromConversationId: alphaDm,
  });
  assert.equal(byConvId.ok, false);
  assert.match(byConvId.message, new RegExp(`continueId="${runId}"`));

  // 其他 Bot 调用：不能引导它去调 continueId
  const otherBot = await platform.messageTask({
    taskId: runId,
    text: '跨 Bot 追加',
    mode: 'steer',
    fromBotId: beta.id,
    fromConversationId: betaDm,
  });
  assert.equal(otherBot.ok, false);
  assert.match(otherBot.message, /属于其他 Bot 或其他会话的私有分身/);
  assert.equal(otherBot.message.includes('continueId='), false);

  // 同一 Bot 的其他会话调用（例如 alpha 执行一张入站工单）：同样不能引导
  const inbound = await platform.assignTask({
    fromConversationId: betaDm,
    toBotId: alpha.id,
    title: '给 alpha 的任务',
    spec: 'GUIDE-IN',
  });
  assert.equal(inbound.ok, true, inbound.message);
  await waitFor('入站任务记下会话', () => Boolean(platform.db.getTask(inbound.task!.id)?.taskConversationId));
  const inboundSession = String(platform.db.getTask(inbound.task!.id)!.taskConversationId);
  await waitTerminalTask(inbound.task!.id);
  const sameBotOtherConv = await platform.messageTask({
    taskId: runId,
    text: '同 Bot 跨会话追加',
    mode: 'steer',
    fromBotId: alpha.id,
    fromConversationId: inboundSession,
  });
  assert.equal(sameBotOtherConv.ok, false);
  assert.match(sameBotOtherConv.message, /属于其他 Bot 或其他会话的私有分身/);
  assert.equal(sameBotOtherConv.message.includes('continueId='), false);
});

test('platform.messageSubagent：直接对运行中分身追加指示（steer 与 followUp），drain 完成后把最新结论回投父会话', async () => {
  const alpha = bot('UIMSG-ALPHA');
  const alphaDm = await dmOf(alpha.id);

  const first = await spawn(alphaDm, 'UIMSG-R1 HOLD:ui-steer');
  assert.equal(first.ok, true, first.message);
  const runId = first.runId!;
  await waitFor('第一轮在跑', () => held.has('ui-steer'));
  await waitFor('平台认为分身会话在忙', async () => platform.conversationBusy(sessionOf(runId)));
  const rowsBefore = platform.db.listSubagents({ botId: alpha.id, limit: 100 }).length;
  const roundBefore = runOf(runId).round;

  const appended = await platform.messageSubagent({
    runId,
    text: 'UI-STEER-TEXT 用户控制台追加条件 HOLD:ui-follow',
    mode: 'steer',
  });
  assert.equal(appended.ok, true, appended.message);
  assert.equal(appended.runId, runId);
  assert.match(appended.message, new RegExp(`已向分身 #${runId} 追加指示（(steer|followUp)）`));
  assert.equal(appended.message.includes('已转到后台'), false, '用户控制台文案不附带 bot 侧转后台提示');
  assert.equal(platform.db.listSubagents({ botId: alpha.id, limit: 100 }).length, rowsBefore, '追加指示不建新行');
  assert.equal(runOf(runId).round, roundBefore, '追加指示不增加 round');

  release('ui-steer', 'UIMSG-R1-ANSWER 首轮半截输出');
  await waitFor('steer 追加指示被处理', () => held.has('ui-follow'));

  const followed = await platform.messageSubagent({
    runId,
    text: 'UI-FOLLOW-TEXT 第二条排队追加 ANSWER:UI-FOLLOW-ANSWER 最终结论',
    mode: 'followUp',
  });
  assert.equal(followed.ok, true, followed.message);
  assert.match(followed.message, new RegExp(`已向分身 #${runId} 追加指示（followUp）`));

  const interjections = submissions(`subagent-steer:${runId}:`);
  assert.equal(interjections.length, 2);

  release('ui-follow', 'UIMSG-STEER-ANSWER 插话阶段输出');
  await waitFor('followUp 追加指示被处理', () => callLog.some((call) => call.text.includes('UI-FOLLOW-TEXT')));
  await waitTerminal(runId);
  assert.equal(runOf(runId).status, 'completed');

  const mine = (await transcript(alphaDm)).filter(
    (entry) => entry.notice === 'subagent-done' && entry.text.includes(`#${runId}`),
  );
  assert.equal(mine.length, 1);
  assert.match(mine[0]!.text, /UI-FOLLOW-ANSWER 最终结论/);
  assert.equal((await botMessages(sessionOf(runId), 'UI-STEER-TEXT')).length, 1);
  assert.equal((await botMessages(sessionOf(runId), 'UI-FOLLOW-TEXT')).length, 1);
});

test('排队中（round 2）与会话已空闲窗口：messageSubagent 与 spawn_subagent(continueId) 均拒绝，不抢跑也不起孤儿回合', async () => {
  const alpha = bot('RACE-ALPHA');
  const alphaDm = await dmOf(alpha.id);

  const r1 = await spawn(alphaDm, 'RACE-R1 ANSWER:RACE-R1-ANSWER 一');
  assert.equal(r1.ok, true, r1.message);
  await waitTerminal(r1.runId!);
  const subConv = sessionOf(r1.runId!);

  // 造一个 round=2 但尚在 queued 状态的续用行（已复用 subagentConversationId，会话此刻空闲）
  const now = Date.now();
  const queuedR2 = 'sa-queued-round2-guard';
  platform.db.upsertSubagent({
    id: queuedR2,
    botId: alpha.id,
    parentConversationId: alphaDm,
    subagentConversationId: subConv,
    runtimeTaskId: null,
    continueOf: r1.runId!,
    round: 2,
    title: '排队中的第2轮',
    spec: 'spec',
    status: 'queued',
    progress: '排队中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });

  const callsBefore = callLog.length;
  const uiQueued = await platform.messageSubagent({ runId: queuedR2, text: 'QUEUE-SHOULD-NOT-RUN' });
  assert.equal(uiQueued.ok, false);
  assert.match(uiQueued.message, /排队等待启动/);

  const botQueued = await continueRun(alphaDm, queuedR2, 'BOT-QUEUE-SHOULD-NOT-RUN');
  assert.equal(botQueued.ok, false);
  assert.match(botQueued.message, /排队等待启动/);
  assert.equal((await botMessages(subConv, 'SHOULD-NOT-RUN')).length, 0, 'queued 时绝不能把追加指示写进空闲会话');

  // 模拟 DB 仍为 running 但会话已进入空闲的竞态窗口：whenIdle: 'reject' 阻止拉起孤儿回合
  platform.db.upsertSubagent({ ...runOf(queuedR2), status: 'running', progress: '执行中' });
  const idleUi = await platform.messageSubagent({ runId: queuedR2, text: 'ORPHAN-UI-SHOULD-NOT-RUN' });
  assert.equal(idleUi.ok, false);
  assert.match(idleUi.message, /未在执行或已结束/);

  const idleBot = await continueRun(alphaDm, queuedR2, 'ORPHAN-BOT-SHOULD-NOT-RUN');
  assert.equal(idleBot.ok, false);
  assert.match(idleBot.message, /正在收尾或已结束/);
  assert.equal(callLog.length, callsBefore, '空闲拒绝后绝不能触发模型调用');

  platform.db.upsertSubagent({ ...runOf(queuedR2), status: 'cancelled', completedAt: Date.now() });
});

test('platform.messageSubagent：所属工单已终态时拒绝追加指示', async () => {
  const alpha = bot('UITERM-ALPHA');
  const beta = bot('UITERM-BETA');
  const alphaDm = await dmOf(alpha.id);

  const assigned = await platform.assignTask({
    fromConversationId: alphaDm,
    toBotId: beta.id,
    title: '父工单先结束',
    spec: 'UITERM-WO',
  });
  assert.equal(assigned.ok, true, assigned.message);
  const taskId = assigned.task!.id;
  await waitFor('工单记下会话', () => Boolean(platform.db.getTask(taskId)?.taskConversationId));
  const woSession = String(platform.db.getTask(taskId)!.taskConversationId);
  await waitTerminalTask(taskId);

  const now = Date.now();
  const subRunId = 'sa-parent-terminal-check';
  platform.db.upsertSubagent({
    id: subRunId,
    botId: beta.id,
    parentConversationId: woSession,
    subagentConversationId: woSession,
    runtimeTaskId: null,
    continueOf: null,
    round: 1,
    title: '终态父工单校验',
    spec: 'spec',
    status: 'running',
    progress: '执行中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });

  const refused = await platform.messageSubagent({ runId: subRunId, text: '补充条件' });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /所属任务已经结束/);
});


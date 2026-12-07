import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-card-terminate-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-card-terminate-data-'));
const modelsFile = path.join(home, '.pi', 'agent', 'models.json');
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = modelsFile;

interface OpenAiMessage {
  role: string;
  content?: string | Array<{ type?: string; text?: string }>;
}

function messageText(msg: OpenAiMessage): string {
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((part) => part.text ?? '').join('\n');
  }
  return '';
}

function writeSseText(res: http.ServerResponse, text: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const base = { id: `chunk-${Date.now()}`, object: 'chat.completion.chunk', created: 0, model: 'fake-1' };
  res.write(
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`,
  );
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeSseToolCalls(
  res: http.ServerResponse,
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const base = { id: `chunk-${Date.now()}`, object: 'chat.completion.chunk', created: 0, model: 'fake-1' };
  calls.forEach((call, index) => {
    res.write(
      `data: ${JSON.stringify({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              ...(index === 0 ? { role: 'assistant' } : {}),
              tool_calls: [
                {
                  index,
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: JSON.stringify(call.args) },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
  });
  res.write(
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

let llmRequests = 0;
let callCounter = 0;
/** User-turn texts that produced a model text reply (not a tool call). Used to assert resume order. */
const answeredUserTurns: string[] = [];

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    llmRequests += 1;
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages?: OpenAiMessage[] };
    const messages = body.messages ?? [];
    const last = messages.at(-1);

    if (last?.role === 'tool') {
      // Should NEVER be reached for standalone request_secret or DM report_to_user(decision),
      // because control.terminate ends the round at the tool boundary.
      writeSseText(res, `SURPRISE_TRAILING_TEXT:${messageText(last).slice(0, 40)}`);
      return;
    }

    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const userText = lastUser ? messageText(lastUser) : '';

    if (userText.includes('用户已安全提供凭据 EXA_API_KEY')) {
      answeredUserTurns.push(userText);
      writeSseText(res, '已拿到凭据并完成后续配置。');
      return;
    }

    if (userText.includes('用户选择了「方案 A」')) {
      answeredUserTurns.push(userText);
      writeSseText(res, '好的，按方案 A 继续。');
      return;
    }

    if (userText.includes('QUEUED_FOLLOWUP')) {
      answeredUserTurns.push(userText);
      writeSseText(res, '开始处理排队对话。');
      return;
    }

    if (userText.includes('TEXT_CLOSES_CARD')) {
      answeredUserTurns.push(userText);
      writeSseText(res, '已按文字回复继续。');
      return;
    }

    if (userText.includes('ASK_SECRET')) {
      writeSseToolCalls(res, [
        {
          id: `tc_${++callCounter}`,
          name: 'request_secret',
          args: {
            name: 'EXA_API_KEY',
            label: 'Exa API Key',
            reason: '用于给 exa MCP 加鉴权，仅在本地以 0600 权限落盘，不进日志与提示词。',
          },
        },
      ]);
      return;
    }

    if (userText.includes('ASK_DECISION')) {
      writeSseToolCalls(res, [
        {
          id: `tc_${++callCounter}`,
          name: 'report_to_user',
          args: {
            kind: 'decision',
            text: '请选择一个配置方式',
            options: [
              { id: 'opt-a', label: '方案 A', description: '推荐做法' },
              { id: 'opt-b', label: '方案 B', description: '保守做法' },
            ],
          },
        },
      ]);
      return;
    }

    if (userText.includes('SEND_PROGRESS')) {
      writeSseToolCalls(res, [
        {
          id: `tc_${++callCounter}`,
          name: 'report_to_user',
          args: {
            kind: 'progress',
            text: '阶段进度更新',
          },
        },
      ]);
      return;
    }

    writeSseText(res, '收到。');
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const port = (provider.address() as { port: number }).port;
fs.mkdirSync(path.dirname(modelsFile), { recursive: true });
fs.writeFileSync(
  modelsFile,
  JSON.stringify({
    providers: {
      fake: {
        name: 'Fake',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: 'openai-completions',
        apiKey: 'test-key',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
      },
    },
  }),
);

const { Platform } = await import('../src/runtime/platform.js');
const { registerThreads } = await import('../src/routes/threads.js');
const { listBotSecrets } = await import('../src/domain/secrets.js');
const { saveSecurityPolicy } = await import('../src/domain/security.js');

saveSecurityPolicy({ preset: 'standard' });

const fakeModel = { provider: 'fake', modelId: 'fake-1' };
const platform = new Platform();
await platform.start();

async function waitFor<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

after(async () => {
  await platform.stop();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

test('request_secret in DM terminates the turn after 1 LLM request with no trailing text, and resumes on submit', async () => {
  const bot = platform.store.createBot({ name: 'SecretTerminateBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);

  const reqBefore = llmRequests;
  await platform.sendUserMessage({ botId: bot.id, text: 'ASK_SECRET' });

  const entriesAfterCard = await waitFor(async () => {
    const items = await platform.transcript(convId);
    if (!items.some((e) => e.role === 'secret-request')) return false;
    const live = await platform.liveState(convId);
    return live.waitingForUser ? items : false;
  }, 'secret-request card held for user');

  assert.equal(llmRequests - reqBefore, 1, 'request_secret must end the turn with only 1 LLM request');
  assert.equal(
    entriesAfterCard.some((e) => e.role === 'assistant' && e.text.includes('SURPRISE_TRAILING_TEXT')),
    false,
    'model must not be called again to emit trailing text below the secret card',
  );

  const card = entriesAfterCard.find((e) => e.role === 'secret-request');
  assert.ok(card?.secretRequest?.id, 'secretRequest card id exists');

  const submitRes = await platform.secretRequests.submitSecretRequest({
    id: card.secretRequest.id,
    value: 'exa_test_secret_1234',
  });
  assert.equal(submitRes.status, 200);

  const entriesAfterResume = await waitFor(async () => {
    const live = await platform.liveState(convId);
    if (live.running) return false;
    const items = await platform.transcript(convId);
    return items.some((e) => e.role === 'assistant' && e.text.includes('已拿到凭据并完成后续配置')) ? items : false;
  }, 'resumed turn after secret submit');

  assert.ok(entriesAfterResume.some((e) => e.role === 'assistant' && e.text.includes('已拿到凭据并完成后续配置')));
});

test('report_to_user(decision) in DM terminates the turn after 1 LLM request with no trailing text, and resumes on answer', async () => {
  const bot = platform.store.createBot({ name: 'DecisionTerminateBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);

  const reqBefore = llmRequests;
  await platform.sendUserMessage({ botId: bot.id, text: 'ASK_DECISION' });

  const entriesAfterCard = await waitFor(async () => {
    const items = await platform.transcript(convId);
    if (!items.some((e) => e.role === 'work-progress' && e.progressKind === 'decision')) return false;
    const live = await platform.liveState(convId);
    return live.waitingForUser ? items : false;
  }, 'decision card held for user');

  assert.equal(llmRequests - reqBefore, 1, 'DM decision card must end the turn with only 1 LLM request');
  assert.equal(
    entriesAfterCard.some((e) => e.role === 'assistant' && e.text.includes('SURPRISE_TRAILING_TEXT')),
    false,
    'model must not be called again to emit trailing text below the decision card',
  );

  const card = entriesAfterCard.find((e) => e.role === 'work-progress' && e.progressKind === 'decision');
  assert.ok(card?.id, 'decision card id exists');

  const answerRes = await platform.answerWorkDecision({
    workId: `dm:${convId}`,
    progressId: card.id,
    optionId: 'opt-a',
  });
  assert.equal(answerRes.status, 200);

  const entriesAfterResume = await waitFor(async () => {
    const live = await platform.liveState(convId);
    if (live.running) return false;
    const items = await platform.transcript(convId);
    return items.some((e) => e.role === 'assistant' && e.text.includes('好的，按方案 A 继续')) ? items : false;
  }, 'resumed turn after decision answer');

  assert.ok(entriesAfterResume.some((e) => e.role === 'assistant' && e.text.includes('好的，按方案 A 继续')));
});

test('report_to_user(progress) in DM is rejected without writing work-progress and continues to normal reply', async () => {
  const bot = platform.store.createBot({ name: 'ProgressNoTerminateBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);

  const reqBefore = llmRequests;
  await platform.sendUserMessage({ botId: bot.id, text: 'SEND_PROGRESS' });

  const entries = await waitFor(async () => {
    const live = await platform.liveState(convId);
    if (live.running) return false;
    const items = await platform.transcript(convId);
    return items.some((e) => e.role === 'assistant' && e.text.includes('SURPRISE_TRAILING_TEXT')) ? items : false;
  }, 'progress round completed with follow-up LLM turn');

  assert.equal(llmRequests - reqBefore, 2, 'rejected non-decision report_to_user must continue to a second LLM request');
  assert.equal(
    entries.some((e) => e.role === 'work-progress' && e.progressKind === 'progress'),
    false,
    'DM non-decision report_to_user must not write a work-progress entry',
  );
  const toolEntry = entries.find((e) => e.role === 'tool' && e.toolName === 'report_to_user');
  assert.equal(toolEntry?.failed, true);
});

test('report_to_user(decision) in subagent/parent session does NOT set terminate=true', async () => {
  const bot = platform.store.createBot({ name: 'ParentDecisionBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const dmId = String(dm.id);
  const subagent = await platform.work.spawnSubagent({
    conversationId: dmId,
    spec: '执行一项不会立即完成的工作',
    title: 'Subagent decision test',
  });
  assert.equal(subagent.ok, true);
  const runId = subagent.runId!;

  const subConvId = await waitFor(() => {
    const row = platform.db.getSubagent(runId);
    return row?.subagentConversationId;
  }, 'subagent conversation created');

  const res = await platform.reportToUser({
    fromBotId: bot.id,
    conversationId: subConvId,
    text: '需要确认一步',
    kind: 'decision',
    options: [{ label: '继续' }, { label: '取消' }],
  });
  assert.equal(res.ok, true);
  assert.equal(res.terminate, undefined, 'parent-bound decision card from subagent must not set terminate=true');

  await waitFor(() => {
    const status = platform.db.getSubagent(runId)?.status;
    return status === 'completed' || status === 'failed' || status === 'cancelled';
  }, 'subagent settled');
});

async function queueFollowUpWhileRunning(botId: string, convId: string, text: string): Promise<void> {
  await waitFor(async () => (await platform.liveState(convId)).running, 'turn started so follow-up can queue');
  await platform.sendUserMessage({ botId, text, mode: 'followUp' });
}

function queueHas(live: { queue?: Array<{ text?: string }> }, snippet: string): boolean {
  return Boolean(live.queue?.some((item) => (item.text ?? '').includes(snippet)));
}

test('DM decision card holds the inbox: pre-queued follow-up stays queued until the answer runs first (D259)', async () => {
  const bot = platform.store.createBot({ name: 'DecisionHoldQueueBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  answeredUserTurns.length = 0;

  const sending = platform.sendUserMessage({ botId: bot.id, text: 'ASK_DECISION' });
  await queueFollowUpWhileRunning(bot.id, convId, 'QUEUED_FOLLOWUP');
  await sending;

  const held = await waitFor(async () => {
    const items = await platform.transcript(convId);
    const card = items.find((e) => e.role === 'work-progress' && e.progressKind === 'decision');
    if (!card?.id) return false;
    const live = await platform.liveState(convId);
    if (!live.waitingForUser || !live.running) return false;
    if (!queueHas(live, 'QUEUED_FOLLOWUP')) return false;
    return { card, live };
  }, 'decision card held and follow-up still queued');

  assert.equal(
    answeredUserTurns.some((text) => text.includes('QUEUED_FOLLOWUP')),
    false,
    'queued follow-up must not start a turn while the card is waiting',
  );

  const answerRes = await platform.answerWorkDecision({
    workId: `dm:${convId}`,
    progressId: held.card.id,
    optionId: 'opt-a',
  });
  assert.equal(answerRes.status, 200);

  await waitFor(async () => {
    const live = await platform.liveState(convId);
    if (live.running) return false;
    const items = await platform.transcript(convId);
    const hasAnswer = items.some((e) => e.role === 'assistant' && e.text.includes('好的，按方案 A 继续'));
    const hasQueue = items.some((e) => e.role === 'assistant' && e.text.includes('开始处理排队对话'));
    return hasAnswer && hasQueue ? items : false;
  }, 'answer turn then queued follow-up both finished');

  const answerIdx = answeredUserTurns.findIndex((text) => text.includes('用户选择了「方案 A」'));
  const queueIdx = answeredUserTurns.findIndex((text) => text.includes('QUEUED_FOLLOWUP'));
  assert.ok(answerIdx >= 0, 'decision answer was sent to the model');
  assert.ok(queueIdx >= 0, 'queued follow-up was eventually sent to the model');
  assert.ok(queueIdx > answerIdx, 'decision answer must run before the pre-card queued message');
});

test('DM secret card holds the inbox: pre-queued follow-up stays queued until the secret reply runs first (D259)', async () => {
  const bot = platform.store.createBot({ name: 'SecretHoldQueueBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  answeredUserTurns.length = 0;

  const sending = platform.sendUserMessage({ botId: bot.id, text: 'ASK_SECRET' });
  await queueFollowUpWhileRunning(bot.id, convId, 'QUEUED_FOLLOWUP');
  await sending;

  const held = await waitFor(async () => {
    const items = await platform.transcript(convId);
    const card = items.find((e) => e.role === 'secret-request');
    if (!card?.secretRequest?.id) return false;
    const live = await platform.liveState(convId);
    if (!live.waitingForUser || !live.running) return false;
    if (!queueHas(live, 'QUEUED_FOLLOWUP')) return false;
    return { card, live };
  }, 'secret card held and follow-up still queued');

  const submitRes = await platform.submitSecretRequest({
    id: held.card.secretRequest.id,
    value: 'exa_test_secret_1234',
  });
  assert.equal(submitRes.status, 200);

  await waitFor(async () => {
    const live = await platform.liveState(convId);
    if (live.running) return false;
    const items = await platform.transcript(convId);
    const hasSecret = items.some((e) => e.role === 'assistant' && e.text.includes('已拿到凭据并完成后续配置'));
    const hasQueue = items.some((e) => e.role === 'assistant' && e.text.includes('开始处理排队对话'));
    return hasSecret && hasQueue ? items : false;
  }, 'secret reply then queued follow-up both finished');

  const secretIdx = answeredUserTurns.findIndex((text) => text.includes('用户已安全提供凭据 EXA_API_KEY'));
  const queueIdx = answeredUserTurns.findIndex((text) => text.includes('QUEUED_FOLLOWUP'));
  assert.ok(secretIdx >= 0 && queueIdx > secretIdx, 'secret reply must run before the pre-card queued message');
});

test('new user message releases a secret hold without resolving the secret, and the later answer does not overtake it', async () => {
  const bot = platform.store.createBot({ name: 'SecretContinueBot', model: fakeModel });
  const convId = String((await platform.ensureDmThread(bot.id)).id);
  answeredUserTurns.length = 0;
  await platform.sendUserMessage({ botId: bot.id, text: 'ASK_SECRET' });
  const card = await waitFor(async () => {
    if (!(await platform.liveState(convId)).waitingForUser) return false;
    return (await platform.transcript(convId)).find((e) => e.role === 'secret-request')?.secretRequest;
  }, 'secret pending');
  await waitFor(() => platform.botStatuses()[bot.id] === 'waiting', 'sidebar waiting status');
  const hono = new Hono();
  registerThreads(hono, platform);
  const secretsBefore = listBotSecrets(bot.id);
  const startedAt = performance.now();
  const posted = await hono.request(`/api/bots/${bot.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'TEXT_CLOSES_CARD continue other work' }),
  });
  assert.equal(posted.status, 200);
  // The fake provider records the actual new model request, not merely that the API accepted the message.
  await waitFor(() => answeredUserTurns.some((text) => text.includes('TEXT_CLOSES_CARD')), 'new model request despite pending secret', Math.max(0, 2000 - (performance.now() - startedAt)));
  assert.ok(performance.now() - startedAt < 2000, 'POST must start the new turn in under 2 seconds');
  await waitFor(async () => !(await platform.liveState(convId)).running, 'new message finishes despite pending secret');
  assert.equal(platform.db.getSecretRequest(card.id)?.status, 'pending');
  assert.deepEqual(listBotSecrets(bot.id), secretsBefore, 'sending text must not write any secret');
  assert.equal(platform.botStatuses()[bot.id], 'idle');
  assert.ok(answeredUserTurns.some((text) => text.includes('TEXT_CLOSES_CARD')));
  const reply = await platform.submitSecretRequest({ id: card.id, value: 'exa_test_secret_later' });
  assert.equal(reply.status, 200);
  await waitFor(async () => !(await platform.liveState(convId)).running && answeredUserTurns.some((text) => text.includes('用户已安全提供凭据')), 'late secret reply finishes');
  assert.ok(answeredUserTurns.findIndex((text) => text.includes('TEXT_CLOSES_CARD')) < answeredUserTurns.findIndex((text) => text.includes('用户已安全提供凭据')));
});

test('D239 text that closes a DM decision card is processed before the pre-card queued follow-up (D259)', async () => {
  const bot = platform.store.createBot({ name: 'DecisionTextCloseQueueBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  answeredUserTurns.length = 0;

  const sending = platform.sendUserMessage({ botId: bot.id, text: 'ASK_DECISION' });
  await queueFollowUpWhileRunning(bot.id, convId, 'QUEUED_FOLLOWUP');
  await sending;

  await waitFor(async () => {
    const items = await platform.transcript(convId);
    if (!items.some((e) => e.role === 'work-progress' && e.progressKind === 'decision')) return false;
    const live = await platform.liveState(convId);
    return live.waitingForUser && queueHas(live, 'QUEUED_FOLLOWUP') ? live : false;
  }, 'decision card held with queued follow-up');

  const posted = await platform.sendUserMessage({ botId: bot.id, text: 'TEXT_CLOSES_CARD 选方案 A', mode: 'followUp' });
  await platform.finalizeUserMessageCards(posted.conversationId, posted.submissionId);

  await waitFor(async () => {
    const live = await platform.liveState(convId);
    if (live.running) return false;
    const items = await platform.transcript(convId);
    const hasText = items.some((e) => e.role === 'assistant' && e.text.includes('已按文字回复继续'));
    const hasQueue = items.some((e) => e.role === 'assistant' && e.text.includes('开始处理排队对话'));
    return hasText && hasQueue ? items : false;
  }, 'closing text then queued follow-up both finished');

  const textIdx = answeredUserTurns.findIndex((text) => text.includes('TEXT_CLOSES_CARD'));
  const queueIdx = answeredUserTurns.findIndex((text) => text.includes('QUEUED_FOLLOWUP'));
  assert.ok(textIdx >= 0 && queueIdx > textIdx, 'the message that closed the card must run before the older queued follow-up');
});

test('out-of-band decision closure drains the held inbox within one poll interval', async () => {
  const bot = platform.store.createBot({ name: 'DecisionExternalCloseBot', model: fakeModel });
  const convId = String((await platform.ensureDmThread(bot.id)).id);
  answeredUserTurns.length = 0;
  const sending = platform.sendUserMessage({ botId: bot.id, text: 'ASK_DECISION' });
  await queueFollowUpWhileRunning(bot.id, convId, 'QUEUED_FOLLOWUP');
  await sending;
  await waitFor(async () => {
    const live = await platform.liveState(convId);
    return live.waitingForUser && queueHas(live, 'QUEUED_FOLLOWUP');
  }, 'decision held with old queue');
  assert.equal(answeredUserTurns.some((text) => text.includes('QUEUED_FOLLOWUP')), false);

  // Change the durable card state directly, without going through withDelivery or sending any wake-up input.
  const closedAt = performance.now();
  assert.equal(platform.db.closeOpenDecisionsAnsweredByText(convId).length, 1);
  // 2000ms polling + 50ms durable checkpoint scheduling + 250ms scheduling/provider allowance.
  await waitFor(() => answeredUserTurns.some((text) => text.includes('QUEUED_FOLLOWUP')), 'old queue starts following out-of-band closure', 2600);
  // 2s 轮询 + 判断余量。实测 drain 2041–2089ms，阈值压到 2300 只剩 ~200ms 余量，load 高时会假红；放到 2600 留够。
  assert.ok(performance.now() - closedAt < 2600, 'out-of-band closure must drain within one poll plus scheduling allowance');
  await waitFor(async () => !(await platform.liveState(convId)).running, 'old queue finishes');
  assert.equal((await platform.liveState(convId)).waitingForUser, undefined);
  assert.equal(answeredUserTurns.filter((text) => text.includes('QUEUED_FOLLOWUP')).length, 1);
});

test('two pending cards answered in sequence keep the first answer ahead of the second, both ahead of the old queue (D259)', async () => {
  const bot = platform.store.createBot({ name: 'TwoCardOrderBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  answeredUserTurns.length = 0;

  const sending = platform.sendUserMessage({ botId: bot.id, text: 'ASK_DECISION' });
  await queueFollowUpWhileRunning(bot.id, convId, 'QUEUED_FOLLOWUP');
  await sending;

  const held = await waitFor(async () => {
    const items = await platform.transcript(convId);
    const card = items.find((e) => e.role === 'work-progress' && e.progressKind === 'decision');
    if (!card?.id) return false;
    const live = await platform.liveState(convId);
    if (!live.waitingForUser || !queueHas(live, 'QUEUED_FOLLOWUP')) return false;
    return card;
  }, 'decision card held with queued follow-up');

  platform.db.insertSecretRequest({
    id: 'sr-two-card-order',
    botId: bot.id,
    conversationId: convId,
    keyName: 'EXA_API_KEY',
    label: 'Exa API Key',
    reason: 'second card for sequential answers',
    createdAt: Date.now(),
  });

  const answerRes = await platform.answerWorkDecision({
    workId: `dm:${convId}`,
    progressId: held.id,
    optionId: 'opt-a',
  });
  assert.equal(answerRes.status, 200);

  await waitFor(async () => {
    const live = await platform.liveState(convId);
    return live.waitingForUser && live.running ? live : false;
  }, 'hold continues because the secret card is still pending');
  assert.equal(
    answeredUserTurns.some((text) => text.includes('QUEUED_FOLLOWUP')),
    false,
    'old queue must still wait while the second card is pending',
  );

  const secretRes = await platform.submitSecretRequest({
    id: 'sr-two-card-order',
    value: 'exa_test_secret_5678',
  });
  assert.equal(secretRes.status, 200);

  await waitFor(async () => {
    const live = await platform.liveState(convId);
    if (live.running) return false;
    return answeredUserTurns.some((text) => text.includes('QUEUED_FOLLOWUP')) ? live : false;
  }, 'both answers and the old queue finished');

  const first = answeredUserTurns.findIndex((text) => text.includes('用户选择了「方案 A」'));
  const second = answeredUserTurns.findIndex((text) => text.includes('用户已安全提供凭据 EXA_API_KEY'));
  const queueIdx = answeredUserTurns.findIndex((text) => text.includes('QUEUED_FOLLOWUP'));
  assert.ok(first >= 0 && second > first && queueIdx > second, 'first answer, then second answer, then the pre-card queue');
});

test('clicking a decision card and sending a closing message concurrently does not drop the pre-card queue (D259)', async () => {
  const bot = platform.store.createBot({ name: 'ConcurrentCardMessageBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  answeredUserTurns.length = 0;

  const sending = platform.sendUserMessage({ botId: bot.id, text: 'ASK_DECISION' });
  await queueFollowUpWhileRunning(bot.id, convId, 'QUEUED_FOLLOWUP');
  await sending;

  const held = await waitFor(async () => {
    const items = await platform.transcript(convId);
    const card = items.find((e) => e.role === 'work-progress' && e.progressKind === 'decision');
    if (!card?.id) return false;
    const live = await platform.liveState(convId);
    return live.waitingForUser && queueHas(live, 'QUEUED_FOLLOWUP') ? card : false;
  }, 'decision card held before concurrent submit');

  const click = platform.answerWorkDecision({
    workId: `dm:${convId}`,
    progressId: held.id,
    optionId: 'opt-a',
  });
  const typed = (async () => {
    const posted = await platform.sendUserMessage({ botId: bot.id, text: 'TEXT_CLOSES_CARD 选方案 A', mode: 'followUp' });
    await platform.finalizeUserMessageCards(posted.conversationId, posted.submissionId);
    return posted;
  })();
  await Promise.all([click, typed]);

  await waitFor(async () => {
    const live = await platform.liveState(convId);
    if (live.running) return false;
    return answeredUserTurns.some((text) => text.includes('QUEUED_FOLLOWUP')) ? live : false;
  }, 'pre-card queue survived concurrent click and message');

  const hasAnswerOrClose = answeredUserTurns.some((text) => text.includes('用户选择了「方案 A」') || text.includes('TEXT_CLOSES_CARD'));
  assert.ok(hasAnswerOrClose, 'at least one of the concurrent answers must have been processed');
  assert.ok(answeredUserTurns.some((text) => text.includes('QUEUED_FOLLOWUP')), 'pre-card queued message must not be dropped');
});

test('a receipt-like followUp already in the inbox stays queued and runs after the card answer (D259)', async () => {
  const bot = platform.store.createBot({ name: 'ReceiptInInboxBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  answeredUserTurns.length = 0;

  const sending = platform.sendUserMessage({ botId: bot.id, text: 'ASK_DECISION' });
  await queueFollowUpWhileRunning(bot.id, convId, 'QUEUED_FOLLOWUP');
  await sending;

  const held = await waitFor(async () => {
    const items = await platform.transcript(convId);
    const card = items.find((e) => e.role === 'work-progress' && e.progressKind === 'decision');
    if (!card?.id) return false;
    const live = await platform.liveState(convId);
    return live.waitingForUser && queueHas(live, 'QUEUED_FOLLOWUP') ? card : false;
  }, 'decision card held before injecting receipt follow-up');

  const conversation = await platform.harnessInstance.conversation(Number(convId) as never, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  await conversation.submit(
    {
      type: 'input',
      content: 'RECEIPT_WEBHOOK_FOLLOWUP 分身已完成',
      whenBusy: 'followUp',
      requestId: 'receipt:card-hold-test',
      entry: { kind: 'app.bot-message', data: { notice: 'subagent-done', text: 'RECEIPT_WEBHOOK_FOLLOWUP 分身已完成' } },
    } as never,
    BACKGROUND_CONTEXT,
  );

  await waitFor(async () => {
    const live = await platform.liveState(convId);
    return live.waitingForUser && queueHas(live, 'RECEIPT_WEBHOOK_FOLLOWUP') ? live : false;
  }, 'receipt-like follow-up visible in the held inbox');

  const answerRes = await platform.answerWorkDecision({
    workId: `dm:${convId}`,
    progressId: held.id,
    optionId: 'opt-a',
  });
  assert.equal(answerRes.status, 200);

  await waitFor(async () => {
    const live = await platform.liveState(convId);
    if (live.running) return false;
    const items = await platform.transcript(convId);
    const hasAnswer = items.some((e) => e.role === 'assistant' && e.text.includes('好的，按方案 A 继续'));
    const hasQueue = items.some((e) => e.role === 'assistant' && e.text.includes('开始处理排队对话'));
    return hasAnswer && hasQueue ? items : false;
  }, 'answer then original queue finished; receipt follow-up must not have been dropped');

  const liveAfter = await platform.liveState(convId);
  const stillQueued = queueHas(liveAfter, 'RECEIPT_WEBHOOK_FOLLOWUP');
  const items = await platform.transcript(convId);
  const receiptLanded = items.some((e) => JSON.stringify(e).includes('RECEIPT_WEBHOOK_FOLLOWUP'));
  assert.ok(stillQueued || receiptLanded, 'receipt-like follow-up must still be in the inbox or already landed');

  const answerIdx = answeredUserTurns.findIndex((text) => text.includes('用户选择了「方案 A」'));
  const queueIdx = answeredUserTurns.findIndex((text) => text.includes('QUEUED_FOLLOWUP'));
  assert.ok(answerIdx >= 0 && queueIdx > answerIdx, 'card answer still runs before the pre-card user follow-up');
});


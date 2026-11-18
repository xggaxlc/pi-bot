import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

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
      writeSseText(res, '已拿到凭据并完成后续配置。');
      return;
    }

    if (userText.includes('用户选择了「方案 A」')) {
      writeSseText(res, '好的，按方案 A 继续。');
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
    const live = await platform.liveState(convId);
    if (live.running) return false;
    const items = await platform.transcript(convId);
    return items.some((e) => e.role === 'secret-request') ? items : false;
  }, 'secret-request card settled');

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
    const live = await platform.liveState(convId);
    if (live.running) return false;
    const items = await platform.transcript(convId);
    return items.some((e) => e.role === 'work-progress' && e.progressKind === 'decision') ? items : false;
  }, 'decision card settled');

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

test('report_to_user(progress) in DM does NOT terminate the turn early', async () => {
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

  assert.equal(llmRequests - reqBefore, 2, 'non-decision report_to_user must continue to a second LLM request');
  assert.ok(entries.some((e) => e.role === 'work-progress' && e.progressKind === 'progress'));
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

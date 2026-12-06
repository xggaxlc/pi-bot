import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { InboxDoc } from '@earendil-works/pi-durable';
import { Hono } from 'hono';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-deferred-approval-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-deferred-approval-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

interface OpenAiMessage {
  role: string;
  content?: string | Array<{ type?: string; text?: string }>;
  tool_calls?: Array<{ id: string; function?: { name?: string; arguments?: string } }>;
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
/** 嵌套 codemode 场景：让模型在拿到挂起结果后「继续调工具」，用来验证刹车有没有终结本轮。 */
let nestedCodemodeRun = false;
let callCounter = 0;
const answeredUserTurns: string[] = [];

interface BusyMixedGate {
  entered: Promise<void>;
  markEntered: () => void;
  release: () => void;
  wait: Promise<void>;
}

let activeBusyGate: BusyMixedGate | undefined;

function createBusyMixedGate(): BusyMixedGate {
  let markEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { entered, markEntered, release, wait };
}

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    void (async () => {
      llmRequests += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages?: OpenAiMessage[] };
      const messages = body.messages ?? [];
      const last = messages.at(-1);

      if (last?.role === 'tool') {
        const toolText = messageText(last);
        if (toolText.includes('用户已拒绝工具调用审批')) {
          writeSseText(res, '用户已拒绝，操作未执行。');
          return;
        }
        const text = messageText(last);
        if (nestedCodemodeRun && text.includes('已挂起等待确认')) {
          writeSseToolCalls(res, [{ id: `tc_${++callCounter}`, name: 'bash', args: { command: 'printf nested-round2' } }]);
          return;
        }
        const busyMixedUser = [...messages]
          .reverse()
          .find(
            (m) =>
              m.role === 'user' &&
              (messageText(m).includes('BUSY_MIXED_BASH:') || messageText(m).includes('NESTED_CAUGHT_CODEMODE_BASH:')),
          );
        if (busyMixedUser && (text.includes('操作需要用户审批，已挂起等待确认') || text.includes('caught:')) && activeBusyGate) {
          const gate = activeBusyGate;
          let closed = false;
          res.on('close', () => {
            closed = true;
            gate.release();
          });
          gate.markEntered();
          await gate.wait;
          if (closed || res.writableEnded) return;
          writeSseToolCalls(res, [{ id: `tc_${++callCounter}`, name: 'list_dir', args: { path: '.' } }]);
          return;
        }
        const runawayUser = [...messages]
          .reverse()
          .find((m) => m.role === 'user' && messageText(m).includes('RUNAWAY_MIXED_BASH:'));
        if (runawayUser && text.includes('操作需要用户审批，已挂起等待确认')) {
          const runawayMatch = messageText(runawayUser).match(/RUNAWAY_MIXED_BASH:([^\n|]+)\|([^\n]+)/);
          if (runawayMatch) {
            writeSseToolCalls(res, [
              { id: `tc_${++callCounter}`, name: 'list_dir', args: { path: '.' } },
              { id: `tc_${++callCounter}`, name: 'bash', args: { command: runawayMatch[2].trim() } },
            ]);
            return;
          }
        }
        if (text.includes('操作需要用户审批，已挂起等待确认')) {
          writeSseText(res, '操作已挂起等待您的审批。');
          return;
        }
        writeSseText(res, `工具执行完毕：${text.trim()}`);
        return;
      }

      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      const userText = lastUser ? messageText(lastUser) : '';

      if (userText.includes('USER_AFTER_ABORT')) {
        answeredUserTurns.push(userText);
        writeSseText(res, '中止后新消息已处理。');
        return;
      }

      if (userText.includes('QUEUED_FOLLOWUP')) {
        answeredUserTurns.push(userText);
        writeSseText(res, '开始处理排队对话。');
        return;
      }

      if (userText.includes('用户已拒绝工具调用审批')) {
        answeredUserTurns.push(userText);
        writeSseText(res, '用户已拒绝，操作未执行。');
        return;
      }

      if (userText.includes('用户已批准工具调用审批') || userText.includes('用户已处理挂起的工具调用审批')) {
        answeredUserTurns.push(userText);
        const priorRunMsg = [...messages]
          .reverse()
          .find(
            (m) =>
              m.role === 'user' &&
              (messageText(m).includes('RUN_BASH:') ||
                messageText(m).includes('PARALLEL_BASH:') ||
                messageText(m).includes('BUSY_MIXED_BASH:') ||
                messageText(m).includes('NESTED_CAUGHT_CODEMODE_BASH:') ||
                messageText(m).includes('RUNAWAY_MIXED_BASH:')),
          );
        const priorText = priorRunMsg ? messageText(priorRunMsg) : '';
        const parallelMatch = priorText.match(/PARALLEL_BASH:([^\n|]+)\|([^\n]+)/);
        if (parallelMatch) {
          const calls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
          if (!userText.includes('已拒绝') || userText.indexOf('已批准') >= 0) {
            // Replay whichever commands were approved; in our parallel test both are approved unless noted.
            if (userText.includes('已批准')) {
              calls.push({ id: `tc_${++callCounter}`, name: 'bash', args: { command: parallelMatch[1].trim() } });
              calls.push({ id: `tc_${++callCounter}`, name: 'bash', args: { command: parallelMatch[2].trim() } });
            }
          }
          if (calls.length > 0) {
            writeSseToolCalls(res, calls);
            return;
          }
        }
        const cmdMatch = priorText.match(/(?:RUN_BASH|BUSY_MIXED_BASH|NESTED_CAUGHT_CODEMODE_BASH):([^\n]+)/);
        if (cmdMatch) {
          writeSseToolCalls(res, [{ id: `tc_${++callCounter}`, name: 'bash', args: { command: cmdMatch[1].trim() } }]);
          return;
        }
        const runawayResumeMatch = priorText.match(/RUNAWAY_MIXED_BASH:([^\n|]+)\|([^\n]+)/);
        if (runawayResumeMatch) {
          writeSseToolCalls(res, [{ id: `tc_${++callCounter}`, name: 'bash', args: { command: runawayResumeMatch[1].trim() } }]);
          return;
        }
      }

      if (userText.includes('NEW_TURN_LIST_DIR')) {
        answeredUserTurns.push(userText);
        writeSseToolCalls(res, [{ id: `tc_${++callCounter}`, name: 'list_dir', args: { path: '.' } }]);
        return;
      }

      const nestedCaughtMatch = userText.match(/NESTED_CAUGHT_CODEMODE_BASH:([^\n]+)/);
      if (nestedCaughtMatch) {
        writeSseToolCalls(res, [
          {
            id: `tc_${++callCounter}`,
            name: 'codemode',
            args: {
              code: `try { await tools.bash({ command: ${JSON.stringify(nestedCaughtMatch[1].trim())} }); return "ok"; } catch (err) { return "caught:" + String(err && err.message ? err.message : err); }`,
            },
          },
        ]);
        return;
      }

      const nestedCodeMatch = userText.match(/NESTED_CODEMODE_BASH:([^\n]+)/);
      if (nestedCodeMatch) {
        writeSseToolCalls(res, [
          {
            id: `tc_${++callCounter}`,
            name: 'codemode',
            args: {
              code: `const r = await tools.bash({ command: ${JSON.stringify(nestedCodeMatch[1].trim())} });\nreturn r;`,
            },
          },
        ]);
        return;
      }

      const runawayPromptMatch = userText.match(/RUNAWAY_MIXED_BASH:([^\n|]+)\|([^\n]+)/);
      if (runawayPromptMatch) {
        writeSseToolCalls(res, [
          { id: `tc_${++callCounter}`, name: 'list_dir', args: { path: '.' } },
          { id: `tc_${++callCounter}`, name: 'bash', args: { command: runawayPromptMatch[1].trim() } },
        ]);
        return;
      }

      const parallelMatch = userText.match(/PARALLEL_BASH:([^\n|]+)\|([^\n]+)/);
      if (parallelMatch) {
        writeSseToolCalls(res, [
          { id: `tc_${++callCounter}`, name: 'bash', args: { command: parallelMatch[1].trim() } },
          { id: `tc_${++callCounter}`, name: 'bash', args: { command: parallelMatch[2].trim() } },
        ]);
        return;
      }

      const mixedMatch = userText.match(/(?:MIXED_BASH|BUSY_MIXED_BASH):([^\n]+)/);
      if (mixedMatch) {
        writeSseToolCalls(res, [
          { id: `tc_${++callCounter}`, name: 'list_dir', args: { path: '.' } },
          { id: `tc_${++callCounter}`, name: 'bash', args: { command: mixedMatch[1].trim() } },
        ]);
        return;
      }

      const runMatch = userText.match(/RUN_BASH:([^\n]+)/);
      if (runMatch) {
        writeSseToolCalls(res, [{ id: `tc_${++callCounter}`, name: 'bash', args: { command: runMatch[1].trim() } }]);
        return;
      }

      writeSseText(res, '收到。');
    })();
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const port = (provider.address() as { port: number }).port;
fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
fs.writeFileSync(
  path.join(home, '.pi', 'agent', 'models.json'),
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
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { registerApprovals } = await import('../src/routes/approvals.js');
const { registerThreads } = await import('../src/routes/threads.js');
const { saveSecurityPolicy } = await import('../src/domain/security.js');
const { BotDb, BOT_DB_SCHEMA_VERSION } = await import('../src/db.js');
const { brakeDecision } = await import('../src/plugins/security.js');

saveSecurityPolicy({ preset: 'standard' });

let activePlatform: InstanceType<typeof Platform> | undefined;

async function startFreshPlatform(): Promise<InstanceType<typeof Platform>> {
  const p = new Platform();
  await p.start();
  activePlatform = p;
  return p;
}

async function waitFor<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

/** D259：afterRun card-hold（如 codemode 嵌套审批或决定卡/凭据卡）进入 waitingForUser。 */
async function waitUntilWaitingForUser(
  platform: InstanceType<typeof Platform>,
  convId: string,
  label: string,
): Promise<void> {
  await waitFor(async () => {
    const live = await platform.liveState(convId);
    return live.waitingForUser && live.running ? live : false;
  }, label);
}

/** 顶层工具调用经 beforeTool sleep 挂起审批：工具槽进入 sleeping，不进入 afterRun card-hold。 */
async function waitUntilToolSleeping(
  platform: InstanceType<typeof Platform>,
  convId: string,
  label: string,
  expectedCount = 1,
): Promise<void> {
  await waitFor(async () => {
    const live = await platform.liveState(convId);
    const sleepingCount = live.tools.filter((t) => t.status === 'sleeping').length;
    return live.running && !live.waitingForUser && sleepingCount >= expectedCount ? live : false;
  }, label);
}

after(async () => {
  await activePlatform?.stop();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

const fakeModel = { provider: 'fake', modelId: 'fake-1' };
const askShellSecurity = { rules: { shell: 'ask' as const } };

function createAskShellBot(platform: InstanceType<typeof Platform>, name: string) {
  const created = platform.store.createBot({ name, model: fakeModel });
  return platform.store.saveBot({ ...created, security: askShellSecurity });
}

test('deferred approval: park ToolTask via beforeTool sleep, resume directly on allow without extra LLM turn, single-use grant, and 200/409 rules', async () => {
  const platform = await startFreshPlatform();
  const bot = createAskShellBot(platform, 'DeferBot');
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);

  const hono = new Hono();
  registerApprovals(hono, platform);

  const marker = path.join(data, 'marker-allow.txt');
  const cmd = `printf allowed > ${JSON.stringify(marker)}`;
  const reqBefore = llmRequests;

  await platform.sendUserMessage({ botId: bot.id, text: `RUN_BASH:${cmd}` });

  const pending = await waitFor(() => {
    const list = platform.listApprovals('pending').filter((a) => a.conversationId === convId);
    return list[0];
  }, 'pending approval created');

  await waitUntilToolSleeping(platform, convId, 'tool task parked sleeping on ToolApprovalSignal');
  assert.equal(llmRequests - reqBefore, 1, 'parked tool must issue only 1 LLM request while waiting');
  assert.equal(fs.existsSync(marker), false, 'blocked command must not execute before approval');
  assert.equal(pending.tool, 'bash');
  assert.equal(pending.capability, 'shell');
  assert.ok(pending.callId, 'pending approval persists tool callId');
  assert.equal(platform.botStatuses()[bot.id], 'waiting', 'sidebar bot status must show waiting while tool sleeps on approval');

  // Verify GET /api/approvals returns the pending item
  const getRes = await hono.request('/api/approvals?status=pending');
  assert.equal(getRes.status, 200);
  const listed = (await getRes.json()) as Array<{ id: string }>;
  assert.ok(listed.some((item) => item.id === pending.id));

  // Parked tool has not finished yet, so no toolResult entry is committed before decision
  const beforeEntries = await platform.transcript(convId);
  assert.equal(beforeEntries.some((e) => e.role === 'tool' && e.toolName === 'bash'), false);

  // Decide allow via HTTP route
  const decideRes = await hono.request(`/api/approvals/${pending.id}/decide`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'allow' }),
  });
  assert.equal(decideRes.status, 200);
  const decidedBody = (await decideRes.json()) as { status: string; remember: boolean; resolvedAt: number };
  assert.equal(decidedBody.status, 'allowed');
  assert.equal(decidedBody.remember, false);
  assert.ok(typeof decidedBody.resolvedAt === 'number');

  // Duplicate same decision returns 200 idempotently
  const dupSameRes = await hono.request(`/api/approvals/${pending.id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'allow' }),
  });
  assert.equal(dupSameRes.status, 200);

  // Conflicting decision returns 409
  const conflictRes = await hono.request(`/api/approvals/${pending.id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'deny' }),
  });
  assert.equal(conflictRes.status, 409);

  // Wait for woken ToolTask to execute directly and finish in 1 extra LLM turn (2 total, not 3)
  await waitFor(() => fs.existsSync(marker), 'approved tool executed after signal wake');
  await waitFor(async () => !(await platform.liveState(convId)).running, 'resumed turn returned idle');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'allowed');
  assert.equal(llmRequests - reqBefore, 2, 'signal wake must execute tool directly without extra model re-inference');

  // Single-use grant must be consumed now
  const afterGrant = platform.db.getApproval(pending.id);
  assert.ok(afterGrant?.consumedAt, 'single-use grant must record consumedAt');

  // No internal app.approval-resume prompt needed or present
  const afterEntries = await platform.transcript(convId);
  assert.equal(
    afterEntries.some((e) => String(e.text ?? '').includes('用户已批准工具调用审批')),
    false,
  );

  // Second run with the same command must ask again (allow is single-use)
  fs.rmSync(marker, { force: true });
  await platform.sendUserMessage({ botId: bot.id, text: `RUN_BASH:${cmd}` });
  const secondPending = await waitFor(() => {
    const list = platform.listApprovals('pending').filter((a) => a.conversationId === convId);
    return list[0];
  }, 'second approval asked because allow was single-use');
  assert.notEqual(secondPending.id, pending.id);
  await platform.abortThread(convId);
  assert.equal(platform.db.getApproval(secondPending.id)?.status, 'denied');
  assert.equal(platform.db.getApproval(secondPending.id)?.decidedBy, 'released');

  // Calling decide on a released approval must return 409
  const releasedConflict = await hono.request(`/api/approvals/${secondPending.id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'deny' }),
  });
  assert.equal(releasedConflict.status, 409);
});

test('deferred approval survives process restart and wakes sleeping ToolTask in new Platform instance', async () => {
  const platform1 = activePlatform!;
  const bot = createAskShellBot(platform1, 'RestartBot');
  const dm = await platform1.ensureDmThread(bot.id);
  const convId = String(dm.id);

  const marker = path.join(data, 'marker-restart.txt');
  const cmd = `printf restarted > ${JSON.stringify(marker)}`;
  await platform1.sendUserMessage({ botId: bot.id, text: `RUN_BASH:${cmd}` });

  const pending = await waitFor(() => {
    return platform1.listApprovals('pending').find((a) => a.conversationId === convId);
  }, 'pending approval created before restart');
  await waitUntilToolSleeping(platform1, convId, 'tool sleeping before restart');
  assert.equal(fs.existsSync(marker), false);

  // Simulate process restart
  await platform1.stop();
  activePlatform = undefined;

  const platform2 = await startFreshPlatform();
  const survived = platform2.listApprovals('pending').find((a) => a.id === pending.id);
  assert.ok(survived, 'pending approval must survive process restart without expiring');
  assert.equal(survived.status, 'pending');

  const decided = await platform2.decideApproval(pending.id, 'allow');
  assert.equal(decided?.status, 'allowed');

  await waitFor(() => fs.existsSync(marker), 'resumed tool executed after restart');
  await waitFor(async () => !(await platform2.liveState(convId)).running, 'resumed turn idle after restart');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'restarted');
});

test('deferred approval: deny blocks in-place without extra resume prompt, always remembers rule, and parallel sleeping calls wait together', async () => {
  const platform = activePlatform!;
  const bot = createAskShellBot(platform, 'DenyAlwaysBot');
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);

  // 1) Deny flow: wakes sleeping ToolTask with block, model replies directly in same run
  const deniedMarker = path.join(data, 'marker-deny.txt');
  const reqBeforeDeny = llmRequests;
  await platform.sendUserMessage({ botId: bot.id, text: `RUN_BASH:printf nope > ${JSON.stringify(deniedMarker)}` });
  const denyPending = await waitFor(
    () => platform.listApprovals('pending').find((a) => a.conversationId === convId),
    'deny pending approval',
  );
  await waitUntilToolSleeping(platform, convId, 'deny tool sleeping');

  await platform.decideApproval(denyPending.id, 'deny');
  await waitFor(async () => {
    const live = await platform.liveState(convId);
    if (live.running) return false;
    const entries = await platform.transcript(convId);
    return entries.some((e) => e.role === 'assistant' && String(e.text ?? '').includes('用户已拒绝'));
  }, 'assistant acknowledged denial');
  assert.equal(fs.existsSync(deniedMarker), false, 'denied tool must never execute');
  assert.equal(llmRequests - reqBeforeDeny, 2, 'deny settles directly in the same run');

  // 2) Parallel tool calls sleep independently and only resume the model once all finish
  const p1 = path.join(data, 'parallel-1.txt');
  const p2 = path.join(data, 'parallel-2.txt');
  await platform.sendUserMessage({
    botId: bot.id,
    text: `PARALLEL_BASH:printf p1 > ${JSON.stringify(p1)}|printf p2 > ${JSON.stringify(p2)}`,
  });
  const siblingApprovals = await waitFor(() => {
    const rows = platform.listApprovals('pending').filter((a) => a.conversationId === convId);
    return rows.length === 2 ? rows : undefined;
  }, 'two parallel pending approvals');
  await waitUntilToolSleeping(platform, convId, 'both parallel tools sleeping', 2);

  const reqsBeforeBatch = llmRequests;
  await platform.decideApproval(siblingApprovals[0].id, 'allow');
  await waitFor(() => fs.existsSync(p1), 'first parallel tool executed immediately when approved');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(llmRequests, reqsBeforeBatch, 'must wait for sibling sleeping tool before calling model again');

  await platform.decideApproval(siblingApprovals[1].id, 'always');
  await waitFor(() => fs.existsSync(p2), 'second parallel tool executed after always');
  await waitFor(async () => !(await platform.liveState(convId)).running, 'parallel resumed turn idle');

  // 3) Because 'always' was chosen, next bash call passes immediately without asking
  const alwaysMarker = path.join(data, 'marker-always.txt');
  await platform.sendUserMessage({ botId: bot.id, text: `RUN_BASH:printf always > ${JSON.stringify(alwaysMarker)}` });
  await waitFor(() => fs.existsSync(alwaysMarker), 'always-allowed command runs without asking');
  await waitFor(async () => !(await platform.liveState(convId)).running, 'always turn idle');
  assert.equal(
    platform.listApprovals('pending').filter((a) => a.conversationId === convId).length,
    0,
  );
});

test('mixed tool round (allowed + ask) parks only the ask tool with zero extra suspension inference and releases on abort', async () => {
  const platform = activePlatform!;
  const bot = createAskShellBot(platform, 'MixedBot');
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);

  const marker = path.join(data, 'marker-mixed.txt');
  const reqBefore = llmRequests;
  await platform.sendUserMessage({ botId: bot.id, text: `MIXED_BASH:printf mixed > ${JSON.stringify(marker)}` });

  const pending = await waitFor(
    () => platform.listApprovals('pending').find((a) => a.conversationId === convId),
    'mixed round pending approval',
  );
  await waitUntilToolSleeping(platform, convId, 'mixed-round ask tool sleeping');
  // #623: 这一轮 list_dir 已经 done、bash 仍 sleeping —— 侧栏必须读成「等你」，不是在跑。
  await waitFor(async () => {
    const live = await platform.liveState(convId);
    return live.tools.some((tool) => tool.status === 'done') && live.tools.some((tool) => tool.status === 'sleeping');
  }, 'mixed round holds a settled slot beside the sleeping one');
  assert.equal(
    platform.botStatuses()[bot.id],
    'waiting',
    'a settled tool beside a sleeping one must still read as waiting, not busy (#623)',
  );
  assert.equal(fs.existsSync(marker), false);
  assert.equal(llmRequests - reqBefore, 1, 'mixed round must not spend an extra model request while tool sleeps');

  await platform.abortThread(convId);
  assert.equal(platform.db.getApproval(pending.id)?.status, 'denied');
  assert.equal(platform.db.getApproval(pending.id)?.decidedBy, 'released');
});

test('reopening a conversation whose tool sleeps on approval keeps the sidebar status waiting (#623)', async () => {
  const platform = activePlatform!;
  const bot = createAskShellBot(platform, 'SubscribeWaitingBot');
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);

  const marker = path.join(data, 'marker-subscribe-waiting.txt');
  await platform.sendUserMessage({ botId: bot.id, text: `RUN_BASH:printf subscribe > ${JSON.stringify(marker)}` });
  const pending = await waitFor(
    () => platform.listApprovals('pending').find((a) => a.conversationId === convId),
    'pending approval before subscribing',
  );
  await waitUntilToolSleeping(platform, convId, 'tool sleeping before the session is reopened');
  assert.equal(platform.botStatuses()[bot.id], 'waiting', 'the commit observer already reads the parked tool as waiting');

  // 生产路径：打开会话时前端建立订阅（src/server.ts），订阅里的首帧 live 会重新上报运行状态。
  const lives: Array<{ running: boolean }> = [];
  const unsubscribe = platform.subscribe(convId, {
    onEntries: () => {},
    onLive: (live) => lives.push({ running: live.running }),
  });
  await waitFor(() => lives.length > 0, 'first live frame delivered to the fresh subscription');
  assert.equal(
    platform.botStatuses()[bot.id],
    'waiting',
    'opening the session must not flip a tool parked on approval back to busy (#623)',
  );
  // 订阅的首帧之后还要稳住：旧实现里状态会一直卡在 busy，没有任何 pi.live 提交把它掰回来。
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(platform.botStatuses()[bot.id], 'waiting', 'status must stay waiting once the subscription settled');
  assert.equal(lives.length > 0, true);
  unsubscribe();

  await platform.abortThread(convId);
  assert.equal(platform.db.getApproval(pending.id)?.status, 'denied');
});

function queueHas(live: { queue?: Array<{ text?: string }> }, snippet: string): boolean {
  return Boolean(live.queue?.some((item) => (item.text ?? '').includes(snippet)));
}

async function queueFollowUpWhileRunning(platform: InstanceType<typeof Platform>, botId: string, convId: string, text: string): Promise<void> {
  await waitFor(async () => (await platform.liveState(convId)).running, 'turn started so follow-up can queue');
  await platform.sendUserMessage({ botId, text, mode: 'followUp' });
}

test('sleeping tool approval holds pre-queued follow-up until approved turn completes', async () => {
  const platform = activePlatform!;
  const bot = createAskShellBot(platform, 'ApprovalHoldQueueBot');
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  answeredUserTurns.length = 0;

  const marker = path.join(data, 'marker-approval-queue.txt');
  const sending = platform.sendUserMessage({ botId: bot.id, text: `RUN_BASH:printf allowed > ${JSON.stringify(marker)}` });
  await queueFollowUpWhileRunning(platform, bot.id, convId, 'QUEUED_FOLLOWUP');
  await sending;

  const pending = await waitFor(() => {
    return platform.listApprovals('pending').find((a) => a.conversationId === convId);
  }, 'pending approval with queued follow-up');
  await waitUntilToolSleeping(platform, convId, 'tool sleeping with queued follow-up');
  await waitFor(async () => queueHas(await platform.liveState(convId), 'QUEUED_FOLLOWUP'), 'follow-up still queued while tool sleeps');
  assert.equal(
    answeredUserTurns.some((text) => text.includes('QUEUED_FOLLOWUP')),
    false,
    'queued follow-up must not start while tool is sleeping on approval',
  );

  const decided = await platform.decideApproval(pending.id, 'allow');
  assert.equal(decided?.status, 'allowed');
  await waitFor(() => fs.existsSync(marker), 'approved tool executed after signal wake');
  await waitFor(async () => {
    const live = await platform.liveState(convId);
    if (live.running) return false;
    return answeredUserTurns.some((text) => text.includes('QUEUED_FOLLOWUP')) ? live : false;
  }, 'queued follow-up ran after approved turn finished');

  const entries = await platform.transcript(convId);
  const toolDoneIdx = entries.findIndex((e) => e.role === 'assistant' && String(e.text ?? '').includes('工具执行完毕：'));
  const queueIdx = entries.findIndex((e) => e.role === 'assistant' && String(e.text ?? '').includes('开始处理排队对话'));
  assert.ok(toolDoneIdx >= 0 && queueIdx > toolDoneIdx, 'approved tool turn must finish before pre-queued follow-up');
});

test('interrupting a sleeping approval turn runs the new message immediately without executing the parked tool', async () => {
  const platform = activePlatform!;
  const bot = createAskShellBot(platform, 'ApprovalInterruptBot');
  const convId = String((await platform.ensureDmThread(bot.id)).id);
  const marker = path.join(data, 'marker-approval-interrupt.txt');
  await platform.sendUserMessage({ botId: bot.id, text: `RUN_BASH:printf allowed > ${JSON.stringify(marker)}` });
  await waitUntilToolSleeping(platform, convId, 'approval tool sleeping');
  const pending = platform.listApprovals('pending').find((a) => a.conversationId === convId);
  assert.ok(pending);
  answeredUserTurns.length = 0;

  const hono = new Hono();
  registerThreads(hono, platform);
  const startedAt = performance.now();
  const posted = await hono.request(`/api/bots/${bot.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'QUEUED_FOLLOWUP unrelated work', mode: 'interrupt' }),
  });
  assert.equal(posted.status, 200);
  await waitFor(
    () => answeredUserTurns.some((text) => text.includes('QUEUED_FOLLOWUP')),
    'interrupting message starts immediately',
    2000,
  );
  assert.ok(performance.now() - startedAt < 2000, 'interrupt must start the new turn in under 2 seconds');
  await waitFor(async () => !(await platform.liveState(convId)).running, 'interrupt turn finishes');
  assert.equal(fs.existsSync(marker), false);
  assert.equal(platform.db.getApproval(pending.id)?.status, 'denied');
  assert.equal(platform.db.getApproval(pending.id)?.decidedBy, 'released');
});

test('deferred approval: restart with a pre-card queued follow-up still finishes the approved turn before the queued follow-up', async () => {
  const platform1 = activePlatform!;
  const bot = createAskShellBot(platform1, 'RestartQueueBot');
  const dm = await platform1.ensureDmThread(bot.id);
  const convId = String(dm.id);
  answeredUserTurns.length = 0;

  const marker = path.join(data, 'marker-restart-queue.txt');
  const sending = platform1.sendUserMessage({ botId: bot.id, text: `RUN_BASH:printf restarted > ${JSON.stringify(marker)}` });
  await queueFollowUpWhileRunning(platform1, bot.id, convId, 'QUEUED_FOLLOWUP');
  await sending;

  const pending = await waitFor(() => {
    return platform1.listApprovals('pending').find((a) => a.conversationId === convId);
  }, 'pending approval before restart with queue');
  await waitUntilToolSleeping(platform1, convId, 'tool sleeping before restart with queue');
  await waitFor(async () => queueHas(await platform1.liveState(convId), 'QUEUED_FOLLOWUP'), 'follow-up still queued before restart');

  await platform1.stop();
  activePlatform = undefined;
  const platform2 = await startFreshPlatform();
  const survived = platform2.listApprovals('pending').find((a) => a.id === pending.id);
  assert.ok(survived, 'pending approval must survive restart');
  answeredUserTurns.length = 0;

  const decided = await platform2.decideApproval(pending.id, 'allow');
  assert.equal(decided?.status, 'allowed');
  await waitFor(() => fs.existsSync(marker), 'resumed tool executed after restart with queue');
  await waitFor(async () => {
    const live = await platform2.liveState(convId);
    if (live.running) return false;
    return answeredUserTurns.some((text) => text.includes('QUEUED_FOLLOWUP')) ? live : false;
  }, 'queued follow-up ran after restart resume');

  const entries = await platform2.transcript(convId);
  const toolDoneIdx = entries.findIndex((e) => e.role === 'assistant' && String(e.text ?? '').includes('工具执行完毕：'));
  const queueIdx = entries.findIndex((e) => e.role === 'assistant' && String(e.text ?? '').includes('开始处理排队对话'));
  assert.ok(toolDoneIdx >= 0 && queueIdx > toolDoneIdx, 'after restart, approved tool turn must finish before old queued follow-up');
});

test('subagent deferred approval holds work item in drain until user decides and then completes', async () => {
  const { loadSecurityPolicy, saveSecurityPolicy } = await import('../src/domain/security.js');
  const prevPolicy = loadSecurityPolicy();
  saveSecurityPolicy({ ...prevPolicy, backgroundApproval: 'ask' });
  try {
    const platform = activePlatform!;
    const bot = platform.store.createBot({ name: 'ParentSubBot', model: fakeModel });
    const dm = await platform.ensureDmThread(bot.id);
    const dmConvId = String(dm.id);

    const subMarker = path.join(data, 'marker-subagent.txt');
    const worker = createAskShellBot(platform, 'WorkerExecBot');
    await platform.ensureDmThread(worker.id);
    const assigned = await platform.assignTask({
      fromConversationId: dmConvId,
      toBotId: worker.id,
      title: 'Deferred worker task',
      spec: `RUN_BASH:printf worker-ok > ${JSON.stringify(subMarker)}`,
    });
    assert.equal(assigned.ok, true);
    const task = assigned.task!;

    const pending = await waitFor(() => {
      return platform.listApprovals('pending').find((a) => a.botId === worker.id);
    }, 'worker task pending approval');

    // Tool sleeps in beforeTool while approval is pending; work item must remain running until user decides
    await new Promise((r) => setTimeout(r, 200));
    const midTask = platform.db.getTask(task.id);
    assert.equal(midTask?.status, 'running', 'work item must remain running while awaiting deferred approval');
    assert.equal(fs.existsSync(subMarker), false);

    await platform.decideApproval(pending.id, 'allow');
    await waitFor(() => fs.existsSync(subMarker), 'worker task executed tool after approval');
    const doneTask = await waitFor(() => {
      const row = platform.db.getTask(task.id);
      return row?.status === 'completed' ? row : undefined;
    }, 'worker task completed after deferred approval resume');
    assert.equal(doneTask.status, 'completed');
  } finally {
    saveSecurityPolicy(prevPolicy);
  }
});

test('busy codemode caught nested approval still delivers fallback app.approval-resume via steer and hides it from live.queue', async () => {
  const platform = activePlatform!;
  const created = createAskShellBot(platform, 'BusySteerBot');
  const bot = platform.store.saveBot({ ...created, plugins: { add: ['codemode'] } });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);

  const marker = path.join(data, 'marker-busy-steer.txt');
  const gate = createBusyMixedGate();
  activeBusyGate = gate;
  try {
    await platform.sendUserMessage({
      botId: bot.id,
      text: `NESTED_CAUGHT_CODEMODE_BASH:printf busy-steered > ${JSON.stringify(marker)}`,
    });

    const pending = await waitFor(
      () => platform.listApprovals('pending').find((a) => a.conversationId === convId),
      'busy codemode nested round pending approval',
    );
    await gate.entered;

    const liveBeforeDecide = await platform.liveState(convId);
    assert.equal(liveBeforeDecide.running, true);
    assert.equal(liveBeforeDecide.waitingForUser, undefined, 'active tool round must not be in afterRun card-hold');

    const decided = await platform.decideApproval(pending.id, 'allow');
    assert.equal(decided?.status, 'allowed');

    const liveAfterDecide = await platform.liveState(convId);
    assert.equal((liveAfterDecide.queue ?? []).length, 0, 'approval resume must not be exposed in live.queue');

    const inbox = await platform.harnessInstance.snapshot(InboxDoc, conversationIdOf(convId), BACKGROUND_CONTEXT);
    const resumeItem = inbox?.items.find((item) => item.entry?.kind === 'app.approval-resume');
    assert.ok(resumeItem, 'raw InboxDoc should hold queued app.approval-resume for already-settled nested tool');
    assert.equal(resumeItem.mode, 'steer', 'active turn approval resume must use steer mode');

    gate.release();

    await waitFor(() => fs.existsSync(marker), 'steered approval resume executed bash before run ended');
    await waitFor(async () => !(await platform.liveState(convId)).running, 'busy steered run returned idle');
    assert.equal(fs.readFileSync(marker, 'utf8'), 'busy-steered');

    const transcript = await platform.transcript(convId);
    assert.equal(
      transcript.some((entry) => String(entry.text ?? '').includes('用户已批准工具调用审批')),
      false,
      'app.approval-resume must remain hidden from transcript',
    );
  } finally {
    gate.release();
    activeBusyGate = undefined;
  }
});

test('aborting a busy conversation does not replay queued app.approval-resume while keeping user queued app.chat', async () => {
  const platform = activePlatform!;
  const created = createAskShellBot(platform, 'BusyAbortBot');
  const bot = platform.store.saveBot({ ...created, plugins: { add: ['codemode'] } });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);

  const marker = path.join(data, 'marker-busy-abort.txt');
  const gate = createBusyMixedGate();
  activeBusyGate = gate;
  answeredUserTurns.length = 0;
  try {
    await platform.sendUserMessage({
      botId: bot.id,
      text: `NESTED_CAUGHT_CODEMODE_BASH:printf never-run > ${JSON.stringify(marker)}`,
    });

    const pending = await waitFor(
      () => platform.listApprovals('pending').find((a) => a.conversationId === convId),
      'busy abort pending approval',
    );
    await gate.entered;

    const decided = await platform.decideApproval(pending.id, 'allow');
    assert.equal(decided?.status, 'allowed');

    await platform.sendUserMessage({ botId: bot.id, text: 'USER_AFTER_ABORT', mode: 'followUp' });

    const liveQueued = await platform.liveState(convId);
    assert.equal(liveQueued.queue?.length, 1, 'live.queue should only show the user message, not app.approval-resume');
    assert.ok(liveQueued.queue?.[0]?.text.includes('USER_AFTER_ABORT'));

    const conv = await platform.harnessInstance.conversation(conversationIdOf(convId), BACKGROUND_CONTEXT);
    assert.ok(conv);
    const beforeAbortEntries = await conv.entries({ order: 'ascending' }, 200, undefined, BACKGROUND_CONTEXT);
    const maxSeqBeforeAbort = Math.max(0, ...beforeAbortEntries.items.map((e) => Number(e.id)));

    const aborting = platform.abortThread(convId);
    gate.release();
    await aborting;

    await waitFor(
      async () =>
        !(await platform.liveState(convId)).running &&
        answeredUserTurns.some((text) => text.includes('USER_AFTER_ABORT')),
      'recovered user follow-up ran and settled after abort',
    );

    assert.equal(fs.existsSync(marker), false, 'revoked approval grant must not execute after abort');

    const afterAbortEntries = await conv.entries({ order: 'ascending' }, 200, undefined, BACKGROUND_CONTEXT);
    const replayedResume = afterAbortEntries.items.some(
      (e) => Number(e.id) > maxSeqBeforeAbort && e.kind === 'app.approval-resume',
    );
    assert.equal(replayedResume, false, 'withdrawn app.approval-resume must not be replayed after abort');
  } finally {
    gate.release();
    activeBusyGate = undefined;
  }
});

test('mixed round with sleeping approval prevents subsequent tool rounds without duplicate approvals', async () => {
  const platform = activePlatform!;
  const bot = createAskShellBot(platform, 'RunawayHardBrakeBot');
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);

  const marker1 = path.join(data, 'marker-runaway-1.txt');
  const marker2 = path.join(data, 'marker-runaway-2.txt');
  const reqBefore = llmRequests;

  await platform.sendUserMessage({
    botId: bot.id,
    text: `RUNAWAY_MIXED_BASH:printf primary > ${JSON.stringify(marker1)}|printf runaway > ${JSON.stringify(marker2)}`,
  });

  const pending = await waitFor(
    () => platform.listApprovals('pending').find((a) => a.conversationId === convId),
    'runaway mixed round pending approval',
  );
  await waitUntilToolSleeping(platform, convId, 'mixed round ask tool sleeping');

  assert.equal(
    platform.listApprovals('pending').filter((a) => a.conversationId === convId).length,
    1,
    'parked round must not trigger Round 2 or create duplicate approval cards',
  );
  assert.equal(fs.existsSync(marker1), false);
  assert.equal(fs.existsSync(marker2), false);
  assert.equal(
    llmRequests - reqBefore,
    1,
    'round stays parked in tools phase at 1 LLM request until approved',
  );

  const decided = await platform.decideApproval(pending.id, 'allow');
  assert.equal(decided?.status, 'allowed');
  await waitFor(() => fs.existsSync(marker1), 'approved primary command executed after signal wake');
  await waitFor(async () => !(await platform.liveState(convId)).running, 'resumed run idle after signal wake');
  assert.equal(fs.readFileSync(marker1, 'utf8'), 'primary');
  assert.equal(fs.existsSync(marker2), false, 'Round 2 runaway command must never have been issued');
});

test('new user message after codemode approval card hold starts a fresh run while leaving old approval pending', async () => {
  const platform = activePlatform!;
  const created = createAskShellBot(platform, 'NewTurnAfterBrakeBot');
  const bot = platform.store.saveBot({ ...created, plugins: { add: ['codemode'] } });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);

  const markerHeld = path.join(data, 'marker-brake-held.txt');
  nestedCodemodeRun = true;
  try {
    await platform.sendUserMessage({
      botId: bot.id,
      text: `NESTED_CODEMODE_BASH:printf held > ${JSON.stringify(markerHeld)}`,
    });

    const pending = await waitFor(
      () => platform.listApprovals('pending').find((a) => a.conversationId === convId),
      'held pending approval before new user turn',
    );
    await waitUntilWaitingForUser(platform, convId, 'nested approval pause parked in afterRun card hold');
  } finally {
    nestedCodemodeRun = false;
  }

  const pending = platform.listApprovals('pending').find((a) => a.conversationId === convId)!;
  const hono = new Hono();
  registerThreads(hono, platform);
  answeredUserTurns.length = 0;

  const posted = await hono.request(`/api/bots/${bot.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'NEW_TURN_LIST_DIR' }),
  });
  assert.equal(posted.status, 200);

  await waitFor(async () => {
    const live = await platform.liveState(convId);
    if (live.running) return false;
    const entries = await platform.transcript(convId);
    return entries.some((e) => e.role === 'assistant' && String(e.text ?? '').includes('工具执行完毕：'))
      ? entries
      : false;
  }, 'new user turn executed list_dir without being blocked by prior run pause');

  assert.ok(platform.listApprovals('pending').some((a) => a.id === pending.id));
  assert.equal(fs.existsSync(markerHeld), false);

  await platform.abortThread(convId);
  assert.equal(platform.db.getApproval(pending.id)?.status, 'denied');
});

test('BotDb migrates legacy v4 approvals table to v5 without dropping rows', () => {
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-legacy-approvals-'));
  try {
    const prevData = process.env.PI_BOT_DATA;
    const dbFile = path.join(legacyDir, 'bot.db');
    const raw = new DatabaseSync(dbFile);
    raw.exec(`
      CREATE TABLE approvals (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        task_id TEXT,
        tool TEXT NOT NULL,
        capability TEXT NOT NULL,
        args TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        decided_by TEXT
      );
      INSERT INTO approvals (id, bot_id, conversation_id, task_id, tool, capability, args, reason, status, created_at)
      VALUES ('ap-legacy', 'b1', '1', NULL, 'bash', 'shell', '{"command":"ls"}', 'legacy', 'pending', 1700000000000);
      PRAGMA user_version = 4;
    `);
    raw.close();

    // Open using BotDb pointing at legacyDir? PATHS.data is cached at import time, so inspect BotDb migrate SQL via BotDb with file
    // Verify schema version constant bumped past v4
    assert.ok(BOT_DB_SCHEMA_VERSION >= 5);
    void prevData;
    const migrated = new BotDb(dbFile);
    const row = migrated.getApproval('ap-legacy');
    assert.ok(row);
    assert.equal(row.status, 'pending');
    assert.equal(row.remember, false);
    assert.equal(row.callId, null);
    migrated.close();
  } finally {
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }
});

test('codemode 脚本里被挂起的审批把刹车冒泡到父调用：本轮就停，不多要一轮模型请求', async () => {
  const platform = activePlatform!;
  const created = createAskShellBot(platform, 'CodemodeBrakeBot');
  const bot = platform.store.saveBot({ ...created, plugins: { add: ['codemode'] } });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);

  const marker = path.join(data, 'marker-codemode-nested.txt');
  const reqBefore = llmRequests;
  nestedCodemodeRun = true;
  try {
    await platform.sendUserMessage({
      botId: bot.id,
      text: `NESTED_CODEMODE_BASH:printf nested > ${JSON.stringify(marker)}`,
    });

    const pending = await waitFor(
      () => platform.listApprovals('pending').find((a) => a.conversationId === convId),
      'nested codemode pending approval',
    );
    await waitUntilWaitingForUser(platform, convId, 'nested approval terminates the round into card hold');

    // 嵌套调用的结果带不了 control（底座 nestedResult 丢掉），必须由最外层 codemode 调用承载 terminate；
    // 没有冒泡时这里会是 2：codemode 照常完成，模型被多要一轮。
    assert.equal(
      llmRequests - reqBefore,
      1,
      'nested deferral must end its own round: exactly one model request',
    );
    assert.equal(fs.existsSync(marker), false, 'command waiting for approval must not execute');
    assert.equal(
      platform.listApprovals('pending').filter((a) => a.conversationId === convId).length,
      1,
      'nested deferral must not create duplicate approvals',
    );

    const entries = await platform.transcript(convId);
    const codemodeEntry = entries.find((e) => e.role === 'tool' && e.toolName === 'codemode');
    assert.ok(codemodeEntry, 'codemode call should appear in the timeline');
    const codemodeText = String(codemodeEntry.text ?? '');
    assert.ok(codemodeText.includes('已挂起等待确认'), `parent result should explain the suspension: ${codemodeText}`);
    assert.ok(codemodeText.includes(pending.id), 'parent result should carry the approval id');
  } finally {
    nestedCodemodeRun = false;
  }
});

test('brakeDecision 不依赖 run.turns 单调：同一个 run 的计数重来（onYield / continue）仍要拦住', () => {
  const paused = { runFirst: 12, pausedAtTurn: 3 };
  // 常态：轮次往前走一格 → 拦。
  assert.deepEqual(brakeDecision(paused, 12, 4), { block: true, restart: false });
  // onYield 续跑 / 失败后 continue 会把 turns 归零而 run.first 不变：旧判据（turns > pausedAtTurn）在此放行，
  // 等于审批未决时让工具真跑起来，而且 first 没变、状态也永远不清理。
  assert.deepEqual(brakeDecision(paused, 12, 0), { block: true, restart: true });
  assert.deepEqual(brakeDecision(paused, 12, 3), { block: true, restart: true });
  // 换了 run（用户新消息）：解除。
  assert.deepEqual(brakeDecision(paused, 13, 1), { block: false, restart: false });
  // 读不到轮次：宁可刹住（fail-safe），不能当成「没暂停」。
  assert.deepEqual(brakeDecision(paused, 12, undefined), { block: true, restart: true });
});

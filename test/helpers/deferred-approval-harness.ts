import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-deferred-approval-home-'));
export const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-deferred-approval-data-'));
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

export let llmRequests = 0;
let callCounter = 0;
export const answeredUserTurns: string[] = [];

export interface BusyMixedGate {
  entered: Promise<void>;
  markEntered: () => void;
  release: () => void;
  wait: Promise<void>;
}

export function createBusyMixedGate(): BusyMixedGate {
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

/**
 * 测试文件持有可赋值的模块级 `let activePlatform` / `nestedCodemodeRun` / `activeBusyGate`，
 * 通过 {@link bindDeferredApprovalState} 把 getter / setter 交给本模块：ESM 不能给导入进来的 `let` 赋值，
 * 用例正文里的重赋值才能保持一字不改。
 *
 * 嵌套 codemode 场景：让模型在拿到挂起结果后「继续调工具」，用来验证刹车有没有终结本轮。
 */
type BoundGetSet<T> = { get: () => T; set: (value: T) => void };

let stateBinding:
  | {
      activePlatform: BoundGetSet<any>;
      nestedCodemodeRun: BoundGetSet<boolean>;
      activeBusyGate: BoundGetSet<BusyMixedGate | undefined>;
    }
  | undefined;

function getNestedCodemodeRun(): boolean {
  return stateBinding?.nestedCodemodeRun.get() ?? false;
}

function getActiveBusyGate(): BusyMixedGate | undefined {
  return stateBinding?.activeBusyGate.get();
}

export const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    void (async () => {
      llmRequests += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages?: OpenAiMessage[] };
      const messages = body.messages ?? [];
      const last = messages.at(-1);

      if (last?.role === 'tool') {
        const text = messageText(last);
        if (getNestedCodemodeRun() && text.includes('已挂起等待确认')) {
          writeSseToolCalls(res, [{ id: `tc_${++callCounter}`, name: 'bash', args: { command: 'printf nested-round2' } }]);
          return;
        }
        const busyMixedUser = [...messages]
          .reverse()
          .find((m) => m.role === 'user' && messageText(m).includes('BUSY_MIXED_BASH:'));
        if (busyMixedUser && text.includes('操作需要用户审批，已挂起等待确认') && getActiveBusyGate()) {
          const gate = getActiveBusyGate()!;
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
        const cmdMatch = priorText.match(/(?:RUN_BASH|BUSY_MIXED_BASH):([^\n]+)/);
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

export const { createPlatform, Platform } = await import('../../src/cli/create-platform.js');
export const { conversationIdOf } = await import('../../src/runtime/ids.js');
export const { registerApprovals } = await import('../../src/routes/approvals.js');
export const { registerThreads } = await import('../../src/routes/threads.js');
const { saveSecurityPolicy } = await import('../../src/domain/security.js');
export const { BotDb, BOT_DB_SCHEMA_VERSION } = await import('../../src/db.js');
export const { brakeDecision } = await import('../../src/plugins/security.js');

saveSecurityPolicy({ preset: 'standard' });

export type DeferredApprovalStateBinding = {
  activePlatform: BoundGetSet<InstanceType<typeof Platform> | undefined>;
  nestedCodemodeRun: BoundGetSet<boolean>;
  activeBusyGate: BoundGetSet<BusyMixedGate | undefined>;
};

export function bindDeferredApprovalState(binding: DeferredApprovalStateBinding): void {
  stateBinding = binding;
}

export async function startFreshPlatform(): Promise<InstanceType<typeof Platform>> {
  const p = createPlatform();
  await p.start();
  stateBinding?.activePlatform.set(p);
  return p;
}

export async function waitFor<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

/** D259：弹审批卡后会话仍 busy（waitingForUser），不再等到 running=false。 */
export async function waitUntilWaitingForUser(
  platform: InstanceType<typeof Platform>,
  convId: string,
  label: string,
): Promise<void> {
  await waitFor(async () => {
    const live = await platform.liveState(convId);
    return live.waitingForUser && live.running ? live : false;
  }, label);
}

export const fakeModel = { provider: 'fake', modelId: 'fake-1' };
const askShellSecurity = { rules: { shell: 'ask' as const } };

export function createAskShellBot(platform: InstanceType<typeof Platform>, name: string) {
  const created = platform.store.createBot({ name, model: fakeModel });
  return platform.store.saveBot({ ...created, security: askShellSecurity });
}

export function queueHas(live: { queue?: Array<{ text?: string }> }, snippet: string): boolean {
  return Boolean(live.queue?.some((item) => (item.text ?? '').includes(snippet)));
}

export async function queueFollowUpWhileRunning(platform: InstanceType<typeof Platform>, botId: string, convId: string, text: string): Promise<void> {
  await waitFor(async () => (await platform.liveState(convId)).running, 'turn started so follow-up can queue');
  await platform.sendUserMessage({ botId, text, mode: 'followUp' });
}

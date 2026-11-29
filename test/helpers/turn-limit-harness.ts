import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/** The half sentence the round-capped run manages to write before the cap stops it (spec §1 case 6). */
export const HALF_SENTENCE = '我先把文件读完了，接下来';

// ---------------------------------------------------------------- scripted provider

/** One request → one reply. The key is the conversation, the number is that conversation's request count. */

/**
 * 每个用例自己的剧本：给「这个键的第几次请求」挑一种回法。默认剧本就是用例 1 依赖的那个——工单会话的第一轮
 * 先跑一次工具（`maxTurns=1`，于是那一次就撞上限）。
 */
const defaultReplyFor: (key: string, n: number) => 'tool' | 'answer' = (key, n) => (key === 'work-order' && n === 1 ? 'tool' : 'answer');

/**
 * Optional accessors for the three mutable provider flags (`providerError` / `replyFor` / `holdWorkOrder`).
 * Cap tests omit this and use the default script above. Provider-error tests pass getters (and a
 * `holdWorkOrder` setter, which {@link releaseHeldWorkOrders} uses to set the flag back to false)
 * so those test bodies can keep assigning the original module-level bindings.
 */
export type TurnLimitHarnessFlags = {
  getProviderError: () => string | null;
  getReplyFor: () => (key: string, n: number) => 'tool' | 'answer';
  getHoldWorkOrder: () => boolean;
  setHoldWorkOrder: (value: boolean) => void;
};

const sse = (res: http.ServerResponse): void => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
};

function chunk(res: http.ServerResponse, delta: Record<string, unknown>, finish: string | null): void {
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-turn-limit',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'scripted-1',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`,
  );
}

function answer(res: http.ServerResponse, text: string): void {
  sse(res);
  chunk(res, { role: 'assistant', content: text }, null);
  chunk(res, {}, 'stop');
  res.write('data: [DONE]\n\n');
  res.end();
}

/** A tool round: the answer carries both text (the half sentence) and one call, so the tool actually runs. */
function toolCall(res: http.ServerResponse, call: { name: string; args: unknown }, text: string): void {
  sse(res);
  chunk(
    res,
    {
      role: 'assistant',
      content: text,
      tool_calls: [
        {
          index: 0,
          id: `call_${Math.random().toString(36).slice(2, 8)}`,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        },
      ],
    },
    null,
  );
  chunk(res, {}, 'tool_calls');
  res.write('data: [DONE]\n\n');
  res.end();
}

/** The first user message of the context — enough to tell the work-order session from the delegator dm. */
function firstUserText(body: unknown): string {
  const messages = (body as { messages?: { role?: string; content?: unknown }[] })?.messages ?? [];
  const first = messages.find((message) => message.role === 'user');
  const content = first?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'object' && part && 'text' in part ? String((part as { text: string }).text) : ''))
      .join('\n');
  }
  return '';
}

/**
 * Which run this request belongs to.
 *
 * `委派任务 #` is the hand-off into the work-order session (the only place this test burns turns); `[任务 #` is the
 * receipt waking the delegator's dm; anything else is background noise (memory, compaction) and gets a short answer.
 */
function routeKey(first: string): string {
  if (first.startsWith('<event kind="task_spec"')) return 'work-order';
  if (first.startsWith('<event kind="work_receipt"')) return 'delegator';
  return 'other';
}

export async function startTurnLimitHarness({
  home,
  data,
  flags,
}: {
  home: string;
  data: string;
  flags?: TurnLimitHarnessFlags;
}) {
  void data;

  const requests = new Map<string, number>();
  /**
   * When set, the work-order session's requests fail at the provider instead of answering.
   *
   * The body carries Zhipu/Z.ai's code `1308` (usage limit reached), which pi-ai treats as **non-retryable**
   * (`pi-ai/dist/utils/retry.js`: `"code"\s*:\s*"?1308`), so the run fails at once instead of burning 3 retries.
   */
  let providerError: string | null = null;
  let replyFor: (key: string, n: number) => 'tool' | 'answer' = defaultReplyFor;
  /**
   * 把工单会话的请求挂住不答（P0-2 用例需要「这一轮还在 `running`」的那个窗口），
   * {@link releaseHeldWorkOrders} 一次性收尾。
   */
  let holdWorkOrder = false;
  const heldWorkOrders: http.ServerResponse[] = [];

  const resolved: TurnLimitHarnessFlags = flags ?? {
    getProviderError: () => providerError,
    getReplyFor: () => replyFor,
    getHoldWorkOrder: () => holdWorkOrder,
    setHoldWorkOrder: (value) => {
      holdWorkOrder = value;
    },
  };

  function releaseHeldWorkOrders(text = '这一轮到此为止。'): void {
    resolved.setHoldWorkOrder(false);
    for (const res of heldWorkOrders.splice(0)) {
      if (res.destroyed || res.writableEnded) continue;
      answer(res, text);
    }
  }

  const provider = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (part) => (raw += part));
    req.on('end', () => {
      let body: unknown = {};
      try {
        body = JSON.parse(raw);
      } catch {
        // keep {} — the routing below still answers
      }
      const key = routeKey(firstUserText(body));
      const n = (requests.get(key) ?? 0) + 1;
      requests.set(key, n);
      if (key === 'work-order' && resolved.getProviderError()) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(resolved.getProviderError());
        return;
      }
      if (key === 'work-order' && resolved.getHoldWorkOrder()) {
        heldWorkOrders.push(res);
        return;
      }
      if (resolved.getReplyFor()(key, n) === 'tool') {
        // First tool round of a run: the cap is 1, so the harness ends the run right after this one.
        toolCall(res, { name: 'todo_write', args: { items: [{ text: 'burn one tool round', status: 'in_progress' }] } }, HALF_SENTENCE);
        return;
      }
      answer(res, key === 'work-order' ? '这一轮已经把结论写完了。' : '收到。');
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
          models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100_000, maxTokens: 2048 }],
        },
      },
    }),
  );

  const { platform } = await import('../../src/server.js');
  const { defineTask } = await import('@earendil-works/pi-durable');
  const { writeGlobalSettings } = await import('../../src/domain/settings.js');
  const { conversationIdOf } = await import('../../src/runtime/ids.js');
  type WorkTask = import('../../src/runtime/work-task.js').WorkTask;

  const ctx = BACKGROUND_CONTEXT;
  const fakeModel = { provider: 'fake', modelId: 'fake-1' };
  // The circuit breaker, not a work budget: the smallest value that can still stop a run (spec §5 leaves 200 alone).
  writeGlobalSettings({ 'runtime.maxTurns': 1 });

  const pm = platform.store.createBot({ name: 'TL-PM', model: fakeModel });
  const dev = platform.store.createBot({ name: 'TL-DEV', model: fakeModel });
  const pmDm = String((await platform.ensureDmThread(pm.id)).id);

  /** The real `app.work` phases and the real `PluginServices`: these cases exercise the production write path. */
  const phases = (platform as unknown as { workTask: WorkTask }).workTask.definition.phases;

  type Row = Parameters<typeof platform.db.upsertTask>[0];

  const boardRow = (overrides: Partial<Row> = {}): Row => ({
    id: `tturn-${Math.random().toString(36).slice(2, 8)}`,
    title: '轮次上限用例',
    spec: 'spec',
    priority: 'normal',
    status: 'running',
    fromBotId: pm.id,
    fromConversationId: pmDm,
    toBotId: dev.id,
    conversationId: null,
    runtimeTaskId: null,
    depth: 1,
    progress: '已派发',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
    failureReason: '',
    resumeRound: 0,
    ...overrides,
  });

  async function waitFor(predicate: () => boolean, what: string, timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`timed out waiting for ${what}`);
  }

  /** A `TaskRuntime` stand-in for the phases called directly: real conversations, commits recorded. */
  function phaseRuntime(taskId = 909_090) {
    const commits: unknown[] = [];
    return {
      commits,
      runtime: {
        taskId,
        now: () => Date.now(),
        signal: new AbortController().signal,
        commit: async (change: (tx: unknown) => unknown) => {
          commits.push(await change({}));
        },
        sleepUntil: async (until: number, checkpoint: unknown) => {
          commits.push({ status: 'sleeping', until, checkpoint });
        },
        setTimer: () => () => undefined,
        conversation: async (id: number, context: never) => platform.harnessInstance.conversation(id, context),
      },
    };
  }

  /** Everything the delegator's conversation received, so the receipt's text and its request id can both be asserted. */
  async function delegatorInputs(conversationId: string): Promise<{ text: string; requestId?: string }[]> {  const conversation = await platform.harnessInstance.conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return [];
    const out: { text: string; requestId?: string }[] = [];
    let cursor: { toString(): string } | undefined;
    for (let page = 0; page < 20; page += 1) {
      const chunkPage = await conversation.entries({ order: 'ascending' }, 100, cursor as never, ctx);
      for (const record of chunkPage.items) {
        if (record.kind !== 'app.bot-message') continue;
        const message = record.model ?? [];
        const text = message
          .filter((part: { role?: string }) => part.role === 'user')
          .map((part: { content?: unknown }) =>
            typeof part.content === 'string'
              ? part.content
              : Array.isArray(part.content)
                ? part.content.map((piece: { text?: string }) => piece.text ?? '').join('')
                : '',
          )
          .join('\n');
        if (text.trim()) out.push({ text });
      }
      cursor = chunkPage.next as never;
      if (!cursor) break;
    }
    return out;
  }

  const assignmentInput = (taskId: string) => ({
    workId: taskId,
    kind: 'assignment' as const,
    title: '轮次上限用例',
    spec: '把这一轮做完',
    fromBotId: pm.id,
    originConversationId: pmDm,
    executorBotId: dev.id,
    timeoutMin: 5,
  });

  /** A live harness task, so `createTaskWorkerConversation` will open a session owned by it. */
  const Holder = defineTask<{ tag: string }, { phase: 'hold' }, void, object>({
    name: 'test.turn_limit.holder',
    version: 1,
    initial: () => ({ phase: 'hold' }),
    phases: {
      hold: async (_task, runtime) => {
        if (runtime.signal.aborted) return;
        await new Promise<void>((resolve) => runtime.signal.addEventListener('abort', () => resolve(), { once: true }));
      },
    },
  });

  async function liveOwner(tag: string): Promise<string> {
    const id = await platform.harnessInstance.commit(
      async (tx) =>
        tx.createTask(
          Holder,
          { tag },
          { ownership: { kind: 'conversation' }, conversationId: conversationIdOf(pmDm), background: true },
        ),
      ctx,
    );
    return String(id);
  }

  /** Receipts arrive as inputs; a busy delegator dm places them from its inbox, so poll instead of reading once. */
  async function waitForEntries(
    conversationId: string,
    predicate: (entries: { text: string }[]) => boolean,
    what: string,
    timeoutMs = 20_000,
  ): Promise<{ text: string }[]> {
    const deadline = Date.now() + timeoutMs;
    let last: { text: string }[] = [];
    while (Date.now() < deadline) {
      last = await delegatorInputs(conversationId);
      if (predicate(last)) return last;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(`timed out waiting for ${what}; saw:\n${last.map((entry) => entry.text.slice(0, 80)).join('\n')}`);
  }

  return {
    platform,
    provider,
    pm,
    dev,
    pmDm,
    ctx,
    phases,
    fakeModel,
    boardRow,
    waitFor,
    phaseRuntime,
    delegatorInputs,
    assignmentInput,
    liveOwner,
    waitForEntries,
    releaseHeldWorkOrders,
    HALF_SENTENCE,
  };
}

export async function cleanupTurnLimitHarness({
  platform,
  provider,
  home,
  data,
}: {
  platform: { stop: () => Promise<void> };
  provider: http.Server;
  home: string;
  data: string;
}): Promise<void> {
  await platform.stop();
  provider.close();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
}

/**
 * A real process, driven by a scripted model provider that can **hold a request open**.
 *
 * Every scenario in `test/dialog-batch2-race.test.ts` spawns this file as its own `tsx` process with its own data dir,
 * its own harness and its own provider. A model request that the provider refuses to answer is what makes a run
 * genuinely "in flight" — no forged `LiveDoc.run`, no sleeping mock. The provider answers a request only when the
 * scenario says so, so "two rounds end in the same instant" is two HTTP responses written in the same tick, and
 * "cancel while the round is ending" is a cancel issued while a response is still pending.
 *
 * Routing: the reply is chosen from the **first user message** of the request (a worker's first user message is its
 * spec, the executor's dm's is the assignment, a wake-up turn's is the receipt line). Matching anywhere in the body
 * would be ambiguous: the dm's continuation carries the tool-call arguments, i.e. both worker specs.
 *
 * Output: one `RESULT <json>` line on stdout; everything else (logs, warnings) goes to stderr.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

type Scenario =
  | 'two-workers-same-tick'
  | 'one-fails-one-succeeds'
  | 'cancel-vs-announce'
  | 'announce-then-cancel'
  | 'bot-deleted-with-running-task'
  | 'worker-replacement-rounds';

const scenario = process.argv[2] as Scenario;
if (!scenario) {
  console.error('usage: dialog-race-child.mts <scenario>');
  process.exit(2);
}

// The parent passes its own scratch dir: a child that ends without running its exit hooks (some scenarios end on a
// hard exit) still leaves nothing behind in /tmp, because the parent removes the whole dir.
const root = fs.mkdtempSync(path.join(process.env.PI_BOT_RACE_SCRATCH || os.tmpdir(), `pi-bot-race-${scenario}-`));
const data = path.join(root, 'data');
fs.mkdirSync(data, { recursive: true });
const log = (...args: unknown[]) => console.error('[child]', ...args);

// ------------------------------------------------------------------ scripted provider
type Reply =
  | { kind: 'answer'; text: string }
  | { kind: 'toolcalls'; calls: { id: string; name: string; args: unknown }[] }
  | { kind: 'error'; status: number }
  | { kind: 'hang' };

interface PendingRequest {
  key: string;
  firstUser: string;
  res: http.ServerResponse;
  at: number;
}

const hung = new Map<string, PendingRequest>();
const history: { key: string; at: number }[] = [];
const counters = new Map<string, number>();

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
const sendToolCalls = (res: http.ServerResponse, calls: { id: string; name: string; args: unknown }[]) => {
  sse(res);
  chunk(res, {
    role: 'assistant',
    content: null,
    tool_calls: calls.map((call, index) => ({
      index,
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    })),
  });
  chunk(res, {}, 'tool_calls');
  res.write('data: [DONE]\n\n');
  res.end();
};

const messageText = (message: { content?: unknown } | undefined): string => {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) =>
        typeof part === 'string'
          ? part
          : typeof (part as { text?: string })?.text === 'string'
            ? (part as { text: string }).text
            : '',
      )
      .join('\n');
  }
  return '';
};

/**
 * The first user message names the *conversation* (worker spec / assignment), the **last** one names the *turn*.
 * A wake-up receipt is delivered as the newest input, so it is the last user message and must win: keying on the
 * first one would make every later turn of the dm look like the assignment turn.
 */
function userTexts(body: unknown): { first: string; last: string } {
  const messages = (body as { messages?: { role?: string; content?: unknown }[] })?.messages ?? [];
  const users = messages.filter((message) => message.role === 'user');
  return { first: messageText(users[0]), last: messageText(users[users.length - 1]) };
}

const MARKERS: [string, string][] = [
  ['ASSIGN-ONE', 'assign-one'],
  ['ASSIGN-TWO', 'assign-two'],
  ['ASSIGN-SPEC', 'assign'],
  ['WORKER-ALPHA', 'alpha'],
  ['WORKER-BETA', 'beta'],
  ['WORKER-GAMMA', 'gamma'],
];

const routeKey = (first: string, last: string): string => {
  if (last.startsWith('[任务 #') && last.includes('后台一轮结束')) return 'receipt';
  // The newest input names the turn; the first one names the conversation. Two assignments share one dm, so the
  // assignment marker has to be read from the newest input or the second one would look like the first.
  for (const scope of [last, first]) for (const [marker, key] of MARKERS) if (scope.includes(marker)) return key;
  return 'other';
};

/** Scenario hook: what to do with request number `n` of conversation-ish key `key`. */
let decide: (key: string, n: number, firstUser: string) => Reply = () => ({ kind: 'answer', text: 'ok' });

const provider = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', () => {
    let body: unknown = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // keep {} — the routing below answers it
    }
    const { first, last } = userTexts(body);
    const firstUser = first;
    const key = routeKey(first, last);
    const n = (counters.get(key) ?? 0) + 1;
    counters.set(key, n);
    history.push({ key, at: Date.now() });
    const reply = decide(key, n, firstUser);
    log('request', key, n, reply.kind);
    if (reply.kind === 'hang') {
      hung.set(key, { key, firstUser, res, at: Date.now() });
      return;
    }
    if (hung.has(key)) hung.delete(key);
    if (reply.kind === 'answer') sendAnswer(res, reply.text);
    else if (reply.kind === 'toolcalls') sendToolCalls(res, reply.calls);
    else {
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'scripted provider failure', type: 'invalid_request_error' } }));
    }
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

const { platform, app } = await import('../../src/server.js');
const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const ctx = BACKGROUND_CONTEXT;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(label: string, check: () => boolean, ms = 60_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return true;
    await sleep(100);
  }
  log('TIMEOUT', label, JSON.stringify({ counters: [...counters], history }));
  return false;
}

// ------------------------------------------------------------------ storage helpers
const openRuntime = () => new DatabaseSync(path.join(data, 'runtime.db'));
interface SubmissionRow {
  id: number;
  conversation_id: number;
  request_id: string;
  status: string;
  type: string;
  reason?: string;
}
const submissions = (like: string): SubmissionRow[] => {
  const db = openRuntime();
  try {
    return (
      db.prepare('SELECT id, conversation_id, request_id, status, record FROM submissions WHERE request_id LIKE ?').all(like) as {
        id: number;
        conversation_id: number;
        request_id: string;
        status: string;
        record: string;
      }[]
    ).map((row) => {
      const record = JSON.parse(row.record) as { type?: string; reason?: string };
      return {
        id: row.id,
        conversation_id: row.conversation_id,
        // pi-durable stores the request id JSON-quoted; the product builds it without quotes.
        request_id: String(row.request_id).replace(/^"|"$/g, ''),
        status: row.status,
        type: record.type ?? '',
        reason: record.reason,
      };
    });
  } finally {
    db.close();
  }
};

/** Write every held response **in the same tick**: this is the simultaneous-finish window. */
const releaseHeld = (keys: string[], textOf: (key: string) => Reply) => {
  const released: string[] = [];
  for (const key of keys) {
    const pending = hung.get(key);
    if (!pending) continue;
    hung.delete(key);
    const reply = textOf(key);
    if (reply.kind === 'answer') sendAnswer(pending.res, reply.text);
    else if (reply.kind === 'error') {
      pending.res.writeHead(reply.status, { 'content-type': 'application/json' });
      pending.res.end(JSON.stringify({ error: { message: 'scripted provider failure', type: 'invalid_request_error' } }));
    }
    released.push(key);
  }
  log('released in one tick:', released.join(','));
  return released;
};

const bots = {
  delegator: platform.store.createBot({ name: 'A', model: { provider: 'scripted', modelId: 'scripted-1' } }),
  executor: platform.store.createBot({ name: 'B', model: { provider: 'scripted', modelId: 'scripted-1' } }),
};
const delegatorDm = String((await platform.ensureDmThread(bots.delegator.id)).id);
await platform.ensureDmThread(bots.executor.id);

const dispatch = async (title: string, spec: string) => {
  const result = await platform.assignTask({
    fromConversationId: delegatorDm,
    toBotId: bots.executor.id,
    title,
    spec,
  });
  if (!result.ok || !result.task) throw new Error(`dispatch failed: ${result.message}`);
  return result.task.id;
};

const rowOf = (taskId: string) => platform.db.getTask(taskId)!;
const receiptTexts = async (taskId: string) => {
  const dm = String((await platform.ensureDmThread(bots.executor.id)).id);
  const transcript = await platform.transcript(dm, 500);
  return transcript
    .filter((entry) => entry.text.startsWith(`[任务 #${taskId} 后台一轮结束]`))
    .map((entry) => entry.text);
};

const toolCalls = (specs: { key: string; spec: string; fresh?: boolean }[]) => ({
  kind: 'toolcalls' as const,
  calls: specs.map((entry) => ({
    id: `call_${entry.key}`,
    name: 'continue_in_background',
    args: entry.fresh ? { spec: entry.spec, fresh: 'true' } : { spec: entry.spec },
  })),
});
const TWO_CALLS = (specs: { key: string; spec: string; fresh?: boolean }[]) => toolCalls(specs);

const finish = (payload: unknown) => {
  console.log('RESULT ' + JSON.stringify(payload));
  provider.close();
  process.exit(0);
};

try {
  if (scenario === 'two-workers-same-tick' || scenario === 'one-fails-one-succeeds') {
    const failing = scenario === 'one-fails-one-succeeds';
    decide = (key, n) => {
      if (key === 'assign')
        return n === 1
          ? TWO_CALLS([
              { key: 'alpha', spec: 'WORKER-ALPHA 请做甲部分' },
              // Two parallel workers of the same task: the second one must be its own conversation.
              { key: 'beta', spec: 'WORKER-BETA 请做乙部分', fresh: true },
            ])
          : { kind: 'answer', text: '已转到后台，完成后会回来' };
      if (key === 'alpha' || key === 'beta') return { kind: 'hang' };
      return { kind: 'answer', text: '收到回执' };
    };
    const taskId = await dispatch('两个 worker 同拍完成', 'ASSIGN-SPEC 这一轮开两个后台 worker');
    const ready = await waitFor('two workers in flight', () => hung.has('alpha') && hung.has('beta'));
    const beforeRelease = {
      ready,
      row: rowOf(taskId),
      workerRounds: submissions('%worker:%'),
    };
    // One tick, both responses: the two rounds settle together.
    releaseHeld(['alpha', 'beta'], (key) =>
      failing && key === 'alpha'
        ? { kind: 'error', status: 400 }
        : { kind: 'answer', text: `${key} 这一轮做完了` },
    );
    await waitFor('two workerdone receipts', () => submissions('%workerdone:%').length >= 2, 60_000);
    await sleep(1500);
    finish({
      taskId,
      beforeRelease,
      afterRelease: {
        workerRounds: submissions('%worker:%'),
        workerdone: submissions('%workerdone:%'),
        receipts: await receiptTexts(taskId),
        row: rowOf(taskId),
      },
    });
  } else if (scenario === 'cancel-vs-announce') {
    decide = (key, n) => {
      if (key === 'assign') {
        return n === 1
          ? TWO_CALLS([{ key: 'alpha', spec: 'WORKER-ALPHA 请做甲部分' }])
          : { kind: 'answer', text: '已转到后台，完成后会回来' };
      }
      if (key === 'alpha') return { kind: 'hang' };
      return { kind: 'answer', text: '收到回执' };
    };
    const taskId = await dispatch('取消撞车', 'ASSIGN-SPEC 这一轮开一个后台 worker');
    await waitFor('worker in flight', () => hung.has('alpha'));
    // The collision: the cancel goes out in the same turn as the round's ending.
    const cancelPromise = platform.cancelTask({ taskId, reason: '用户取消', fromBotId: bots.delegator.id });
    releaseHeld(['alpha'], () => ({ kind: 'answer', text: 'alpha 这一轮做完了' }));
    const cancel = await cancelPromise;
    const justAfter = rowOf(taskId);
    await sleep(3000);
    const settledRow = rowOf(taskId);
    // A late announcement must not reopen a terminal row.
    const lateAnnounce = platform.announceTask(taskId, { answer: '迟到的完成宣布', status: 'completed' });
    const afterLateAnnounce = rowOf(taskId);
    await sleep(500);
    finish({
      taskId,
      cancel,
      justAfter,
      settledRow,
      lateAnnounce,
      afterLateAnnounce,
      workerdone: submissions('%workerdone:%'),
      workerRounds: submissions('%worker:%'),
      receipts: await receiptTexts(taskId),
      counters: [...counters],
    });
  } else if (scenario === 'announce-then-cancel') {
    decide = (key, n) => {
      if (key === 'assign') {
        return n === 1
          ? TWO_CALLS([{ key: 'alpha', spec: 'WORKER-ALPHA 请做甲部分' }])
          : { kind: 'answer', text: '已转到后台，完成后会回来' };
      }
      if (key === 'alpha') return { kind: 'hang' };
      return { kind: 'answer', text: '收到回执' };
    };
    const taskId = await dispatch('先宣布再取消', 'ASSIGN-SPEC 这一轮开一个后台 worker');
    await waitFor('worker in flight', () => hung.has('alpha'));
    const announced = platform.announceTask(taskId, { answer: '甲部分已经做完，结论在这里。', status: 'completed' });
    const afterAnnounce = rowOf(taskId);
    // The announcement is on the row; now the delegator cancels in the same window.
    const cancel = await platform.cancelTask({ taskId, reason: '用户取消', fromBotId: bots.delegator.id });
    const justAfter = rowOf(taskId);
    releaseHeld(['alpha'], () => ({ kind: 'answer', text: 'alpha 这一轮做完了' }));
    await sleep(2500);
    finish({
      taskId,
      announced,
      afterAnnounce,
      cancel,
      justAfter,
      settledRow: rowOf(taskId),
      workerdone: submissions('%workerdone:%'),
      receipts: await receiptTexts(taskId),
      delegatorTranscript: (await platform.transcript(delegatorDm, 500))
        .filter((entry) => entry.text.includes(taskId))
        .map((entry) => entry.text.slice(0, 400)),
      counters: [...counters],
    });
  } else if (scenario === 'bot-deleted-with-running-task') {
    // Two tasks in flight at once to verify orphan rows are cleaned up when their bot is deleted.
    // v2 runs the work order in its own session. Hold that session open so the row is genuinely running.
    decide = (key) => {
      if (key === 'assign-one' || key === 'assign-two') return { kind: 'hang' };
      return { kind: 'answer', text: '收到回执' };
    };
    const deletedBotId = bots.executor.id;
    const firstTask = await dispatch('删 Bot 时第一单', 'ASSIGN-ONE 这一单在工单会话里执行');
    await waitFor('first session in flight', () => hung.has('assign-one'));
    const secondTask = await dispatch('删 Bot 时第二单', 'ASSIGN-TWO 这一单在工单会话里执行');
    await waitFor('second session in flight', () => hung.has('assign-two'), 60_000);
    const beforeDelete = [rowOf(firstTask), rowOf(secondTask)];
    const runningBefore = platform.db.countRunning(deletedBotId);
    // The real endpoint the UI calls.
    const deleted = await app.request(`/api/bots/${deletedBotId}`, { method: 'DELETE' });
    const deleteBody = await deleted.text();
    const afterDelete = [rowOf(firstTask), rowOf(secondTask)];
    const runningRightAfterDelete = platform.db.countRunning(deletedBotId);
    releaseHeld(['assign-one', 'assign-two'], () => ({ kind: 'answer', text: '这一轮做完了' }));
    await sleep(2_000);
    // The delegator's own conversation must carry the news. The notice is a `followUp`, so it is only placed once the
    // delegator's own turn is over — read it after that turn, and wait for both tasks instead of racing the queue.
    const delegatorTexts = async () =>
      (await platform.transcript(delegatorDm, 500))
        .filter((entry) => entry.text.includes(firstTask) || entry.text.includes(secondTask))
        .map((entry) => entry.text.slice(0, 400));
    const seenDelegator = await (async () => {
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const texts = await delegatorTexts();
        if ([firstTask, secondTask].every((id) => texts.some((text) => text.includes(id) && text.includes('已被删除')))) {
          return texts;
        }
        await sleep(1000);
      }
      return delegatorTexts();
    })();
    const settled = [rowOf(firstTask), rowOf(secondTask)];
    const runningAfter = platform.db.countRunning(deletedBotId);
    // A restart's reconciliation is the documented repair for stuck rows; it must agree that there is nothing left.
    const reconciled = await platform.reconcileBoardTasks();
    const afterReconcile = [rowOf(firstTask), rowOf(secondTask)];
    // Trash reserves the id: while the deleted bot is still in `trash/`, re-creating the same id is refused.
    const { BotIdInTrashError } = await import('../../src/domain/store/errors.js');
    const recreateWhileTrashed = await Promise.resolve()
      .then(() =>
        platform.store.createBot({
          name: 'B again',
          id: deletedBotId,
          model: { provider: 'scripted', modelId: 'scripted-1' },
        }),
      )
      .then(
        (bot) => ({ ok: true, name: '', message: `created ${bot.id}`, isTrashError: false }),
        (error: unknown) => ({
          ok: false,
          name: error instanceof Error ? error.name : String(error),
          message: error instanceof Error ? error.message : String(error),
          isTrashError: error instanceof BotIdInTrashError,
        }),
      );
    // Expire the trashed copy (the real sweep: purge its DB rows, then delete the directory) — the id is free again.
    const { TRASH_RETENTION_DAYS, expiredTrashEntries, pruneTrash } = await import('../../src/domain/trash.js');
    const retentionNow = Date.now() + (TRASH_RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000;
    const expired = expiredTrashEntries({ dataDir: data, now: () => retentionNow });
    const retention = await platform.applyTrashRetention(expired);
    const blocked = new Set<string>(retention.blocked);
    const pruned = pruneTrash({
      dataDir: data,
      now: () => retentionNow,
      filter: (entry) => !blocked.has(entry.dirname),
    });
    // Quota: re-create the same id and dispatch — no manual cancel in between.
    const recreated = platform.store.createBot({
      name: 'B again',
      id: deletedBotId,
      model: { provider: 'scripted', modelId: 'scripted-1' },
    });
    const redispatch = await platform
      .assignTask({
        fromConversationId: delegatorDm,
        toBotId: deletedBotId,
        title: '删后重建派活',
        spec: 'ASSIGN-SPEC 重建之后还能不能派活',
      })
      .then(
        (result) => ({ ok: result.ok, message: result.message, taskId: result.task?.id ?? null }),
        (error: Error) => ({ ok: false, message: `threw: ${error.message}`, taskId: null }),
      );
    // The rows are terminal now, so a late cancel is refused *because they already ended* — the escape hatch the
    // defect used to need is gone, not merely unused.
    const cancels = [];
    for (const id of [firstTask, secondTask]) {
      cancels.push(await platform.cancelTask({ taskId: id, reason: '收尾清理', fromBotId: bots.delegator.id }));
    }
    const runningAfterCancel = platform.db.countRunning(deletedBotId);
    finish({
      taskIds: [firstTask, secondTask],
      deletedBotId,
      beforeDelete,
      runningBefore,
      deleteStatus: deleted.status,
      deleteBody,
      afterDelete,
      runningRightAfterDelete,
      delegatorAfterDelete: seenDelegator,
      settled,
      runningAfter,
      reconciled,
      afterReconcile,
      recreatedId: recreated.id,
      recreateWhileTrashed,
      expiredTrashDirnames: expired.map((entry) => entry.dirname),
      retention: {
        ok: retention.ok,
        purged: retention.purged,
        blocked: retention.blocked,
        failures: retention.failures,
      },
      trashPruned: pruned.removed,
      redispatch,
      cancels,
      runningAfterCancel,
      workerdone: submissions('%workerdone:%'),
      workerRounds: submissions('%worker:%'),
      counters: [...counters],
    });
  } else if (scenario === 'worker-replacement-rounds') {
    // Round 1 opens a worker; the receipt turn then opens round 2 with `fresh: true` (a second conversation);
    // round 3 reuses that second worker. Three rounds, three receipts, two worker conversations.
    let receipts = 0;
    decide = (key, n) => {
      if (key === 'assign') {
        return n === 1
          ? TWO_CALLS([{ key: 'alpha', spec: 'WORKER-ALPHA 第一轮' }])
          : { kind: 'answer', text: '已转到后台，完成后会回来' };
      }
      if (key === 'alpha') return { kind: 'hang' };
      if (key === 'beta' || key === 'gamma') return { kind: 'hang' };
      if (key === 'receipt') {
        receipts += 1;
        if (receipts === 1) return TWO_CALLS([{ key: 'beta', spec: 'WORKER-BETA 第二轮 fresh', fresh: true }]);
        if (receipts === 2) return TWO_CALLS([{ key: 'gamma', spec: 'WORKER-GAMMA 第三轮 复用同一个 worker' }]);
        return { kind: 'answer', text: '收到回执' };
      }
      return { kind: 'answer', text: 'ok' };
    };
    const taskId = await dispatch('轮次连续', 'ASSIGN-SPEC 这一轮开一个后台 worker');
    await waitFor('round 1 in flight', () => hung.has('alpha'));
    const rowRound1 = rowOf(taskId);
    releaseHeld(['alpha'], () => ({ kind: 'answer', text: 'alpha 第一轮做完' }));
    const gotRound2 = await waitFor('round 2 in flight', () => hung.has('beta'), 60_000);
    const rowRound2 = rowOf(taskId);
    const roundsAfterTwo = submissions('%worker:%');
    let gotRound3 = false;
    let rowRound3 = rowOf(taskId);
    if (gotRound2) {
      releaseHeld(['beta'], () => ({ kind: 'answer', text: 'beta 第二轮做完' }));
      gotRound3 = await waitFor('round 3 in flight', () => hung.has('gamma'), 60_000);
      rowRound3 = rowOf(taskId);
      if (gotRound3) releaseHeld(['gamma'], () => ({ kind: 'answer', text: 'gamma 第三轮做完' }));
      await waitFor('three receipts', () => submissions('%workerdone:%').length >= 3, 60_000);
      await sleep(1500);
    }
    finish({
      taskId,
      gotRound2,
      gotRound3,
      receipts,
      rowRound1,
      rowRound2,
      rowRound3,
      finalRow: rowOf(taskId),
      roundsAfterTwo,
      workerRounds: submissions('%worker:%'),
      workerdone: submissions('%workerdone:%'),
      receiptsText: (await receiptTexts(taskId)).map((text) => text.split('\n').slice(0, 2).join(' | ')),
      counters: [...counters],
    });
  } else if (scenario === 'send-message-while-busy') {
    // The optional item of the batch: `sendBotMessage` has no ConversationBusy fallback (`admitWorkerMessage` does).
    // Is that reachable at all? Hold a real run open in the target's dm and send to it, in both modes.
    decide = (key, n) => {
      if (key === 'other' && n === 1) return { kind: 'hang' };
      return { kind: 'answer', text: '好的' };
    };
    const targetDm = String((await platform.ensureDmThread(bots.executor.id)).id);
    const opened = await platform.sendUserMessage({ botId: bots.executor.id, text: 'BUSY-BASE 先把这一轮跑起来' });
    await waitFor('base run in flight', () => hung.has('other'));
    const { LiveDoc } = await import('@earendil-works/pi-durable');
    const { conversationIdOf } = await import('../../src/domain/conversation-id.js');
    const live = (await platform.harnessInstance.snapshot(LiveDoc, conversationIdOf(targetDm), ctx)) as
      | { run?: { taskId: number } }
      | undefined;
    const inFlight = Boolean(live?.run);
    const steer = await platform
      .sendBotMessage({
        fromBotId: bots.delegator.id,
        toBotId: bots.executor.id,
        text: 'BUSY-STEER 目标忙时的转向消息',
        mode: 'steer',
      })
      .then(
        (result) => result,
        (error: Error) => ({ ok: false, message: `threw ${error.constructor?.name}: ${error.message}` }),
      );
    const followUp = await platform
      .sendBotMessage({
        fromBotId: bots.delegator.id,
        toBotId: bots.executor.id,
        text: 'BUSY-FOLLOWUP 目标忙时的排队消息',
        mode: 'followUp',
      })
      .then(
        (result) => result,
        (error: Error) => ({ ok: false, message: `threw ${error.constructor?.name}: ${error.message}` }),
      );
    const openRuntimeDb = new DatabaseSync(path.join(data, 'runtime.db'));
    const queuedNow = (
      openRuntimeDb
        .prepare('SELECT id, status, record FROM submissions WHERE conversation_id = ? ORDER BY id DESC LIMIT 4')
        .all(conversationIdOf(targetDm)) as { id: number; status: string; record: string }[]
    ).map((row) => ({ id: row.id, status: row.status, type: (JSON.parse(row.record) as { type?: string }).type }));
    openRuntimeDb.close();
    // Let the busy run end: both messages must then be delivered, not dropped.
    releaseHeld(['other'], () => ({ kind: 'answer', text: '第一轮结束' }));
    let steerDelivered = false;
    let followUpDelivered = false;
    for (let i = 0; i < 100; i += 1) {
      const texts = (await platform.transcript(targetDm, 500)).map((entry) => entry.text);
      steerDelivered = texts.some((text) => text.includes('BUSY-STEER'));
      followUpDelivered = texts.some((text) => text.includes('BUSY-FOLLOWUP'));
      if (steerDelivered && followUpDelivered) break;
      await sleep(200);
    }
    finish({
      opened,
      inFlight,
      steer,
      followUp,
      queuedNow,
      steerDelivered,
      followUpDelivered,
      counters: [...counters],
    });
  } else {
    throw new Error(`unknown scenario ${scenario}`);
  }
} catch (error) {
  console.error('CHILD_ERROR', error);
  process.exit(1);
}

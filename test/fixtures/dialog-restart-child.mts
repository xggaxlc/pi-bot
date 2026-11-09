/**
 * A real second/third OS process over **one** data directory.
 *
 * `test/dialog-batch3-cross-process.test.ts` needs things a single process cannot fake:
 *
 *   - `claim`   — many processes hitting `BotDb.claimWorkerRound` at the same time on the same row. The claim is one
 *                 `UPDATE … RETURNING` (src/db.ts), which is only interesting when the callers are separate processes
 *                 with their own SQLite handles.
 *   - `lockhold`/`lockprobe` — the guard that keeps two servers off one `runtime.db` (src/runtime/runtime-lock.ts).
 *   - `crash`   — a live server, a real in-flight assignment, then `SIGKILL` from the parent. No cleanup runs, so the
 *                 next process sees exactly what a killed service leaves behind.
 *   - `recover` — a fresh process on the same data directory: what does startup reconciliation make of the wreckage?
 *
 * Everything is driven by the same scripted SSE provider the batch-2 race fixture uses, because a held response is the
 * only honest way to have a model turn genuinely in flight.
 *
 * stdout carries one machine-readable line per milestone; logs go to stderr.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const role = process.argv[2];
const sharedData = process.env.PI_BOT_CHILD_DATA;
if (!role || !sharedData) {
  console.error('usage: PI_BOT_CHILD_DATA=<dir> dialog-restart-child.mts <claim|lockhold|lockprobe|crash|recover>');
  process.exit(2);
}

const log = (...args: unknown[]) => console.error('[child]', ...args);
const emit = (line: string) => console.log(line);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, ms = 60_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(50);
  }
  return false;
}

// ------------------------------------------------------------------ claim: atomic round numbers across processes
if (role === 'claim') {
  const taskId = process.argv[3]!;
  const cap = Number(process.argv[4] ?? 10);
  const attempts = Number(process.argv[5] ?? 4);
  const retries = Number(process.argv[6] ?? 0);
  // Optional barrier: every child starts claiming at the same wall-clock instant, so the contention is real and not
  // a matter of spawn-order luck.
  const startAtMs = Number(process.argv[7] ?? 0);
  process.env.PI_BOT_DATA = sharedData;
  process.env.PI_BOT_TEST = '1';
  const claimed: number[] = [];
  let refused = 0;
  let busy = 0;
  let db: { claimWorkerRound: (id: string, max: number) => number | undefined; close: () => void } | undefined;
  try {
    const { BotDb } = await import('../../src/db.js');
    db = new BotDb(path.join(sharedData, 'bot.db'));
    if (startAtMs > 0) while (Date.now() < startAtMs) await sleep(5);
    for (let i = 0; i < attempts; i += 1) {
      // `BotDb` opens SQLite without a busy timeout, so a concurrent writer surfaces as `database is locked`. With
      // `retries > 0` the child backs off and retries, which is what a real second writer would have to do.
      for (let attempt = 0; ; attempt += 1) {
        try {
          const round = db.claimWorkerRound(taskId, cap);
          if (round === undefined) refused += 1;
          else claimed.push(round);
          break;
        } catch (error) {
          busy += 1;
          if (attempt >= retries) throw error;
          await sleep(20 + Math.floor(Math.random() * 40));
        }
      }
    }
  } catch (error) {
    // A cross-process claim that fails is a finding, not a silent retry: report it verbatim. Opening the connection
    // itself can fail the same way (`migrate()` writes), so the constructor is inside the `try` too.
    emit(`CLAIM_ERROR ${JSON.stringify(String(error))}`);
    db?.close();
    process.exit(3);
  }
  emit(`CLAIMED ${JSON.stringify({ pid: process.pid, claimed, refused, busy })}`);
  db.close();
  process.exit(0);
}

// ------------------------------------------------------------------ runtime lock
if (role === 'lockhold' || role === 'lockprobe') {
  const { acquireRuntimeLock } = await import('../../src/runtime/runtime-lock.js');
  const file = path.join(sharedData, '.runtime.lock');
  const waited: number[] = [];
  const started = Date.now();
  const lock =
    role === 'lockhold'
      ? await acquireRuntimeLock({ file, waitMs: 5_000, pollMs: 50 })
      : await acquireRuntimeLock({
          file,
          waitMs: 3_000,
          pollMs: 50,
          onWait: (owner, waitedMs) => waited.push(owner),
        });
  const waitedMs = Date.now() - started;
  emit(
    `LOCK ${JSON.stringify({
      role,
      pid: process.pid,
      content: fs.readFileSync(file, 'utf8').trim(),
      waitedFor: waited,
      waitedMs,
    })}`,
  );
  if (role === 'lockhold') await sleep(await Promise.resolve(2_000));
  lock.release();
  process.exit(0);
}

// ------------------------------------------------------------------ crash / recover
const scripted = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', () => {
    let body: unknown = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // answered below
    }
    const messages = (body as { messages?: { role?: string; content?: unknown }[] })?.messages ?? [];
    const first = messages.find((message) => message.role === 'user');
    const text =
      typeof first?.content === 'string'
        ? first.content
        : Array.isArray(first?.content)
          ? first.content.map((p) => (typeof p === 'string' ? p : ((p as { text?: string }).text ?? ''))).join('\n')
          : '';
    log('request', role, text.slice(0, 40).replace(/\n/g, ' '));
    if (role === 'crash') {
      // Never answered: this is the in-flight model call the parent kills the process during.
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const chunk = (delta: unknown, finish: string | null) =>
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-scripted',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'scripted-1',
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`,
      );
    chunk({ role: 'assistant', content: '重启之后这一轮跑完了' }, null);
    chunk({}, 'stop');
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise<void>((resolve) => scripted.listen(0, '127.0.0.1', () => resolve()));
const port = (scripted.address() as import('node:net').AddressInfo).port;

const home = path.join(sharedData, 'home');
fs.mkdirSync(home, { recursive: true });
const modelsPath = path.join(home, 'models.json');
fs.writeFileSync(
  modelsPath,
  JSON.stringify({
    providers: {
      scripted: {
        name: 'Scripted provider',
        api: 'openai-completions',
        apiKey: 'sk-test',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        models: [{ id: 'scripted-1', name: 'Scripted 1', contextWindow: 100000 }],
      },
    },
  }),
  { mode: 0o600 },
);

process.env.HOME = home;
process.env.PI_BOT_DATA = sharedData;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = modelsPath;

const { platform } = await import('../../src/server.js');
const model = { provider: 'scripted', modelId: 'scripted-1' };

/**
 * The bots live in `bots.yaml`, so they survive the crash; a second process must reuse them rather than create two
 * more. `ensureBots` therefore looks them up by name first.
 */
function ensureBots(): { owner: { id: string }; worker: { id: string } } {
  const list = platform.store.listBots();
  const pick = (name: string) =>
    list.find((bot) => bot.name === name) ?? platform.store.createBot({ name, model });
  return { owner: pick('RestartOwner'), worker: pick('RestartWorker') };
}

try {
  const { owner, worker } = ensureBots();
  const ownerDm = String((await platform.ensureDmThread(owner.id)).id);

  if (role === 'crash') {
    const dispatched = await platform.assignTask({
      fromConversationId: ownerDm,
      toBotId: worker.id,
      title: 'RESTART 崩溃前派出的任务',
      spec: 'RESTART-INFLIGHT 这一轮会被 kill 掉',
    });
    if (!dispatched.ok || !dispatched.task) throw new Error(`dispatch failed: ${dispatched.message}`);
    const taskId = dispatched.task.id;
    // The row is `running` once the executor's dm has the hand-off; the provider holds the response, so the round is
    // genuinely in flight when the parent sends SIGKILL.
    const inFlight = await waitFor(() => platform.db.getTask(taskId)?.status === 'running');
    emit(
      `INFLIGHT ${JSON.stringify({
        pid: process.pid,
        taskId,
        inFlight,
        row: platform.db.getTask(taskId),
        running: platform.db.countRunning(worker.id),
      })}`,
    );
    // Keep the event loop busy and never answer the model call: the kill has to find a live process.
    await new Promise(() => {});
  } else if (role === 'recover') {
    const rowsBefore = platform.db.listTasks({ limit: 500 });
    const reconciled = await platform.reconcileBoardTasks();
    const rowsAfterReconcile = platform.db.listTasks({ limit: 500 });
    // Give the harness its chance to resume the interrupted assignment before calling it failed.
    await sleep(6_000);
    const rowsLater = platform.db.listTasks({ limit: 500 });
    const ownerDmTexts = (await platform.transcript(ownerDm, 500)).map((entry) => entry.text);
    emit(
      `RECOVER ${JSON.stringify({
        pid: process.pid,
        reconciled,
        rowsBefore,
        rowsAfterReconcile,
        rowsLater,
        running: platform.db.countRunning(worker.id),
        receipts: ownerDmTexts.filter((text) => text.startsWith('[任务 #')),
      })}`,
    );
    scripted.close();
    process.exit(0);
  } else {
    throw new Error(`unknown role ${role}`);
  }
} catch (error) {
  console.error('CHILD_ERROR', error);
  process.exit(1);
}

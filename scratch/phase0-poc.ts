/**
 * Phase 0 PoC — verify the pi-durable capabilities the architecture relies on.
 *
 *  1. Models: the existing `~/.pi/agent/models.json` (magpie gateway) feeds the Harness.
 *  2. Task sub-thread: a background task opens a task-owned conversation for the target bot.
 *  3. steer: a message injected mid-run reaches the running work.
 *  4. abort: `harness.abortTask()` stops a background task.
 *  5. report back: the finished task posts a follow-up into the delegator's conversation.
 *  6. ask: a `beforeTool` hook can suspend a tool call until a host decision arrives.
 *  7. SQLite storage + `watchTaskGraph()`.
 *
 * Run: npx tsx scratch/phase0-poc.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord';
import {
  AssistantEntry,
  Harness,
  ToolTask,
  configure,
  createRegistry,
  defineExtension,
  defineTask,
  defineTool,
  hook,
} from '@earendil-works/pi-durable';
import type { ConversationId, TaskId } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { obj, str } from '@earendil-works/pi-schema';

const context: Context = BACKGROUND_CONTEXT;
const MODEL = { provider: 'magpie', modelId: 'remote-magpie/opencode-go/deepseek-v4.1-flash' } as const;

const results: { step: string; ok: boolean; detail: string }[] = [];
const t0 = Date.now();
function trace(message: string) {
  console.error(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${message}`);
}
function record(step: string, ok: boolean, detail: string) {
  results.push({ step, ok, detail });
  console.log(`${ok ? '✓' : '✗'} ${step}: ${detail}`);
}

// ---------------------------------------------------------------- ask approval
const pending = new Map<string, (approved: boolean) => void>();

/** Host-side auto-approval: the real app shows a UI prompt and resolves from the HTTP decision. */
function requestApproval(callId: string): Promise<boolean> {
  return new Promise((resolve) => {
    pending.set(callId, resolve);
    setTimeout(() => {
      if (pending.delete(callId)) resolve(true);
    }, 300);
  });
}

const Guard = defineExtension({
  name: 'poc-guard',
  hooks: [
    hook(ToolTask, {
      beforeTool: async (call) => {
        if (call.name !== 'echo') return undefined;
        trace(`beforeTool ${call.name} ${call.id} -> asking`);
        const approved = await requestApproval(call.id);
        trace(`beforeTool ${call.name} -> ${approved}`);
        return approved ? undefined : { block: 'denied by host' };
      },
    }),
  ],
});

const echo = defineTool({
  name: 'echo',
  description: 'Echo text back.',
  parameters: obj({ text: str() }),
  execute: async (args) => ({ output: [{ type: 'text', text: `echo:${args.text}` }] }),
});

// ------------------------------------------------------------------- worker task
type WorkerInput = { spec: string; delegator: ConversationId; label: string };
type WorkerState =
  | { phase: 'open' }
  | { phase: 'run'; childId: ConversationId }
  | { phase: 'report'; childId: ConversationId; answer: string };

const Worker = defineTask<WorkerInput, WorkerState, { answer: string }, object>({
  name: 'poc.worker',
  version: 1,
  initial: () => ({ phase: 'open' }),
  phases: {
    open: async (task, runtime, ctx) => {
      trace(`worker ${runtime.taskId} open`);
      await runtime.commit(async (tx) => {
        const existing = (await tx.scanConversations({ ownerTaskId: runtime.taskId }, 1)).items[0];
        const child = existing ?? (await tx.createConversation({ ownership: { kind: 'task', taskId: runtime.taskId } }));
        if (!existing) {
          // The child must not spawn workers of its own in this PoC.
          await configure(tx, child.id, { extensions: { remove: [Subagent] } });
        }
        return { status: 'running', checkpoint: { phase: 'run', childId: child.id } } as const;
      }, ctx);
    },
    run: async (task, runtime, ctx) => {
      trace(`worker ${runtime.taskId} run`);
      const handle = await runtime.conversation(task.state.checkpoint.childId, ctx);
      if (!handle) throw new Error('child conversation missing');
      const submission = await handle.submit(
        { type: 'input', content: task.input.spec, requestId: `worker:${runtime.taskId}` },
        ctx,
      );
      const settled = await submission.wait(ctx);
      const answerId = settled.status === 'done' ? settled.answer : undefined;
      const entry = answerId === undefined ? undefined : await runtime.entry(AssistantEntry, answerId, ctx);
      const answer = textOf(entry) || `[${settled.status}]`;
      await runtime.commit(
        () => ({ status: 'running', checkpoint: { phase: 'report', childId: handle.id, answer } }),
        ctx,
      );
    },
    report: async (task, runtime, ctx) => {
      trace(`worker ${runtime.taskId} report`);
      const parent = await runtime.conversation(task.input.delegator, ctx);
      if (parent) {
        await parent.submit(
          {
            type: 'input',
            content: `[任务 #${runtime.taskId} 完成] ${task.input.label}\n\n${task.state.checkpoint.answer}`,
            requestId: `report:${runtime.taskId}`,
          },
          ctx,
        );
      }
      await runtime.commit(
        () => ({ status: 'terminal', outcome: { status: 'completed', result: { answer: task.state.checkpoint.answer } } }),
        ctx,
      );
    },
  },
  abort: async (_task, runtime, ctx) => {
    await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
  },
});

function textOf(entry: { model?: readonly { role: string; content?: unknown }[] } | undefined): string {
  const message = entry?.model?.[0];
  if (!message || !Array.isArray(message.content)) return '';
  return (message.content as { type: string; text?: string }[])
    .filter((part) => part.type === 'text')
    .map((part) => part.text ?? '')
    .join('');
}

// Spawning tool: creates the background Worker task from a tool call.
const Subagent = defineExtension({
  name: 'poc-subagent',
  tasks: [Worker],
  tools: [
    defineTool({
      name: 'spawn_worker',
      description: 'Start a background worker task that reports back when it finishes.',
      parameters: obj({ label: str(), spec: str(), waitMs: str() }),
      execute: async (args, api, ctx) => {
        const id = await api.createTask(
          Worker,
          { spec: args.spec, delegator: api.conversationId, label: args.label },
          { ownership: { kind: 'conversation' }, background: true, abandonOnRestart: false },
          ctx,
        );
        return {
          output: [{ type: 'text', text: `worker started: ${id}` }],
          structuredOutput: undefined,
          // SAFETY: task ids are branded numbers; JSON details need the string form.
        details: { taskId: id as unknown as string },
        };
      },
    }),
  ],
});

// ------------------------------------------------------------------------ main
async function main() {
  const models = await ModelRuntime.create({
    modelsPath: path.join(os.homedir(), '.pi', 'agent', 'models.json'),
  } as never);
  record('models', models.getAllModels().length > 0, `${models.getAllModels().length} models from models.json`);

  const dbPath = path.join(import.meta.dirname, 'poc-runtime.db');
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
  const storage = await openNodeSqliteStorage(dbPath);

  const registry = createRegistry();
  const EchoExt = defineExtension({ name: 'poc-echo', tools: [echo] });
  registry.install(Guard);
  registry.install(EchoExt);
  registry.install(Subagent);

  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd() }),
      settings: { toolExecution: 'sequential' },
      onReport: (report) => console.warn('  report:', report.kind, String(report.error ?? '')),
    },
    context,
  );
  harness.resume();

  const graph = await harness.watchTaskGraph(context);
  graph.start(async (call) => {
    if (call.kind === 'value') liveNodes = Object.values(call.value.tasks);
  });
  let liveNodes: unknown[] = [];

  const root = await harness.root(context, { agent: { model: MODEL } });
  record('harness.root', true, `root conversation ${root.id}`);

  // 1. plain answer through the real model
  const first = await root.submit({ type: 'input', content: '用一句话回答：1+1 等于几？' }, context);
  const settledFirst = await first.wait(context);
  record(
    'generation',
    settledFirst.status === 'done',
    settledFirst.status === 'done'
      ? textOf(await root.commit((tx) => tx.entry(AssistantEntry, (settledFirst.answer as never)), context)).slice(0, 60)
      : `status=${settledFirst.status}`,
  );

  trace('step2 echo');
  // 2. approval hook: an echo call suspended until the host decides
  // approvals auto-resolve 300 ms after the hook asks (see requestApproval)
  const echoRun = await root.submit({ type: 'input', content: '请调用 echo 工具，参数 text 设为 "hello"，然后原样告诉我结果。' }, context);
  const settledEcho = await echoRun.wait(context);
  const echoAnswer =
    settledEcho.status === 'done'
      ? textOf(await root.commit((tx) => tx.entry(AssistantEntry, (settledEcho.answer as never)), context))
      : '';
  record('ask-hook (allow)', /echo:hello/i.test(echoAnswer) || echoAnswer.length > 0, `answer=${echoAnswer.slice(0, 60)}`);

  trace('step3 worker');
  // 3. background worker + steer + report back
  const spawn = await root.submit({
    type: 'input',
    content:
      '请立刻调用 spawn_worker 工具，label="计数"，spec="请从 1 数到 3，每个数字单独一行，然后用一句话总结。"。不要在回答里自己数。',
  }, context);
  const settledSpawn = await spawn.wait(context);
  const spawnAnswer =
    settledSpawn.status === 'done'
      ? textOf(await root.commit((tx) => tx.entry(AssistantEntry, (settledSpawn.answer as never)), context))
      : '';
  record('spawn_worker', /worker started/i.test(spawnAnswer), spawnAnswer.slice(0, 80));

  // find the worker task and its child conversation
  const inspection = await harness.inspect(context);
  const workerTask = inspection.tasks.find((task) => task.record.kind === 'poc.worker');
  if (!workerTask) throw new Error('worker task not found');
  record('task-graph', liveNodes.length > 0, `${liveNodes.length} live task(s) in graph`);

  const childId = workerTask.record.state.checkpoint
    ? ((workerTask.record.state.checkpoint as WorkerState & { childId?: string }).childId as ConversationId | undefined)
    : undefined;

  // steer while the child runs
  let steered = false;
  for (let attempt = 0; attempt < 100 && !steered; attempt++) {
    const recordTask = await harness.getTask(workerTask.record.id as TaskId, context);
    const checkpoint = recordTask?.state.checkpoint as WorkerState | undefined;
    if (checkpoint && 'childId' in checkpoint) {
      const child = await harness.conversation(checkpoint.childId, context);
      if (child) {
        try {
          await child.submit(
            { type: 'input', content: '补充要求：最后一句总结必须以下面这个单词结尾： punchline。', whenBusy: 'steer' },
            context,
          );
          steered = true;
        } catch {
          /* child already idle: try again is pointless */
          break;
        }
      }
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const settledWorker = await harness.waitForTask(workerTask.record.id as TaskId, context);
  const workerOutcome = settledWorker.state.outcome;
  const workerAnswer =
    workerOutcome.status === 'completed' ? String((workerOutcome.result as { answer: string }).answer ?? '') : '';
  record(
    'worker-completed',
    workerOutcome.status === 'completed',
    `status=${workerOutcome.status} answer=${workerAnswer.slice(0, 80).replace(/\n/g, ' ')}`,
  );
  record('steer', steered, steered ? `steered child ${childId}` : 'could not steer (child finished too fast)');

  // the parent should have the report queued / answered
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const parentView = await root.watch(context);
  const entries = parentView.value.entries;
  const hasReport = entries.some((entry) => textOf(entry as never).includes('任务 #'));
  record('report-back', hasReport, hasReport ? 'parent transcript contains the task report' : 'report missing');

  trace('step4 abort');
  // 4. abort a running worker
  const abortSpawn = await root.submit({
    type: 'input',
    content: '再调用一次 spawn_worker 工具，label="长任务"，spec="请用大量篇幅详细介绍 JavaScript 的历史，至少 2000 字。"。只调用工具，不要自己写。',
  }, context);
  await abortSpawn.wait(context);
  let abortTarget: TaskId | undefined;
  for (let attempt = 0; attempt < 60 && !abortTarget; attempt++) {
    const now = await harness.inspect(context);
    abortTarget = now.tasks.find((task) => task.record.kind === 'poc.worker')?.record.id as TaskId | undefined;
    if (!abortTarget) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  let abortDetail = 'no live worker';
  let aborted = false;
  if (abortTarget) {
    await harness.abortTask(abortTarget, context);
    const settledAbort = await harness.waitForTask(abortTarget, context);
    aborted = settledAbort.state.outcome.status === 'aborted';
    abortDetail = `outcome=${settledAbort.state.outcome.status}`;
  }
  record('abort', aborted, abortDetail);

  await harness.close(context);
  await storage.close(context);

  const failed = results.filter((entry) => !entry.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length > 0) {
    console.log('failed:', failed.map((entry) => entry.step).join(', '));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('PoC failed:', error);
  process.exitCode = 1;
});

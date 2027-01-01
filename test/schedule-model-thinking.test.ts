import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { AgentDoc } from '@earendil-works/pi-durable';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sched-model-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sched-model-data-'));
const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sched-model-ws-'));
const modelsDir = path.join(home, '.pi', 'agent');
const modelsFile = path.join(modelsDir, 'models.json');
fs.mkdirSync(modelsDir, { recursive: true });

process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_MODELS_PATH = modelsFile;
process.env.PI_BOT_NO_SERVE = '1';

const recordedRequests: Array<{ model?: string; path: string }> = [];
let providerReply = '本轮跑完了。';

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let model: string | undefined;
    try {
      const parsed = JSON.parse(raw) as { model?: string };
      model = parsed.model;
    } catch {
      model = undefined;
    }
    recordedRequests.push({ model, path: req.url ?? '' });
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = {
      id: `chunk-${Date.now()}`,
      object: 'chat.completion.chunk',
      created: 0,
      model: model ?? 'model-a',
      choices: [{ index: 0, delta: { role: 'assistant', content: providerReply }, finish_reason: null }],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const port = (provider.address() as { port: number }).port;

function writeModelsJson(includeModelB: boolean): void {
  const models: Array<Record<string, unknown>> = [
    {
      id: 'model-a',
      name: 'Model A',
      reasoning: true,
      contextWindow: 100000,
      maxTokens: 1024,
    },
    ...(includeModelB
      ? [
          {
            id: 'model-b',
            name: 'Model B',
            reasoning: true,
            contextWindow: 100000,
            maxTokens: 1024,
          },
        ]
      : []),
    {
      id: 'model-plain',
      name: 'Plain Model',
      reasoning: false,
      contextWindow: 100000,
      maxTokens: 1024,
    },
  ];
  fs.writeFileSync(
    modelsFile,
    JSON.stringify({
      providers: {
        fake: {
          name: 'Fake',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: 'openai-completions',
          apiKey: 'test-key',
          models,
        },
      },
    }),
  );
}

writeModelsJson(true);

const { DatabaseSync } = await import('node:sqlite');
const { app, platform } = await import('../src/server.js');
const { BotDb } = await import('../src/db.js');
const { BOT_DB_SCHEMA_VERSION, migrateBotDb } = await import('../src/db/schema.js');
const { workRuntimeMetaOf } = await import('../src/db/work-items-read.js');
const { AppThread } = await import('../src/domain/docs.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { setRoutineAwaitSliceMsForTest } = await import('../src/runtime/work-task.js');
const {
  resolveRoutineExecutionModel,
  resolveRoutineScheduleOverrides,
} = await import('../src/runtime/routines/model.js');
const { RoutineTaskDefinition } = await import('../src/runtime/routines/task.js');
const { hasExplicitAcpThreadModel, resolveTurnAcpModelAndThinking } = await import('../src/runtime/acp/direct-chat/shared.js');
const {
  applySessionModelOverride,
  assertStrictRequestedModel,
} = await import('../src/runtime/acp/manager/model-selection.js');
const { createSchedulePlugin } = await import('../src/plugins/schedule.js');
const {
  runRoutineCreateTool,
  runRoutineListTool,
  runRoutineUpdateTool,
} = await import('../src/runtime/acp-platform-bridge/tool-dispatch/routines.js');
const {
  AcpClientError,
  closeAllAcpClients,
  globalAcpManager,
  probeAcpAgent,
} = await import('../src/runtime/acp-manager.js');
const { pumpRoutines } = await import('./helpers/routine.js');

const fakeAcpFixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

setRoutineAwaitSliceMsForTest(100);
await platform.ready;

const ctx = BACKGROUND_CONTEXT;
const MODEL_A = { provider: 'fake', modelId: 'model-a' };
const MODEL_B = { provider: 'fake', modelId: 'model-b' };
const MODEL_PLAIN = { provider: 'fake', modelId: 'model-plain' };

after(async () => {
  await closeAllAcpClients();
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

async function apiJson(
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const res = await app.request(urlPath, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, data: parsed };
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  label: string,
  timeoutMs = 20_000,
): Promise<Exclude<T, false | null | undefined>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val as Exclude<T, false | null | undefined>;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function newNativeBot(name: string, model = MODEL_A, thinkingLevel: 'low' | 'medium' | 'high' = 'medium') {
  const bot = platform.store.createBot({ name, model, thinkingLevel });
  const dm = await platform.ensureDmThread(bot.id);
  return { botId: bot.id, dmCid: String(dm.id) };
}

/**
 * 跑一轮并收集期间打到 provider 的请求。计划须用 `deliver: 'card'`：默认的 `if_needed` 会叫醒主对话，
 * 主对话按 Bot 自己的模型回应，这条请求落在窗口内就会被误当成定时任务的请求。
 */
async function runManualAndWait(scheduleId: string) {
  const before = platform.db.listScheduledTaskRuns({ scheduleId }).length;
  const reqStart = recordedRequests.length;
  const launched = await platform.scheduler.triggerNow(scheduleId);
  assert.equal(launched.ok, true, launched.ok === false ? launched.message : '');
  await waitFor(
    () => platform.db.getScheduledTask(scheduleId)?.runningRunId === null,
    `schedule ${scheduleId} run settled`,
  );
  const runs = await waitFor(() => {
    const list = platform.db.listScheduledTaskRuns({ scheduleId });
    return list.length > before ? list : false;
  }, `schedule ${scheduleId} run row written`);
  return {
    run: runs[0]!,
    requests: recordedRequests.slice(reqStart),
  };
}

async function dmEntriesOf(dmCid: string): Promise<any[]> {
  const res = await apiJson('GET', `/api/threads/${encodeURIComponent(dmCid)}`);
  assert.equal(res.status, 200);
  return Array.isArray(res.data?.entries) ? res.data.entries : [];
}

function clearInFlightSlots(): void {
  for (const row of platform.db.listScheduledTasks()) {
    if (row.runningRunId !== null || (row.checkRunId ?? null) !== null) {
      platform.db.upsertScheduledTask({ ...row, runningRunId: null, checkRunId: null });
    }
  }
}

test('1. 默认省略 model/thinkingLevel 时跟随 Bot 当前模型且无 undefined 键', async () => {
  const { botId } = await newNativeBot('FollowBot', MODEL_A, 'medium');
  const created = await apiJson('POST', '/api/schedules', {
    botId,
    title: '跟随默认',
    prompt: '汇报状态',
    kind: 'every',
    every: '10m',
    enabled: false,
    deliver: 'card',
    timezone: 'UTC',
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const scheduleId = created.data.id as string;

  const stored = platform.db.getScheduledTask(scheduleId)!;
  assert.equal('model' in stored, false, '未覆盖时不 emit undefined 的 model 键');
  assert.equal('modelName' in stored, false, '未覆盖时不 emit undefined 的 modelName 键');
  assert.equal('thinkingLevel' in stored, false, '未覆盖时不 emit undefined 的 thinkingLevel 键');

  const r1 = await runManualAndWait(scheduleId);
  assert.equal(r1.run.status, 'completed');
  assert.equal(r1.requests.at(-1)?.model, 'model-a');
  assert.deepEqual(r1.run.model, MODEL_A);
  assert.equal(r1.run.thinkingLevel, 'medium');

  // 修改 Bot 默认模型与思考等级后，下一轮自动跟随新值
  platform.store.saveBot({ ...platform.store.requireBot(botId), model: MODEL_B, thinkingLevel: 'high' });
  const r2 = await runManualAndWait(scheduleId);
  assert.equal(r2.run.status, 'completed');
  assert.equal(r2.requests.at(-1)?.model, 'model-b');
  assert.deepEqual(r2.run.model, MODEL_B);
  assert.equal(r2.run.thinkingLevel, 'high');
});

test('2. 原生覆盖模型与思考等级、DM 隔离、仅覆盖思考等级与无推理模型钳制', async () => {
  const { botId, dmCid } = await newNativeBot('OverrideBot', MODEL_A, 'high');

  const created = await apiJson('POST', '/api/schedules', {
    botId,
    title: '指定模型',
    prompt: '执行复核',
    kind: 'every',
    every: '10m',
    enabled: false,
    deliver: 'card',
    timezone: 'UTC',
    model: MODEL_B,
    thinkingLevel: 'low',
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const scheduleId = created.data.id as string;

  const listed = await apiJson('GET', `/api/schedules?botId=${encodeURIComponent(botId)}`);
  assert.equal(listed.status, 200);
  const found = (listed.data as any[]).find((s) => s.id === scheduleId);
  assert.deepEqual(found.model, MODEL_B);
  assert.equal(found.thinkingLevel, 'low');

  const { run, requests } = await runManualAndWait(scheduleId);
  assert.equal(run.status, 'completed');
  assert.equal(requests.at(-1)?.model, 'model-b', '实际发给 provider 的请求模型必须为覆盖模型');
  const workerCid = conversationIdOf(run.workerConversationId!);
  const workerThread = await platform.harnessInstance.snapshot(AppThread, workerCid, ctx);
  const workerAgent = await platform.harnessInstance.snapshot(AgentDoc, workerCid, ctx);
  assert.deepEqual(workerThread?.model, MODEL_B);
  assert.equal(workerThread?.thinkingLevel, 'low');
  assert.deepEqual(workerAgent?.model, MODEL_B);
  assert.equal(workerAgent?.thinkingLevel, 'low');

  // DM 模型保持原样（model-a / high）
  const dmAgent = await platform.harnessInstance.snapshot(AgentDoc, conversationIdOf(dmCid), ctx);
  assert.deepEqual(dmAgent?.model, MODEL_A);
  assert.equal(dmAgent?.thinkingLevel, 'high');

  const runsRes = await apiJson('GET', `/api/schedules/${encodeURIComponent(scheduleId)}/runs`);
  assert.equal(runsRes.status, 200);
  assert.deepEqual(runsRes.data[0].model, MODEL_B);
  assert.equal(runsRes.data[0].thinkingLevel, 'low');

  // 仅覆盖思考等级：模型继续跟随 Bot（model-a），思考等级为 low
  const thinkOnly = await apiJson('POST', '/api/schedules', {
    botId,
    title: '仅改思考',
    prompt: '简短巡检',
    kind: 'every',
    every: '10m',
    enabled: false,
    deliver: 'card',
    timezone: 'UTC',
    thinkingLevel: 'low',
  });
  assert.equal(thinkOnly.status, 200, JSON.stringify(thinkOnly.data));
  const thinkRes = await runManualAndWait(thinkOnly.data.id as string);
  assert.equal(thinkRes.requests.at(-1)?.model, 'model-a');
  assert.deepEqual(thinkRes.run.model, MODEL_A);
  assert.equal(thinkRes.run.thinkingLevel, 'low');

  // 无推理模型（model-plain）：显式传 high 应被钳制成 off
  const clamped = await apiJson('POST', '/api/schedules', {
    botId,
    title: '钳制测试',
    prompt: '普通总结',
    kind: 'every',
    every: '10m',
    enabled: false,
    deliver: 'card',
    timezone: 'UTC',
    model: MODEL_PLAIN,
    thinkingLevel: 'high',
  });
  assert.equal(clamped.status, 200, JSON.stringify(clamped.data));
  assert.equal(clamped.data.thinkingLevel, 'off');
  const clampedRes = await runManualAndWait(clamped.data.id as string);
  assert.equal(clampedRes.requests.at(-1)?.model, 'model-plain');
  assert.equal(clampedRes.run.thinkingLevel, 'off');
});

test('3. context=continue 复用同一会话：切换模型/思考档与恢复跟随 Bot 默认', async () => {
  const { botId } = await newNativeBot('ContinueBot', MODEL_A, 'medium');
  const created = await apiJson('POST', '/api/schedules', {
    botId,
    title: '连续会话换模',
    prompt: '继续跟踪',
    kind: 'every',
    every: '10m',
    enabled: false,
    deliver: 'card',
    timezone: 'UTC',
    context: 'continue',
    model: MODEL_B,
    thinkingLevel: 'low',
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const scheduleId = created.data.id as string;

  // 第 1 轮：model-b / low
  const r1 = await runManualAndWait(scheduleId);
  const convId = r1.run.workerConversationId!;
  const cid = conversationIdOf(convId);
  assert.equal(r1.requests.at(-1)?.model, 'model-b');
  assert.equal((await platform.harnessInstance.snapshot(AgentDoc, cid, ctx))?.thinkingLevel, 'low');

  // 切换到 model-a / high
  const patchSwitch = await apiJson('PATCH', `/api/schedules/${encodeURIComponent(scheduleId)}`, {
    model: MODEL_A,
    thinkingLevel: 'high',
  });
  assert.equal(patchSwitch.status, 200, JSON.stringify(patchSwitch.data));

  const r2 = await runManualAndWait(scheduleId);
  assert.equal(r2.run.workerConversationId, convId, '应复用同一会话');
  assert.equal(r2.requests.at(-1)?.model, 'model-a');
  const doc2 = await platform.harnessInstance.snapshot(AppThread, cid, ctx);
  const agent2 = await platform.harnessInstance.snapshot(AgentDoc, cid, ctx);
  assert.deepEqual(doc2?.model, MODEL_A);
  assert.equal(doc2?.thinkingLevel, 'high');
  assert.deepEqual(agent2?.model, MODEL_A);
  assert.equal(agent2?.thinkingLevel, 'high');

  // 清空覆盖（恢复跟随 Bot 当前默认：先改 Bot 为 model-b / low）
  platform.store.saveBot({ ...platform.store.requireBot(botId), model: MODEL_B, thinkingLevel: 'low' });
  const patchClear = await apiJson('PATCH', `/api/schedules/${encodeURIComponent(scheduleId)}`, {
    model: null,
    thinkingLevel: null,
  });
  assert.equal(patchClear.status, 200, JSON.stringify(patchClear.data));
  assert.equal(patchClear.data.model, undefined);
  assert.equal(patchClear.data.thinkingLevel, undefined);

  const r3 = await runManualAndWait(scheduleId);
  assert.equal(r3.run.workerConversationId, convId, '清空后仍复用同一会话');
  assert.equal(r3.requests.at(-1)?.model, 'model-b');
  const doc3 = await platform.harnessInstance.snapshot(AppThread, cid, ctx);
  const agent3 = await platform.harnessInstance.snapshot(AgentDoc, cid, ctx);
  assert.equal(doc3?.model, undefined, '清空后应删除 AppThread.model');
  assert.equal(doc3?.thinkingLevel, undefined, '清空后应删除 AppThread.thinkingLevel');
  assert.deepEqual(agent3?.model, MODEL_B, '清空后 AgentDoc 应恢复为 Bot 当前默认模型');
  assert.equal(agent3?.thinkingLevel, 'low', '清空后 AgentDoc 应恢复为 Bot 当前默认思考档');
});

test('4. 指定模型下线后：仍可编辑/暂停；手动触发、到点触发与 watch 检查均报错提醒且不打 provider', async () => {
  clearInFlightSlots();
  const { botId, dmCid } = await newNativeBot('AlertBot', MODEL_A, 'medium');

  const everyRes = await apiJson('POST', '/api/schedules', {
    botId,
    title: '下线告警Every',
    prompt: '不要回退',
    kind: 'every',
    every: '10m',
    enabled: false,
    deliver: 'card',
    timezone: 'UTC',
    model: MODEL_B,
  });
  assert.equal(everyRes.status, 200, JSON.stringify(everyRes.data));
  const everyId = everyRes.data.id as string;

  const watchRes = await apiJson('POST', '/api/schedules', {
    botId,
    title: '下线告警Watch',
    prompt: '监控变动',
    kind: 'watch',
    every: '10m',
    enabled: false,
    deliver: 'card',
    timezone: 'UTC',
    model: MODEL_B,
  });
  assert.equal(watchRes.status, 200, JSON.stringify(watchRes.data));
  const watchId = watchRes.data.id as string;

  // 从模型目录移除 model-b 并热重载
  writeModelsJson(false);
  await platform.models.reload();
  assert.equal(
    platform.models.list().some((m) => m.provider === 'fake' && m.id === 'model-b'),
    false,
  );

  try {
    // 非模型字段编辑 / 启停仍必须成功
    const renamed = await apiJson('PATCH', `/api/schedules/${encodeURIComponent(everyId)}`, {
      title: '下线告警Every-已改名',
    });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
    assert.deepEqual(renamed.data.model, MODEL_B, '未改 model 时原样保留');

    const paused = await apiJson('PATCH', `/api/schedules/${encodeURIComponent(everyId)}`, { enabled: false });
    assert.equal(paused.status, 200);
    const resumed = await apiJson('PATCH', `/api/schedules/${encodeURIComponent(everyId)}`, { enabled: true });
    assert.equal(resumed.status, 200);

    // 4a) 手动触发：失败、零请求、写 failed 运行行、更新 lastStatus/lastError/runCount、DM 发失败卡片
    const reqBeforeManual = recordedRequests.length;
    const manual = await platform.scheduler.triggerNow(everyId);
    assert.equal(manual.ok, false);
    assert.match(manual.message, /fake\/model-b/);
    assert.match(manual.message, /不可用/);
    assert.equal(recordedRequests.length, reqBeforeManual, '严禁静默回退打到 provider');

    const everyAfterManual = platform.db.getScheduledTask(everyId)!;
    assert.equal(everyAfterManual.lastStatus, 'failed');
    assert.match(everyAfterManual.lastError, /fake\/model-b/);
    assert.equal(everyAfterManual.runCount, 1);
    assert.equal(everyAfterManual.runningRunId, null);

    const manualRuns = platform.db.listScheduledTaskRuns({ scheduleId: everyId });
    assert.equal(manualRuns.length, 1);
    assert.equal(manualRuns[0]!.status, 'failed');
    assert.match(manualRuns[0]!.error, /fake\/model-b/);

    await waitFor(async () => {
      const entries = await dmEntriesOf(dmCid);
      return entries.some(
        (e) =>
          e.kind === 'app.scheduled-report' &&
          e.title === '下线告警Every-已改名' &&
          String(e.text ?? '').includes('fake/model-b'),
      );
    }, 'DM failure card for manual unavailable model');

    // 4b) 到点触发（scheduled）：同样失败并推进 nextRunAt
    const pastSlot = Date.now() - 1000;
    platform.db.upsertScheduledTask({
      ...platform.db.getScheduledTask(everyId)!,
      enabled: true,
      nextRunAt: pastSlot,
    });
    const reqBeforeSched = recordedRequests.length;
    const schedTickNow = Date.now();
    await pumpRoutines(platform, { now: () => schedTickNow });
    await waitFor(
      () => platform.db.listScheduledTaskRuns({ scheduleId: everyId }).length >= 2,
      'scheduled unavailable-model failed run',
    );
    assert.equal(recordedRequests.length, reqBeforeSched, '到点触发严禁打到 provider');
    const everyAfterSched = platform.db.getScheduledTask(everyId)!;
    assert.ok(everyAfterSched.nextRunAt !== null && everyAfterSched.nextRunAt > pastSlot, 'nextRunAt 必须推进');
    assert.equal(everyAfterSched.runCount, 2);

    // 4c) watch 检查相位：同样失败发 DM 卡片且不打 provider
    platform.db.upsertScheduledTask({
      ...platform.db.getScheduledTask(watchId)!,
      enabled: true,
      nextRunAt: Date.now() - 1000,
    });
    const reqBeforeWatch = recordedRequests.length;
    await pumpRoutines(platform);
    const watchFailRun = await waitFor(() => {
      const runs = platform.db.listScheduledTaskRuns({ scheduleId: watchId });
      return runs.find((r) => r.status === 'failed');
    }, 'watch check failed run for unavailable model');
    assert.match(watchFailRun.error, /fake\/model-b/);
    assert.equal(recordedRequests.length, reqBeforeWatch, 'watch 检查严禁打到 provider');
    await waitFor(async () => {
      const entries = await dmEntriesOf(dmCid);
      return entries.some(
        (e) =>
          e.kind === 'app.scheduled-report' &&
          e.title === '下线告警Watch' &&
          String(e.text ?? '').includes('fake/model-b'),
      );
    }, 'DM failure card for watch unavailable model');
  } finally {
    writeModelsJson(true);
    await platform.models.reload();
  }
});

test('5. AI 工具（原生 schedule 插件 + ACP 桥接）：创建/更新/清空/跨引擎与非法参数校验', async () => {
  const { botId: nativeBotId, dmCid: nativeDmCid } = await newNativeBot('ToolNativeBot', MODEL_A, 'medium');
  const services = (platform as any).services;
  const plugin = createSchedulePlugin(services);
  const toolByName = new Map(plugin.tools!.map((t) => [t.name, t]));
  const fakeApi = {
    conversationId: conversationIdOf(nativeDmCid),
    snapshot: (doc: any, cid: any, c: any) => platform.harnessInstance.snapshot(doc, cid, c),
  } as any;

  // 原生 routine_create 指定模型与思考等级
  const createOut = await toolByName.get('routine_create')!.execute!(
    {
      title: '原生工具任务',
      prompt: '检查日志',
      every: '10m',
      enabled: false,
      model: 'fake/model-b',
      thinkingLevel: 'low',
    },
    fakeApi,
    ctx,
  );
  assert.equal(Boolean(createOut.isError), false, createOut.output[0]?.text);
  const schedId = String(createOut.details?.scheduleId);
  assert.match(createOut.output[0]!.text, /fake\/model-b（思考：low）/);

  // 原生 routine_list 展示覆盖信息
  const listOut = await toolByName.get('routine_list')!.execute!({}, fakeApi, ctx);
  assert.match(listOut.output[0]!.text, /模型：fake\/model-b（思考：low）/);

  // 原生 routine_update 拒绝无效模型、非法思考档、跨引擎 ACP 模型
  const badModel = await toolByName.get('routine_update')!.execute!(
    { id: schedId, model: 'fake/nope' },
    fakeApi,
    ctx,
  );
  assert.equal(badModel.isError, true);

  const badThinking = await toolByName.get('routine_update')!.execute!(
    { id: schedId, thinkingLevel: 'ultra' },
    fakeApi,
    ctx,
  );
  assert.equal(badThinking.isError, true);

  const crossEngineNative = await toolByName.get('routine_update')!.execute!(
    { id: schedId, model: 'acp:some-agent/gemini-4-neon' },
    fakeApi,
    ctx,
  );
  assert.equal(crossEngineNative.isError, true);
  assert.match(crossEngineNative.output[0]!.text, /不能指定外部 ACP 模型/);

  // 原生 routine_update 传空串清空并恢复跟随 Bot 默认
  const clearedOut = await toolByName.get('routine_update')!.execute!(
    { id: schedId, model: '', thinkingLevel: '' },
    fakeApi,
    ctx,
  );
  assert.equal(Boolean(clearedOut.isError), false, clearedOut.output[0]?.text);
  assert.match(clearedOut.output[0]!.text, /跟随 Bot 默认/);
  assert.equal(platform.db.getScheduledTask(schedId)?.model, undefined);
  assert.equal(platform.db.getScheduledTask(schedId)?.thinkingLevel, undefined);

  // ACP 桥接工具：同样支持创建、列表、拒绝跨引擎原生模型、空串清空
  const putAcp = await apiJson('PUT', '/api/acp/fake-tool-acp', {
    name: 'Tool ACP',
    description: 'Fake ACP for tool tests',
    command: process.execPath,
    args: [fakeAcpFixturePath],
    cwd: workspaceDir,
  });
  assert.equal(putAcp.status, 200);
  await probeAcpAgent('fake-tool-acp');

  const acpBotRes = await apiJson('POST', '/api/bots', { name: 'ToolAcpBot', acpAgentId: 'fake-tool-acp' });
  assert.equal(acpBotRes.status, 200);
  const acpBot = platform.store.requireBot(acpBotRes.data.id as string);

  const acpCreate = await runRoutineCreateTool(services, acpBot, {
    title: 'ACP工具任务',
    prompt: '执行检查',
    every: '10m',
    enabled: false,
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'high',
  });
  assert.equal(Boolean(acpCreate.isError), false, acpCreate.text);
  assert.match(acpCreate.text, /Gemini 4 Hydrogen（思考：high）/);

  const acpList = runRoutineListTool(services, acpBot);
  assert.match(acpList.text, /Gemini 4 Hydrogen（思考：high）/);

  const acpTask = platform.db.listScheduledTasks({ botId: acpBot.id })[0]!;
  const crossEngineAcp = await runRoutineUpdateTool(services, acpBot, {
    id: acpTask.id,
    model: 'fake/model-a',
  });
  assert.equal(crossEngineAcp.isError, true);
  assert.match(crossEngineAcp.text, /不能指定原生模型/);

  const acpClear = await runRoutineUpdateTool(services, acpBot, {
    id: acpTask.id,
    model: '',
    thinkingLevel: '',
  });
  assert.equal(Boolean(acpClear.isError), false, acpClear.text);
  assert.match(acpClear.text, /跟随 Bot 默认/);
  assert.equal(platform.db.getScheduledTask(acpTask.id)?.model, undefined);
  assert.equal(platform.db.getScheduledTask(acpTask.id)?.thinkingLevel, undefined);
  assert.equal(platform.db.listScheduledTasks({ botId: nativeBotId }).length, 1);
});

let fakeAcpModReady = false;
async function ensureFakeAcpMod(): Promise<void> {
  if (fakeAcpModReady) return;
  const putAcp = await apiJson('PUT', '/api/acp/fake-acp-mod', {
    name: 'Agent Mod',
    description: 'Fake ACP Agent',
    command: process.execPath,
    args: [fakeAcpFixturePath],
    cwd: workspaceDir,
  });
  assert.equal(putAcp.status, 200);
  await probeAcpAgent('fake-acp-mod');
  fakeAcpModReady = true;
}

test('6. ACP Bot 定时任务覆盖模型与思考档；不可用 ACP 模型报 invalid_model 且不抹掉 continue 会话', async () => {
  clearInFlightSlots();
  const agentId = 'fake-acp-mod';
  await ensureFakeAcpMod();

  const acpBotRes = await apiJson('POST', '/api/bots', { name: 'ACP-Model-Bot', acpAgentId: agentId });
  assert.equal(acpBotRes.status, 200);
  const botId = acpBotRes.data.id as string;
  const bot = platform.store.requireBot(botId);
  const dm = await platform.ensureDmThread(botId);
  const dmCid = String(dm.id);

  // 创建 continue 的 ACP 定时任务，指定 gemini-4-hydrogen / high
  const created = await platform.createScheduledTask({
    botId,
    title: 'ACP覆盖测试',
    prompt: 'ACP_MODEL_CHECK',
    kind: 'every',
    every: '10m',
    enabled: false,
    deliver: 'card',
    context: 'continue',
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'high',
  });
  assert.equal(created.ok, true, created.ok === false ? created.message : '');
  if (!created.ok) return;
  const schedId = created.schedule.id;

  const launched = await platform.triggerScheduledTaskNow(schedId, botId);
  assert.equal(launched.ok, true, launched.ok === false ? launched.message : '');
  if (!launched.ok) return;
  const run1 = await waitFor(() => {
    const r = platform.db.getScheduledTaskRun(launched.run.id);
    return r && r.status === 'completed' ? r : false;
  }, 'ACP override routine run 1 completed');

  assert.match(run1.result, /model=gemini-4-hydrogen/);
  assert.match(run1.result, /thinking=high/);
  assert.deepEqual(run1.model, { provider: `acp:${agentId}`, modelId: 'gemini-4-hydrogen' });
  assert.equal(run1.thinkingLevel, 'high');

  const workerCid = conversationIdOf(run1.workerConversationId!);
  const threadBefore = await platform.harnessInstance.snapshot(AppThread, workerCid, ctx);
  const storedSessionId = threadBefore?.acpSessionId;
  assert.ok(storedSessionId, 'continue ACP 会话应保存 acpSessionId');

  // 运行期模型校验层：不在可用列表中的 ACP 模型直接报错，不回退到 gemini-4-neon
  const badResolved = resolveRoutineExecutionModel({
    bot,
    schedule: { model: { provider: `acp:${agentId}`, modelId: 'ghost-acp-model' } },
  });
  assert.equal(badResolved.ok, false);
  if (!badResolved.ok) assert.match(badResolved.message, /ghost-acp-model/);

  // 协议执行层（strictModel: true）：直接抛 AcpClientError('invalid_model')，不静默回退也不丢 sessionId
  await assert.rejects(
    () =>
      globalAcpManager.runPrompt({
        agentId,
        prompt: 'SHOULD_NOT_RUN',
        cwd: workspaceDir,
        sessionId: storedSessionId,
        sessionScope: run1.workerConversationId!,
        model: 'ghost-acp-model',
        strictModel: true,
      }),
    (err: unknown) => err instanceof AcpClientError && err.code === 'invalid_model',
  );

  // 通过调度入口触发一个已固定到不存在模型的计划：失败提醒且保留既有会话 id
  const existingTask = platform.db.getScheduledTask(schedId)!;
  platform.db.upsertScheduledTask({
    ...existingTask,
    model: { provider: `acp:${agentId}`, modelId: 'ghost-acp-model' },
    modelName: 'Ghost ACP Model',
  });
  const failLaunch = await platform.scheduler.triggerNow(schedId);
  assert.equal(failLaunch.ok, false);
  assert.match(failLaunch.message, /Ghost ACP Model/);

  const threadAfter = await platform.harnessInstance.snapshot(AppThread, workerCid, ctx);
  assert.equal(threadAfter?.acpSessionId, storedSessionId, '不可用模型报错绝不能抹掉 continue 会话 id');

  await waitFor(async () => {
    const entries = await dmEntriesOf(dmCid);
    return entries.some(
      (e) =>
        e.kind === 'app.scheduled-report' &&
        String(e.text ?? '').includes('Ghost ACP Model'),
    );
  }, 'DM failure card for unavailable ACP model');
});

test('7. v25 -> v26 bot.db 迁移幂等、旧行不 emit undefined 键且忽略非法 thinking_level / 孤立 modelName', () => {
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sched-mig26-'));
  const dbPath = path.join(migDir, 'legacy.db');
  const raw = new DatabaseSync(dbPath);
  try {
    migrateBotDb(raw);
    raw.exec('ALTER TABLE scheduled_tasks DROP COLUMN model_provider');
    raw.exec('ALTER TABLE scheduled_tasks DROP COLUMN model_id');
    raw.exec('ALTER TABLE scheduled_tasks DROP COLUMN model_name');
    raw.exec('ALTER TABLE scheduled_tasks DROP COLUMN thinking_level');
    raw.exec('PRAGMA user_version = 25');
    raw.prepare(
      `INSERT INTO scheduled_tasks (
         id, bot_id, title, prompt, schedule_kind, cron_expr, every_ms, at_ms, timezone,
         enabled, delete_after_run, deliver, context, running_run_id, runtime_task_id, routine_task_id,
         next_run_at, last_run_at, last_status, last_result, last_error, run_count, consecutive_failures,
         created_by, created_at, updated_at
       ) VALUES ('st_leg', 'bot-1', 'Legacy', 'Ping', 'every', '', 60000, NULL, 'UTC',
         1, 0, 'card', 'fresh', NULL, NULL, NULL,
         1000, NULL, NULL, '', '', 0, 0, 'user', 10, 10)`,
    ).run();

    migrateBotDb(raw);
    migrateBotDb(raw);
    const uv = (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    assert.equal(uv, BOT_DB_SCHEMA_VERSION);
  } finally {
    raw.close();
  }

  const reopened = new BotDb(dbPath);
  try {
    const leg = reopened.getScheduledTask('st_leg')!;
    assert.equal('model' in leg, false);
    assert.equal('modelName' in leg, false);
    assert.equal('thinkingLevel' in leg, false);

    reopened.db
      .prepare("UPDATE scheduled_tasks SET model_provider = NULL, model_id = NULL, model_name = 'Orphan', thinking_level = 'ultra' WHERE id = 'st_leg'")
      .run();
    const bad = reopened.getScheduledTask('st_leg')!;
    assert.equal('model' in bad, false);
    assert.equal('modelName' in bad, false);
    assert.equal('thinkingLevel' in bad, false);

    // workRuntimeMetaOf 同样不输出无 model 时的孤立 modelName
    const meta = workRuntimeMetaOf(JSON.stringify({ modelName: 'Orphan', thinkingLevel: 'high' }));
    assert.equal(meta.model, undefined);
    assert.equal(meta.modelName, undefined);
    assert.equal(meta.thinkingLevel, 'high');
  } finally {
    reopened.close();
    fs.rmSync(migDir, { recursive: true, force: true });
  }
});

test('8. watch 检查在同一 app.routine 任务上第 2 轮使用 fresh: true 开新会话并固化检查模型元数据', async () => {
  clearInFlightSlots();
  const { botId } = await newNativeBot('WatchFreshBot', MODEL_A, 'medium');
  const created = await apiJson('POST', '/api/schedules', {
    botId,
    title: 'Watch连续两轮',
    prompt: '检查变更',
    kind: 'watch',
    every: '10m',
    enabled: true,
    deliver: 'card',
    timezone: 'UTC',
    model: MODEL_A,
    thinkingLevel: 'low',
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const scheduleId = created.data.id as string;

  try {
    const freshFlags: Array<boolean | undefined> = [];
    const modelsSeen: Array<string | undefined> = [];
    const commits: any[] = [];
    let seq = 0;

    const def = new RoutineTaskDefinition({
      db: platform.db,
      store: platform.store,
      harness: () => platform.harnessInstance,
      now: () => 1_700_000_000_000,
      publish: () => {},
      timeoutMinFor: () => 5,
      shortId: (p) => `${p}_${++seq}`,
      shouldDeliverRunResult: () => false,
      launchRun: async () => ({ ok: false, message: 'unused' }),
      writeRestartMiss: () => false,
      recordOverlapSkip: () => {},
      specOf: (s) => ({ kind: s.kind, cronExpr: s.cronExpr, everyMs: s.everyMs, atMs: s.atMs, timezone: s.timezone }),
      deliverRunResult: async () => {},
      renderRoutineExecutionPrompt: (input) => input.prompt,
      createTaskWorkerConversation: async (input) => {
        freshFlags.push(input.fresh);
        modelsSeen.push(input.model?.modelId);
        return { conversationId: `${1000 + ++seq}`, created: true };
      },
      resolveExecutionModel: (s) =>
        resolveRoutineExecutionModel({ bot: platform.store.requireBot(s.botId), schedule: s, models: platform.models }),
      liveFailure: async () => undefined,
    });

    const makeRuntime = () => ({
      taskId: 999 as any,
      commit: async (fn: any) => {
        const res = fn();
        if (res) commits.push(res);
      },
      sleepUntil: async (until: number, cp: any) => {
        commits.push({ status: 'sleeping', until, checkpoint: cp });
      },
      conversation: async () => ({
        submit: async () => {},
      }),
    });

    const schedule1 = platform.db.getScheduledTask(scheduleId)!;
    await def.task.definition.phases.check(
      {
        input: { scheduleId },
        state: {
          checkpoint: {
            phase: 'check',
            slot: 1000,
            dueAt: 2000,
            checkRunId: `sr_check_${scheduleId}_1000`,
            conversationId: null,
            submitted: false,
            startedAt: 1_700_000_000_000,
            deadlineAt: 1_700_000_300_000,
          },
        },
      } as any,
      makeRuntime() as any,
      ctx,
    );
    assert.deepEqual(freshFlags, [true]);
    assert.deepEqual(modelsSeen, ['model-a']);
    assert.equal(commits.at(-1)?.checkpoint?.model?.modelId, 'model-a');

    // 第 2 轮在同一任务上更换模型为 model-b
    await apiJson('PATCH', `/api/schedules/${encodeURIComponent(scheduleId)}`, { model: MODEL_B });
    await def.task.definition.phases.check(
      {
        input: { scheduleId },
        state: {
          checkpoint: {
            phase: 'check',
            slot: 2000,
            dueAt: 3000,
            checkRunId: `sr_check_${scheduleId}_2000`,
            conversationId: null,
            submitted: false,
            startedAt: 1_700_000_000_000,
            deadlineAt: 1_700_000_300_000,
          },
        },
      } as any,
      makeRuntime() as any,
      ctx,
    );
    assert.deepEqual(freshFlags, [true, true]);
    assert.deepEqual(modelsSeen, ['model-a', 'model-b']);
    assert.equal(commits.at(-1)?.checkpoint?.model?.modelId, 'model-b');
    assert.equal(schedule1.id, scheduleId);
  } finally {
    await apiJson('DELETE', `/api/schedules/${encodeURIComponent(scheduleId)}`);
  }
});

test('9. ACP 裸模型 ID 与原生无推理模型撞名时：findModel 返回 undefined 且 setThreadAgentOverrides 不误钳 thinkingLevel', async () => {
  await ensureFakeAcpMod();
  const prevModels = fs.readFileSync(modelsFile, 'utf8');
  const parsed = JSON.parse(prevModels);
  parsed.providers.fake.models.push({
    id: 'gemini-4-hydrogen',
    name: 'Fake Hydrogen NoThink',
    reasoning: false,
    contextWindow: 100000,
    maxTokens: 1024,
  });
  fs.writeFileSync(modelsFile, JSON.stringify(parsed));
  await platform.models.reload();

  try {
    assert.equal(
      platform.models.findModel({ provider: 'acp:fake-acp-mod', modelId: 'gemini-4-hydrogen' }),
      undefined,
      'acp: 模型不得回退匹配同名原生模型',
    );
    assert.equal(
      platform.models.findModel('acp:fake-acp-mod/gemini-4-hydrogen'),
      undefined,
    );

    const botRes = await apiJson('POST', '/api/bots', { name: 'AcpCollideBot', acpAgentId: 'fake-acp-mod' });
    assert.equal(botRes.status, 200);
    const botId = botRes.data.id as string;
    const dm = await platform.ensureDmThread(botId);

    const written = await platform.threads.setThreadAgentOverrides(String(dm.id), {
      model: { provider: 'acp:fake-acp-mod', modelId: 'gemini-4-hydrogen' },
      thinkingLevel: 'high',
    });
    assert.equal(written.thinkingLevel, 'high');
    const threadDoc = await platform.harnessInstance.snapshot(AppThread, dm.id, ctx);
    assert.equal(threadDoc?.thinkingLevel, 'high', 'ACP 会话 thinkingLevel 不得被同名原生无推理模型钳成 off');
    assert.deepEqual(threadDoc?.model, { provider: 'acp:fake-acp-mod', modelId: 'gemini-4-hydrogen' });
  } finally {
    fs.writeFileSync(modelsFile, prevModels);
    await platform.models.reload();
  }
});

test('10. ACP continue 清空覆盖回落智能体默认；strictModel 在 !modelConfigId 下报错且重装 idleTimer', async () => {
  const resolved = resolveTurnAcpModelAndThinking({
    sessionKind: 'routine',
    agentId: 'fake-acp-mod',
    bot: {},
    threadDoc: undefined,
    acpStatus: {
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      defaultModel: 'gemini-4-neon',
      defaultThinkingLevel: 'medium',
    },
  });
  assert.equal(resolved.acpModel, 'gemini-4-neon');
  assert.equal(resolved.acpThinkingLevel, 'medium');

  assert.throws(
    () =>
      assertStrictRequestedModel(
        {
          agentId: 'no-switch',
          models: [],
          initialModel: 'default-model',
          appliedModel: 'default-model',
          modelConfigId: undefined,
        },
        'other-model',
        undefined,
      ),
    (err: unknown) => err instanceof AcpClientError && err.code === 'invalid_model',
  );

  let idleArmed = 0;
  const fakeEntry: any = {
    agentId: 'fake-acp-mod',
    sessionId: 'sess-1',
    models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    initialModel: 'gemini-4-neon',
    appliedModel: 'gemini-4-neon',
    modelConfigId: 'model',
    connection: { agent: { request: async () => ({}) } },
  };
  await assert.rejects(
    () =>
      applySessionModelOverride(
        {
          probeTimeoutMs: 1000,
          pool: { armIdleTimer: () => { idleArmed += 1; } },
          statusCache: { syncFromSession: () => {} },
        } as any,
        fakeEntry,
        { name: 'Fake', command: 'node' } as any,
        {
          agentId: 'fake-acp-mod',
          prompt: 'x',
          cwd: workspaceDir,
          model: 'missing-model',
          strictModel: true,
        },
      ),
    (err: unknown) => err instanceof AcpClientError && err.code === 'invalid_model',
  );
  assert.equal(idleArmed, 1, '抛出 invalid_model 前必须重装 idleTimer，防止子进程泄漏');
});

test('11. HTTP 路由非法类型返回 400、ACP 桥接拒绝非法参数类型、routine-model 边界校验与文案', async () => {
  await ensureFakeAcpMod();
  const { botId } = await newNativeBot('ValidationBot', MODEL_PLAIN, 'off');

  const badHttpModel = await apiJson('POST', '/api/schedules', {
    botId,
    title: 'Bad model',
    prompt: 'Ping',
    kind: 'every',
    every: '10m',
    model: 123,
  });
  assert.equal(badHttpModel.status, 400);

  const badHttpThinking = await apiJson('POST', '/api/schedules', {
    botId,
    title: 'Bad thinking',
    prompt: 'Ping',
    kind: 'every',
    every: '10m',
    thinkingLevel: 42,
  });
  assert.equal(badHttpThinking.status, 400);

  // 原生 Bot 跟随无推理模型且显式指定 high，保存期同样钳制为 off
  const bot = platform.store.requireBot(botId);
  const clampedFollow = resolveRoutineScheduleOverrides({
    bot,
    models: platform.models,
    patch: { thinkingLevel: 'high' },
  });
  assert.equal(clampedFollow.ok, true);
  if (clampedFollow.ok) assert.equal(clampedFollow.thinkingLevel, 'off');

  // patch.model 未传时忽略孤立 patch.modelName
  const nameGuardBotRes = await apiJson('POST', '/api/bots', { name: 'NameGuardAcp', acpAgentId: 'fake-acp-mod' });
  assert.equal(nameGuardBotRes.status, 200);
  const ignoreName = resolveRoutineScheduleOverrides({
    bot: platform.store.requireBot(nameGuardBotRes.data.id),
    models: platform.models,
    existing: { model: { provider: 'acp:fake-acp-mod', modelId: 'gemini-4-neon' }, modelName: 'Gemini 4 Neon' },
    patch: { thinkingLevel: 'high', modelName: 'Spoofed Name' },
  });
  assert.equal(ignoreName.ok, true);
  if (ignoreName.ok) assert.equal(ignoreName.modelName, 'Gemini 4 Neon');

  const prefixGuardBotRes = await apiJson('POST', '/api/bots', { name: 'PrefixGuardAcp', acpAgentId: 'fake-acp-mod' });
  assert.equal(prefixGuardBotRes.status, 200);
  const acpBot = platform.store.requireBot(prefixGuardBotRes.data.id);
  const crossAgent = resolveRoutineScheduleOverrides({
    bot: acpBot,
    models: platform.models,
    patch: { model: 'acp:other-agent/foo' },
  });
  assert.equal(crossAgent.ok, false);
  if (!crossAgent.ok) {
    assert.match(crossAgent.message, /定时任务/);
    assert.equal(crossAgent.message.includes('分身'), false);
  }
  const barePrefix = resolveRoutineScheduleOverrides({
    bot: acpBot,
    models: platform.models,
    patch: { model: 'acp:fake-acp-mod' },
  });
  assert.equal(barePrefix.ok, false);

  const services = (platform as any).services;
  const badBridgeCreate = await runRoutineCreateTool(services, acpBot, {
    title: 'Bad bridge',
    prompt: 'Ping',
    every: '10m',
    model: 123,
  });
  assert.equal(badBridgeCreate.isError, true);

  const badBridgeThinking = await runRoutineUpdateTool(services, acpBot, {
    id: 'st_any',
    thinkingLevel: 42,
  });
  assert.equal(badBridgeThinking.isError, true);
});


test('12. 定时任务明确选了 id 为 default 的 ACP 模型时照用并严格校验，分身占位 default 仍跟随 Bot', () => {
  const agentId = 'fake-acp-mod';
  const params = {
    agentId,
    bot: { acpModel: 'opus' },
    threadDoc: { model: { provider: `acp:${agentId}`, modelId: 'default' }, modelName: 'Default (recommended)' },
    acpStatus: {
      models: [
        { id: 'default', name: 'Default (recommended)' },
        { id: 'opus', name: 'Opus 5.6' },
      ],
    },
  };
  const routine = resolveTurnAcpModelAndThinking({ ...params, sessionKind: 'routine' });
  assert.equal(routine.acpModel, 'default');
  assert.equal(routine.acpModelName, 'Default (recommended)');
  assert.equal(hasExplicitAcpThreadModel('routine', agentId, params.threadDoc), true, '进入 strictModel');

  for (const sessionKind of ['subagent', 'swarm'] as const) {
    assert.equal(resolveTurnAcpModelAndThinking({ ...params, sessionKind }).acpModel, 'opus');
    assert.equal(hasExplicitAcpThreadModel(sessionKind, agentId, params.threadDoc), false);
  }
  // 没指定模型的定时任务仍跟随 Bot。
  const followBot = resolveTurnAcpModelAndThinking({ ...params, sessionKind: 'routine', threadDoc: {} });
  assert.equal(followBot.acpModel, 'opus');
  assert.equal(hasExplicitAcpThreadModel('routine', agentId, {}), false);
});

test('13. 结构化模型引用严格按 provider+modelId 匹配，不回退裸 ID 或跨供应商 (#1193)', async () => {
  const prevModels = fs.readFileSync(modelsFile, 'utf8');
  const slashModel = { provider: 'fake', modelId: 'origin/alpha' };
  const createdIds: string[] = [];

  try {
    fs.writeFileSync(
      modelsFile,
      JSON.stringify({
        providers: {
          fake: {
            name: 'Fake',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            api: 'openai-completions',
            apiKey: 'test-key',
            models: [
              {
                id: 'origin/alpha',
                name: 'Slash Model',
                reasoning: true,
                contextWindow: 100000,
                maxTokens: 1024,
              },
            ],
          },
        },
      }),
    );
    await platform.models.reload();

    const { botId } = await newNativeBot('StrictRefBot', slashModel, 'medium');
    const beforeCount = platform.db.listScheduledTasks({ botId }).length;

    // 1. 创建时显式传 { provider: 'origin', modelId: 'alpha' } 必须拒绝，不得静默改存成 fake/origin/alpha
    const crossProviderCreate = await apiJson('POST', '/api/schedules', {
      botId,
      title: '跨供应商拒绝',
      prompt: 'Ping',
      kind: 'every',
      every: '10m',
      enabled: false,
      model: { provider: 'origin', modelId: 'alpha' },
    });
    assert.equal(crossProviderCreate.status, 400, JSON.stringify(crossProviderCreate.data));
    assert.match(String(crossProviderCreate.data?.error ?? ''), /origin\/alpha/);
    assert.match(String(crossProviderCreate.data?.error ?? ''), /不在已配置的模型目录里/);
    assert.equal(platform.db.listScheduledTasks({ botId }).length, beforeCount);

    // 2. 对照：不存在的 other/alpha 同样返回 400
    const unknownCreate = await apiJson('POST', '/api/schedules', {
      botId,
      title: '未知组合拒绝',
      prompt: 'Ping',
      kind: 'every',
      every: '10m',
      enabled: false,
      model: { provider: 'other', modelId: 'alpha' },
    });
    assert.equal(unknownCreate.status, 400, JSON.stringify(unknownCreate.data));
    assert.match(String(unknownCreate.data?.error ?? ''), /other\/alpha/);

    // 3. 显式传精确匹配 { provider: 'fake', modelId: 'origin/alpha' } 可接受
    const exactCreate = await apiJson('POST', '/api/schedules', {
      botId,
      title: '精确组合',
      prompt: 'Ping',
      kind: 'every',
      every: '10m',
      enabled: false,
      model: slashModel,
    });
    assert.equal(exactCreate.status, 200, JSON.stringify(exactCreate.data));
    const scheduleId = exactCreate.data.id as string;
    createdIds.push(scheduleId);
    assert.deepEqual(exactCreate.data.model, slashModel);

    // 4. 更新时显式传 { provider: 'origin', modelId: 'alpha' } 必须返回 400 且不改动已存模型
    const crossProviderPatch = await apiJson('PATCH', `/api/schedules/${encodeURIComponent(scheduleId)}`, {
      model: { provider: 'origin', modelId: 'alpha' },
    });
    assert.equal(crossProviderPatch.status, 400, JSON.stringify(crossProviderPatch.data));
    assert.match(String(crossProviderPatch.data?.error ?? ''), /origin\/alpha/);
    assert.deepEqual(platform.db.getScheduledTask(scheduleId)?.model, slashModel);

    // 5. 更新时对照 other/alpha 仍返回 400 且不改动已存模型
    const unknownPatch = await apiJson('PATCH', `/api/schedules/${encodeURIComponent(scheduleId)}`, {
      model: { provider: 'other', modelId: 'alpha' },
    });
    assert.equal(unknownPatch.status, 400, JSON.stringify(unknownPatch.data));
    assert.deepEqual(platform.db.getScheduledTask(scheduleId)?.model, slashModel);

    // 6. 字符串形式保留原有语义：唯一裸 ID 'origin/alpha' 仍解析为 fake/origin/alpha
    const stringCreate = await apiJson('POST', '/api/schedules', {
      botId,
      title: '字符串裸ID保留',
      prompt: 'Ping',
      kind: 'every',
      every: '10m',
      enabled: false,
      model: 'origin/alpha',
    });
    assert.equal(stringCreate.status, 200, JSON.stringify(stringCreate.data));
    createdIds.push(stringCreate.data.id as string);
    assert.deepEqual(stringCreate.data.model, slashModel);

    const stringPatch = await apiJson('PATCH', `/api/schedules/${encodeURIComponent(scheduleId)}`, {
      model: 'origin/alpha',
    });
    assert.equal(stringPatch.status, 200, JSON.stringify(stringPatch.data));
    assert.deepEqual(stringPatch.data.model, slashModel);
    assert.deepEqual(platform.db.getScheduledTask(scheduleId)?.model, slashModel);

    // 7. 同拼写不同切分（fake + origin/alpha vs fake/origin + alpha）必须各自精确命中
    fs.writeFileSync(
      modelsFile,
      JSON.stringify({
        providers: {
          fake: {
            name: 'Fake',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            api: 'openai-completions',
            apiKey: 'test-key',
            models: [
              { id: 'origin/alpha', name: 'Fake Slash', reasoning: true, contextWindow: 100000, maxTokens: 1024 },
            ],
          },
          'fake/origin': {
            name: 'FakeOrigin',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            api: 'openai-completions',
            apiKey: 'test-key',
            models: [
              { id: 'alpha', name: 'Slash Provider', reasoning: true, contextWindow: 100000, maxTokens: 1024 },
            ],
          },
        },
      }),
    );
    await platform.models.reload();
    const splitPatch = await apiJson('PATCH', `/api/schedules/${encodeURIComponent(scheduleId)}`, {
      model: { provider: 'fake/origin', modelId: 'alpha' },
    });
    assert.equal(splitPatch.status, 200, JSON.stringify(splitPatch.data));
    assert.deepEqual(splitPatch.data.model, { provider: 'fake/origin', modelId: 'alpha' });
  } finally {
    for (const id of createdIds) {
      await apiJson('DELETE', `/api/schedules/${encodeURIComponent(id)}`);
    }
    fs.writeFileSync(modelsFile, prevModels);
    await platform.models.reload();
  }

  // 8. 恢复常规目录后，正常结构化引用 { provider: 'fake', modelId: 'model-a' } 可接受
  const { botId: normalBotId } = await newNativeBot('NormalRefBot', MODEL_B, 'medium');
  const normalCreate = await apiJson('POST', '/api/schedules', {
    botId: normalBotId,
    title: '常规精确引用',
    prompt: 'Ping',
    kind: 'every',
    every: '10m',
    enabled: false,
    model: MODEL_A,
  });
  assert.equal(normalCreate.status, 200, JSON.stringify(normalCreate.data));
  assert.deepEqual(normalCreate.data.model, MODEL_A);
  await apiJson('DELETE', `/api/schedules/${encodeURIComponent(normalCreate.data.id as string)}`);
});

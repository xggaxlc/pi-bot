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

const { app, platform } = await import('../src/server.js');
const { AppThread } = await import('../src/domain/docs.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { setRoutineAwaitSliceMsForTest } = await import('../src/runtime/work-task.js');
const { resolveRoutineExecutionModel } = await import('../src/runtime/routine-model.js');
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

test('6. ACP Bot 定时任务覆盖模型与思考档；不可用 ACP 模型报 invalid_model 且不抹掉 continue 会话', async () => {
  clearInFlightSlots();
  const agentId = 'fake-acp-mod';
  const putAcp = await apiJson('PUT', `/api/acp/${encodeURIComponent(agentId)}`, {
    name: 'Agent Mod',
    description: 'Fake ACP Agent',
    command: process.execPath,
    args: [fakeAcpFixturePath],
    cwd: workspaceDir,
  });
  assert.equal(putAcp.status, 200);
  await probeAcpAgent(agentId);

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

import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { compile, obj, opt, str } from '@earendil-works/pi-schema';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-route-validation-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { parseJsonBody, CodedHttpException } = await import('../src/routes/http.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

function jsonReq(urlPath: string, method: string, body: unknown) {
  return app.request(`http://localhost${urlPath}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function emptyReq(urlPath: string, method: string) {
  return app.request(`http://localhost${urlPath}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: '',
  });
}

test('parseJsonBody backwards-compatible overloads, WeakMap caching, compiled Validator, and error codes', async () => {
  const mini = new Hono();
  mini.onError((err, c) => {
    if (err instanceof HTTPException) {
      const customCode = (err as HTTPException & { code?: string }).code;
      const code = customCode || (err.status === 400 ? 'bad_request' : 'http_error');
      return c.json({ error: err.message, code }, err.status);
    }
    return c.json({ error: err.message }, 500);
  });

  const closedSchema = obj({ name: str(), tag: opt(str()) });
  const compiledValidator = compile(obj({ id: str() }));

  mini.post('/legacy-raw', async (c) => c.json(await parseJsonBody(c)));
  mini.post('/legacy-fallback', async (c) => c.json(await parseJsonBody(c, { ok: true })));
  mini.post('/legacy-empty-obj-fallback', async (c) => c.json(await parseJsonBody(c, {})));
  mini.post('/schema', async (c) => c.json(await parseJsonBody(c, closedSchema)));
  mini.post('/schema-options', async (c) =>
    c.json(
      await parseJsonBody(c, closedSchema, {
        fallback: { name: 'default-name' },
        code: 'custom_validation_error',
      }),
    ),
  );
  mini.post('/validator', async (c) => c.json(await parseJsonBody(c, compiledValidator)));
  mini.post('/coded-exception', () => {
    throw new CodedHttpException(400, 'explicit coded error', 'explicit_code');
  });

  // Backwards-compatible fallback `{}` and non-empty fallback
  const rFallback = await mini.request('http://localhost/legacy-fallback', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '   ',
  });
  assert.equal(rFallback.status, 200);
  assert.deepEqual(await rFallback.json(), { ok: true });

  const rEmptyObj = await mini.request('http://localhost/legacy-empty-obj-fallback', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '',
  });
  assert.equal(rEmptyObj.status, 200);
  assert.deepEqual(await rEmptyObj.json(), {});

  // Malformed JSON still raises 400 Malformed JSON even when fallback is provided
  const rMalformedWithFallback = await mini.request('http://localhost/legacy-fallback', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{bad json',
  });
  assert.equal(rMalformedWithFallback.status, 400);
  const malformedPayload = (await rMalformedWithFallback.json()) as { error: string; code: string };
  assert.equal(malformedPayload.code, 'bad_request');
  assert.match(malformedPayload.error, /^Malformed JSON:/);

  const rLegacyRawMalformed = await mini.request('http://localhost/legacy-raw', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{bad json',
  });
  assert.equal(rLegacyRawMalformed.status, 400);

  // Schema repeated calls hit WeakMap cache cleanly and enforce closed object
  for (let i = 0; i < 2; i += 1) {
    const ok = await mini.request('http://localhost/schema', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `alpha-${i}`, tag: 't' }),
    });
    assert.equal(ok.status, 200);
  }

  const badExtra = await mini.request('http://localhost/schema', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'alpha', extra: 1 }),
  });
  assert.equal(badExtra.status, 400);
  assert.equal(((await badExtra.json()) as { code: string }).code, 'bad_request');

  // Empty body with schema + options.fallback + custom code
  const emptyWithSchemaFallback = await mini.request('http://localhost/schema-options', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '',
  });
  assert.equal(emptyWithSchemaFallback.status, 200);
  assert.deepEqual(await emptyWithSchemaFallback.json(), { name: 'default-name' });

  const invalidWithCustomCode = await mini.request('http://localhost/schema-options', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 123 }),
  });
  assert.equal(invalidWithCustomCode.status, 400);
  assert.equal(((await invalidWithCustomCode.json()) as { code: string }).code, 'custom_validation_error');

  // Compiled validator path
  const valOk = await mini.request('http://localhost/validator', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'abc' }),
  });
  assert.equal(valOk.status, 200);
  const valBad = await mini.request('http://localhost/validator', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 99 }),
  });
  assert.equal(valBad.status, 400);

  const coded = await mini.request('http://localhost/coded-exception', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(coded.status, 400);
  assert.deepEqual(await coded.json(), { error: 'explicit coded error', code: 'explicit_code' });
});

test('resource-lookup-before-body 404 ordering is preserved across routes', async () => {
  // Missing bot -> 404 even with invalid body types
  const patchMissingBot = await jsonReq('/api/bots/no-such-bot', 'PATCH', { thinkingLevel: 'bogus' });
  assert.equal(patchMissingBot.status, 404);

  const stopAllMissingBot = await jsonReq('/api/bots/no-such-bot/stop-all', 'POST', { conversationId: 123 });
  assert.equal(stopAllMissingBot.status, 404);

  const botSettingsMissing = await jsonReq('/api/bots/no-such-bot/settings', 'PUT', []);
  assert.equal(botSettingsMissing.status, 404);

  const botMsgMissing = await jsonReq('/api/bots/no-such-bot/messages', 'POST', { text: 123 });
  assert.equal(botMsgMissing.status, 404);

  // Missing environment -> 404 even with invalid body
  const envAcceptMissing = await jsonReq('/api/environments/no-such-env/accept', 'POST', { lines: 123 });
  assert.equal(envAcceptMissing.status, 404);

  const envProbeMissing = await jsonReq('/api/environments/no-such-env/probe', 'POST', { autoAccept: 'yes' });
  assert.equal(envProbeMissing.status, 404);

  // Disabled environment -> 400 environment_disabled before body validation
  const putEnv = await jsonReq('/api/environments/disabled-env', 'PUT', {
    name: 'Disabled',
    host: 'example.com',
    port: 22,
    user: 'ubuntu',
    cwd: '/home/ubuntu',
    enabled: false,
  });
  assert.equal(putEnv.status, 200);
  const envProbeDisabled = await jsonReq('/api/environments/disabled-env/probe', 'POST', { autoAccept: 'yes' });
  assert.equal(envProbeDisabled.status, 400);
  assert.equal(((await envProbeDisabled.json()) as { code?: string }).code, 'environment_disabled');

  // Missing schedule -> 404 before body validation
  const patchMissingSched = await jsonReq('/api/schedules/no-such-sched', 'PATCH', { enabled: 'not-bool' });
  assert.equal(patchMissingSched.status, 404);
});

test('route schemas validate invalid payloads while keeping pinned domain copy, error codes, and open objects', async () => {
  const createBotRes = await jsonReq('/api/bots', 'POST', { name: 'RouteTester' });
  assert.equal(createBotRes.status, 200);
  const bot = (await createBotRes.json()) as { id: string };

  // Malformed JSON on real route
  const badJsonRes = await jsonReq('/api/bots', 'POST', '{not-valid-json');
  assert.equal(badJsonRes.status, 400);
  const badJsonPayload = (await badJsonRes.json()) as { error: string; code: string };
  assert.equal(badJsonPayload.code, 'bad_request');
  assert.match(badJsonPayload.error, /^Malformed JSON:/);

  // bots.ts
  const badBotIdType = await jsonReq('/api/bots', 'POST', { name: 'X', id: 123 });
  assert.equal(badBotIdType.status, 400);
  assert.equal(((await badBotIdType.json()) as { error: string }).error, 'id 必须是字符串');

  const patchBotOpen = await jsonReq(`/api/bots/${bot.id}`, 'PATCH', {
    approvalMode: null,
    pinned: 'true',
    legacyUnknownKey: 'ignored',
  });
  assert.equal(patchBotOpen.status, 200);

  const patchBotBadThinking = await jsonReq(`/api/bots/${bot.id}`, 'PATCH', { thinkingLevel: 'bogus' });
  assert.equal(patchBotBadThinking.status, 400);

  // 换模型：真实 DTO 是 `{provider, modelId}`（`ModelRef`，见 `src/contracts/bot.ts`、`bot.yaml`）。
  // 回归点：这张 schema 曾把字段写成 `id`，于是 UI 每次换模型都被判 400（`ModelSelector` 发的是 modelId）。
  const patchBotModel = await jsonReq(`/api/bots/${bot.id}`, 'PATCH', {
    model: { provider: 'pi-test', modelId: 'test-plain' },
  });
  assert.equal(patchBotModel.status, 200);
  const botAfterModel = (await (await app.request(`http://localhost/api/bots/${bot.id}`)).json()) as {
    model?: { provider: string; modelId: string };
  };
  assert.deepEqual(botAfterModel.model, { provider: 'pi-test', modelId: 'test-plain' });

  // 错的形状（`{provider, id}`）必须被拒，不能静默写进 `bot.yaml`
  const patchBotModelWrongShape = await jsonReq(`/api/bots/${bot.id}`, 'PATCH', {
    model: { provider: 'pi-test', id: '1' },
  });
  assert.equal(patchBotModelWrongShape.status, 400);

  const stopAllBadType = await jsonReq(`/api/bots/${bot.id}/stop-all`, 'POST', { conversationId: 123 });
  assert.equal(stopAllBadType.status, 400);

  const cloneBadType = await jsonReq(`/api/bots/${bot.id}/clone`, 'POST', { name: 'C', copyMemory: 'yes' });
  assert.equal(cloneBadType.status, 400);

  // threads.ts: POST /api/bots/:id/messages catches should not turn 400 HTTPException into 500
  const msgEmpty = await jsonReq(`/api/bots/${bot.id}/messages`, 'POST', {});
  assert.equal(msgEmpty.status, 400);
  assert.equal(((await msgEmpty.json()) as { error: string }).error, '请输入文字或添加文件');

  const msgBadText = await jsonReq(`/api/bots/${bot.id}/messages`, 'POST', { text: 123 });
  assert.equal(msgBadText.status, 400);
  assert.equal(((await msgBadText.json()) as { code: string }).code, 'bad_request');

  const msgBadMode = await jsonReq(`/api/bots/${bot.id}/messages`, 'POST', { text: 'hi', mode: 'bad-mode' });
  assert.equal(msgBadMode.status, 400);
  assert.equal(((await msgBadMode.json()) as { code: string }).code, 'bad_request');

  const queueBad = await jsonReq('/api/threads/1/queue/sub-1', 'PATCH', { removeImageNames: 'not-array' });
  assert.equal(queueBad.status, 400);

  const reinsertEmpty = await jsonReq('/api/threads/1/queue/reinsert', 'POST', {});
  assert.equal(reinsertEmpty.status, 400);
  assert.equal(((await reinsertEmpty.json()) as { error: string }).error, '请输入文字或添加文件');

  const reinsertBadAnchor = await jsonReq('/api/threads/1/queue/reinsert', 'POST', {
    text: 'hello',
    anchor: { leadingIds: 'bad', trailingIds: [] },
  });
  assert.equal(reinsertBadAnchor.status, 400);

  const archiveBad = await jsonReq('/api/threads/1/archive', 'POST', { archived: 'yes' });
  assert.equal(archiveBad.status, 400);

  const resetBad = await jsonReq('/api/threads/1/reset', 'POST', { handoff: 123 });
  assert.equal(resetBad.status, 400);

  // approvals.ts
  const approvalBad = await jsonReq('/api/approvals/no-such-id', 'POST', { decision: 'maybe' });
  assert.equal(approvalBad.status, 400);
  const approvalExtra = await jsonReq('/api/approvals/no-such-id', 'POST', { decision: 'allow', extra: 1 });
  assert.equal(approvalExtra.status, 400);
  const approvalMissing = await jsonReq('/api/approvals/no-such-id', 'POST', {});
  assert.equal(approvalMissing.status, 404);

  // groups.ts
  const groupBadType = await jsonReq('/api/groups', 'POST', { name: 123 });
  assert.equal(groupBadType.status, 400);
  const groupPatchEmpty = await jsonReq('/api/groups/g1', 'PATCH', {});
  assert.equal(groupPatchEmpty.status, 400);
  assert.equal(((await groupPatchEmpty.json()) as { error: string }).error, '必须提供 name 或 pinned');
  const groupPatchExtra = await jsonReq('/api/groups/g1', 'PATCH', { name: 'g', extra: true });
  assert.equal(groupPatchExtra.status, 400);

  // workspaces.ts 已下线：路由整个不存在（不是「存在但拒绝」）。
  const wsBadType = await jsonReq('/api/workspaces', 'POST', { name: 123, path: '/tmp' });
  assert.equal(wsBadType.status, 404, '工作目录注册表已下线，POST /api/workspaces 不该再是 400');
  const wsMissing = await jsonReq('/api/workspaces', 'POST', {});
  assert.equal(wsMissing.status, 404);

  // plugins.ts
  const pluginsBadScope = await jsonReq('/api/plugins', 'PUT', { web_fetch: { scope: 'invalid' } });
  assert.equal(pluginsBadScope.status, 400);
  const pluginsEmptyOk = await jsonReq('/api/plugins', 'PUT', {});
  assert.equal(pluginsEmptyOk.status, 200);

  // mcp.ts
  const mcpBadArgs = await jsonReq('/api/mcp/demo-mcp', 'PUT', { command: 'node', args: 'not-array' });
  assert.equal(mcpBadArgs.status, 400);
  const mcpMissingEndpoint = await jsonReq('/api/mcp/demo-mcp', 'PUT', {});
  assert.equal(mcpMissingEndpoint.status, 400);
  assert.equal(
    ((await mcpMissingEndpoint.json()) as { error: string }).error,
    'MCP 服务配置必须提供有效的 command 命令行或 url 端点',
  );
  const mcpBadSecretName = await jsonReq('/api/mcp/secrets/bad_lower', 'PUT', { value: 'secret-1234' });
  assert.equal(mcpBadSecretName.status, 400);
  const mcpBadSecretBody = await jsonReq('/api/mcp/secrets/GOOD_KEY', 'PUT', { value: 123 });
  assert.equal(mcpBadSecretBody.status, 400);
  const mcpBadOAuthComplete = await jsonReq('/api/mcp/demo-mcp/oauth/complete', 'POST', { attemptId: 'a1' });
  assert.equal(mcpBadOAuthComplete.status, 400);

  // providers.ts
  const provBadModelsType = await jsonReq('/api/providers/custom-p', 'PUT', { models: 'not-array' });
  assert.equal(provBadModelsType.status, 400);
  const provBadModelItem = await jsonReq('/api/providers/custom-p', 'PUT', { models: [{}] });
  assert.equal(provBadModelItem.status, 400);
  assert.equal(((await provBadModelItem.json()) as { error: string }).error, '每个模型配置必须包含有效的 id');
  const provBadApi = await jsonReq('/api/providers/custom-p', 'PUT', { api: 'bogus-api', models: [{ id: 'm1' }] });
  assert.equal(provBadApi.status, 400);
  assert.match(((await provBadApi.json()) as { error: string }).error, /不支持的 API 协议类型/);
  const provProbeBad = await jsonReq('/api/providers/openai/probe', 'POST', { baseUrl: 123 });
  assert.equal(provProbeBad.status, 400);

  // environments.ts
  const putEnabledEnv = await jsonReq('/api/environments/enabled-env', 'PUT', {
    name: 'Enabled',
    host: 'example.com',
    port: 22,
    user: 'ubuntu',
    cwd: '/home/ubuntu',
    enabled: true,
  });
  assert.equal(putEnabledEnv.status, 200);

  const envArrayBody = await jsonReq('/api/environments/enabled-env', 'PUT', []);
  assert.equal(envArrayBody.status, 400);

  const envInvalidCwd = await jsonReq('/api/environments/enabled-env', 'PUT', {
    name: 'BadCwd',
    host: 'example.com',
    port: 22,
    user: 'ubuntu',
    cwd: 'relative/path',
  });
  assert.equal(envInvalidCwd.status, 400);
  assert.match(((await envInvalidCwd.json()) as { error: string }).error, /工作目录 \(cwd\) 必须是绝对路径/);

  const acceptInvalidType = await jsonReq('/api/environments/enabled-env/accept', 'POST', { lines: 123 });
  assert.equal(acceptInvalidType.status, 400);
  assert.equal(((await acceptInvalidType.json()) as { code?: string }).code, 'invalid_lines');

  const acceptEmpty = await emptyReq('/api/environments/enabled-env/accept', 'POST');
  assert.equal(acceptEmpty.status, 400);
  assert.equal(((await acceptEmpty.json()) as { code?: string }).code, 'invalid_lines');

  const probeBadAutoAccept = await jsonReq('/api/environments/enabled-env/probe', 'POST', { autoAccept: 'yes' });
  assert.equal(probeBadAutoAccept.status, 400);

  // templates.ts
  const tplEmpty = await emptyReq('/api/templates', 'POST');
  assert.equal(tplEmpty.status, 400);
  assert.deepEqual(await tplEmpty.json(), { error: '模板名称不能为空', code: 'template_invalid' });

  const tplBadThinking = await jsonReq('/api/templates', 'POST', {
    name: 'T',
    soul: 'S',
    thinkingLevel: 'bogus',
  });
  assert.equal(tplBadThinking.status, 400);
  assert.equal(((await tplBadThinking.json()) as { code?: string }).code, 'template_invalid');

  const tplPutBadThinking = await jsonReq('/api/templates/builtin:dev', 'PUT', {
    name: 'T',
    soul: 'S',
    thinkingLevel: 'bogus',
  });
  assert.equal(tplPutBadThinking.status, 400);
  assert.equal(((await tplPutBadThinking.json()) as { code?: string }).code, 'template_invalid');

  // schedules.ts (including PR #299 deliver + context on PATCH)
  const schedBadDeliver = await jsonReq('/api/schedules', 'POST', {
    botId: bot.id,
    title: 'Bad deliver',
    prompt: 'hi',
    kind: 'every',
    every: '5m',
    deliver: 'invalid_deliver',
  });
  assert.equal(schedBadDeliver.status, 400);

  const schedCreate = await jsonReq('/api/schedules', 'POST', {
    botId: bot.id,
    title: 'Good schedule',
    prompt: 'hi',
    kind: 'every',
    every: '5m',
    deliver: 'if_needed',
    extraCreateField: true,
  });
  assert.equal(schedCreate.status, 200);
  const createdSched = (await schedCreate.json()) as { id: string; deliver: string; context: string };
  assert.equal(createdSched.deliver, 'if_needed');

  const schedPatchIgnoreContext = await jsonReq(`/api/schedules/${createdSched.id}`, 'PATCH', {
    title: 'Updated schedule',
    deliver: 'card',
    context: 'continue',
    extraPatchField: 123,
  });
  assert.equal(schedPatchIgnoreContext.status, 200);

  const schedPatchBadEnabled = await jsonReq(`/api/schedules/${createdSched.id}`, 'PATCH', {
    enabled: 'nope',
  });
  assert.equal(schedPatchBadEnabled.status, 400);

  // settings.ts
  const settingsBadConfirm = await jsonReq('/api/settings', 'PUT', { confirm: 'yes' });
  assert.equal(settingsBadConfirm.status, 400);

  const settingsBadValues = await jsonReq('/api/settings', 'PUT', { values: 'not-object' });
  assert.equal(settingsBadValues.status, 400);
  assert.equal(((await settingsBadValues.json()) as { error: string }).error, 'values 必须是对象');

  const settingsOpenOk = await jsonReq('/api/settings', 'PUT', { unknownSettingField: 'ignored' });
  assert.equal(settingsOpenOk.status, 200);

  const modelCompactionBad = await jsonReq('/api/settings/model-compaction', 'PUT', { modelCompaction: 'not-object' });
  assert.equal(modelCompactionBad.status, 400);
  assert.equal(
    ((await modelCompactionBad.json()) as { error: string }).error,
    'modelCompaction 必须是对象（值为 null 表示删除该模型）',
  );

  const botSettingsBad = await jsonReq(`/api/bots/${bot.id}/settings`, 'PUT', { overrides: 'not-object' });
  assert.equal(botSettingsBad.status, 400);
  assert.equal(
    ((await botSettingsBad.json()) as { error: string }).error,
    'overrides 必须是对象（空对象表示清空全部覆盖）',
  );

  const securityBadPreset = await jsonReq('/api/security', 'PUT', { preset: 'unsafe' });
  assert.equal(securityBadPreset.status, 400);

  const securityValidOpen = await jsonReq('/api/security', 'PUT', { preset: 'standard', extraField: true });
  assert.equal(securityValidOpen.status, 200);

  // `/api/user-profile` 已随 #655 删除（它绕开 `MemoryStore` 写 `USER.md`），`USER.md` 的写入口只剩
  // `PUT /api/memory/user`；两条路由都要真的不在，而不是悄悄留个 200。
  const userProfileGone = await jsonReq('/api/user-profile', 'PUT', { text: 'hello' });
  assert.equal(userProfileGone.status, 404, 'PUT /api/user-profile 应已删除');
  const userProfileReadGone = await app.request('http://localhost/api/user-profile');
  assert.equal(userProfileReadGone.status, 404, 'GET /api/user-profile 应已删除');

  // tasks.ts
  const taskBadPriority = await jsonReq('/api/tasks', 'POST', {
    fromBotId: bot.id,
    toBotId: bot.id,
    title: 't',
    spec: 's',
    priority: 'urgent',
  });
  assert.equal(taskBadPriority.status, 400);

  const taskMissingFields = await jsonReq('/api/tasks', 'POST', {});
  assert.equal(taskMissingFields.status, 400);
  assert.equal(((await taskMissingFields.json()) as { error: string }).error, 'fromBotId / toBotId / title / spec 必填');

  const taskMessageBadMode = await jsonReq('/api/tasks/t-1/message', 'POST', { text: 'hi', mode: 'bad' });
  assert.equal(taskMessageBadMode.status, 400);

  const taskCancelBadReason = await jsonReq('/api/tasks/t-1/cancel', 'POST', { reason: 123 });
  assert.equal(taskCancelBadReason.status, 400);

  const subagentCancelEmpty = await emptyReq('/api/subagents/sa-1/cancel', 'POST');
  assert.equal(subagentCancelEmpty.status, 404);

  // memory.ts
  const memUndoBad = await jsonReq('/api/memory/undo', 'POST', { eventId: 'not-num' });
  assert.equal(memUndoBad.status, 400);

  const memUndoEmpty = await jsonReq('/api/memory/undo', 'POST', {});
  assert.equal(memUndoEmpty.status, 400);
  assert.equal(((await memUndoEmpty.json()) as { error: string }).error, 'eventId 必填');

  const memOpBadAction = await jsonReq('/api/memory/bot/op', 'POST', { conversationId: '1', action: 'bogus' });
  assert.equal(memOpBadAction.status, 400);
  assert.equal(((await memOpBadAction.json()) as { error: string }).error, 'action 仅支持 add | replace | remove');

  // trash.ts
  const trashBadArray = await jsonReq('/api/trash/uploads/restore', 'POST', []);
  assert.equal(trashBadArray.status, 400);

  const trashMissingFields = await emptyReq('/api/trash/uploads/restore', 'POST');
  assert.equal(trashMissingFields.status, 400);
  assert.equal(((await trashMissingFields.json()) as { error: string }).error, 'bucket / botId / storedName 都必须给');

  // work-decisions.ts
  const decisionBadType = await jsonReq('/api/work/w-1/decisions/1', 'POST', { optionId: 123 });
  assert.equal(decisionBadType.status, 400);
});

test('POST /api/bots normalizes explicit null optional fields while still rejecting invalid non-null types', async () => {
  const nullFieldsRes = await jsonReq('/api/bots', 'POST', {
    name: 'NullFieldsBot',
    title: null,
    avatar: null,
    soul: null,
    model: null,
    thinkingLevel: null,
    group: null,
    template: null,
  });
  assert.equal(nullFieldsRes.status, 200);
  const created = (await nullFieldsRes.json()) as {
    id: string;
    name: string;
    title: string;
    avatar: { icon?: string; color: string; shape?: string };
    thinkingLevel?: string;
    group?: string | null;
  };
  assert.equal(created.name, 'NullFieldsBot');
  assert.equal(created.title, '');
  assert.deepEqual(created.avatar, { icon: 'bot', color: '#10b981', shape: 'squircle' });
  assert.equal(created.thinkingLevel, undefined);
  assert.equal(created.group, null);
  // `workspace` 已从契约里删除：显式传 null 既不会报错，也不会出现在响应里。
  assert.equal('workspace' in created, false);
  assert.equal(platform.store.readSoul(created.id), '你是 NullFieldsBot。\n');

  const tplNullRes = await jsonReq('/api/bots', 'POST', {
    name: 'TplNullFieldsBot',
    template: 'dev',
    title: null,
    avatar: null,
    soul: null,
    model: null,
    thinkingLevel: null,
  });
  assert.equal(tplNullRes.status, 200);
  const tplCreated = (await tplNullRes.json()) as { id: string; avatar: unknown };
  const devTemplate = platform.store.getTemplate('dev')!;
  assert.deepEqual(tplCreated.avatar, devTemplate.avatar);
  assert.equal(platform.store.readSoul(tplCreated.id), devTemplate.soul);

  // Invalid non-null values still return 400
  for (const badBody of [
    { name: 'BadTitle', title: 123 },
    { name: 'BadAvatar', avatar: 'not-an-object' },
    { name: 'BadSoul', soul: 123 },
    { name: 'BadModel', model: { provider: 'pi-test', id: '1' } },
    { name: 'BadThinking', thinkingLevel: 'bogus' },
    { name: 'BadTemplate', template: 123 },
  ]) {
    const res = await jsonReq('/api/bots', 'POST', badBody);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
  }
});

test('POST /api/bots and PATCH /api/bots/:id strictly validate object model refs against the catalog', async () => {
  // POST: valid catalog object succeeds and strips extra fields
  const createValidRes = await jsonReq('/api/bots', 'POST', {
    name: 'ValidModelBot',
    id: 'valid-model-bot',
    model: { provider: 'pi-test', modelId: 'test-plain', extraField: 'ignored' },
  });
  assert.equal(createValidRes.status, 200);
  const createdValid = (await createValidRes.json()) as { id: string; model?: { provider: string; modelId: string } };
  assert.deepEqual(createdValid.model, { provider: 'pi-test', modelId: 'test-plain' });
  assert.deepEqual(platform.store.getBot(createdValid.id)?.model, { provider: 'pi-test', modelId: 'test-plain' });

  // POST: missing model objects return 400 with #1193-style message and do not persist
  const invalidCases = [
    { id: 'bad-model-both', model: { provider: 'nope', modelId: 'x' }, label: 'nope/x' },
    { id: 'bad-model-id', model: { provider: 'pi-test', modelId: 'no-such-model' }, label: 'pi-test/no-such-model' },
    { id: 'bad-model-provider', model: { provider: 'wrong-provider', modelId: 'test-plain' }, label: 'wrong-provider/test-plain' },
  ];
  for (const tc of invalidCases) {
    const res = await jsonReq('/api/bots', 'POST', { name: `Invalid ${tc.id}`, id: tc.id, model: tc.model });
    assert.equal(res.status, 400, `expected 400 for ${tc.label}`);
    const payload = (await res.json()) as { error: string };
    assert.match(payload.error, new RegExp(`模型「${tc.label}」不在已配置的模型目录里。可用模型：`));
    assert.match(payload.error, /pi-test\/test-plain/);
    assert.equal(platform.store.getBot(tc.id), undefined, `${tc.id} must not be persisted`);
  }

  // POST: template creation also rejects unknown object model before persisting
  const badTplRes = await jsonReq('/api/bots', 'POST', {
    name: 'BadTplModelBot',
    id: 'bad-tpl-model-bot',
    template: 'dev',
    model: { provider: 'nope', modelId: 'x' },
  });
  assert.equal(badTplRes.status, 400);
  assert.equal(platform.store.getBot('bad-tpl-model-bot'), undefined);

  // POST: unknown string keeps existing behavior (200, resolves to undefined)
  const createUnknownStrRes = await jsonReq('/api/bots', 'POST', {
    name: 'UnknownStrModelBot',
    id: 'unknown-str-model-bot',
    model: 'nope/x',
  });
  assert.equal(createUnknownStrRes.status, 200);
  const createdUnknownStr = (await createUnknownStrRes.json()) as { id: string; model?: unknown };
  assert.equal(createdUnknownStr.model, undefined);

  // POST: null model keeps existing default behavior
  const createNullRes = await jsonReq('/api/bots', 'POST', {
    name: 'NullModelBot',
    id: 'null-model-bot',
    model: null,
  });
  assert.equal(createNullRes.status, 200);
  const createdNull = (await createNullRes.json()) as { model?: { provider: string; modelId: string } };
  assert.deepEqual(createdNull.model, platform.models.defaultModelRef());

  // POST: ACP Bot ignores object model
  const acpPutRes = await jsonReq('/api/acp/model-ref-test-acp', 'PUT', {
    name: 'ModelRefTestAcp',
    command: process.execPath,
    args: ['-e', ''],
    cwd: data,
  });
  assert.equal(acpPutRes.status, 200);
  const createAcpRes = await jsonReq('/api/bots', 'POST', {
    name: 'AcpIgnoreModelBot',
    id: 'acp-ignore-model-bot',
    acpAgentId: 'model-ref-test-acp',
    model: { provider: 'nope', modelId: 'x' },
  });
  assert.equal(createAcpRes.status, 200);
  const createdAcp = (await createAcpRes.json()) as { acpAgentId?: string; model?: unknown };
  assert.equal(createdAcp.acpAgentId, 'model-ref-test-acp');
  assert.equal(createdAcp.model, undefined);

  // PATCH: valid catalog object updates and strips extra fields
  const patchValidRes = await jsonReq(`/api/bots/${createdValid.id}`, 'PATCH', {
    model: { provider: 'pi-test', modelId: 'test-reasoning', extraField: 'ignored' },
  });
  assert.equal(patchValidRes.status, 200);
  assert.deepEqual(platform.store.getBot(createdValid.id)?.model, {
    provider: 'pi-test',
    modelId: 'test-reasoning',
  });

  // PATCH: missing model objects return 400 and leave stored model and soul intact
  const originalSoul = platform.store.readSoul(createdValid.id);
  const readMemoryText = () => platform.memory.read('bot', platform.store.getBot(createdValid.id)!).text;
  const seedMemoryRes = await jsonReq(`/api/bots/${createdValid.id}`, 'PATCH', { memory: 'original memory' });
  assert.equal(seedMemoryRes.status, 200);
  const originalMemory = readMemoryText();
  assert.match(originalMemory, /original memory/);
  for (const tc of invalidCases) {
    const res = await jsonReq(`/api/bots/${createdValid.id}`, 'PATCH', {
      model: tc.model,
      soul: 'should-not-write',
      memory: 'should-not-write',
    });
    assert.equal(res.status, 400, `expected 400 for PATCH ${tc.label}`);
    const payload = (await res.json()) as { error: string };
    assert.match(payload.error, new RegExp(`模型「${tc.label}」不在已配置的模型目录里。可用模型：`));
    assert.deepEqual(platform.store.getBot(createdValid.id)?.model, {
      provider: 'pi-test',
      modelId: 'test-reasoning',
    });
    assert.equal(platform.store.readSoul(createdValid.id), originalSoul);
    assert.equal(readMemoryText(), originalMemory);
  }

  // Malformed objects (missing field, empty strings) are client errors on both routes and leave no trace
  const malformedModels = [{ provider: 'pi-test' }, { modelId: 'test-plain' }, { provider: '', modelId: '' }];
  for (const model of malformedModels) {
    const label = JSON.stringify(model);
    const created = await jsonReq('/api/bots', 'POST', { name: 'Malformed', id: 'malformed-model-bot', model });
    assert.equal(created.status, 400, `expected 400 for POST ${label}`);
    assert.equal(platform.store.getBot('malformed-model-bot'), undefined);
    const patched = await jsonReq(`/api/bots/${createdValid.id}`, 'PATCH', { model });
    assert.equal(patched.status, 400, `expected 400 for PATCH ${label}`);
    assert.deepEqual(platform.store.getBot(createdValid.id)?.model, {
      provider: 'pi-test',
      modelId: 'test-reasoning',
    });
  }

  // PATCH: unknown string keeps existing behavior (200, resolves to undefined)
  const patchUnknownStrRes = await jsonReq(`/api/bots/${createdValid.id}`, 'PATCH', { model: 'nope/x' });
  assert.equal(patchUnknownStrRes.status, 200);
  assert.equal(platform.store.getBot(createdValid.id)?.model, undefined);

  // PATCH: null and empty string still clear model
  const restoreForNull = await jsonReq(`/api/bots/${createdValid.id}`, 'PATCH', {
    model: { provider: 'pi-test', modelId: 'test-plain' },
  });
  assert.equal(restoreForNull.status, 200);
  const patchNullRes = await jsonReq(`/api/bots/${createdValid.id}`, 'PATCH', { model: null });
  assert.equal(patchNullRes.status, 200);
  assert.equal(platform.store.getBot(createdValid.id)?.model, undefined);

  const restoreForEmpty = await jsonReq(`/api/bots/${createdValid.id}`, 'PATCH', {
    model: { provider: 'pi-test', modelId: 'test-plain' },
  });
  assert.equal(restoreForEmpty.status, 200);
  const patchEmptyRes = await jsonReq(`/api/bots/${createdValid.id}`, 'PATCH', { model: '' });
  assert.equal(patchEmptyRes.status, 200);
  assert.equal(platform.store.getBot(createdValid.id)?.model, undefined);
});

test('POST /api/bots validates and persists string/object fallbackModel refs (#1215)', async () => {
  const getBotJson = async (id: string) => {
    const res = await app.request(`http://localhost/api/bots/${id}`);
    assert.equal(res.status, 200);
    return (await res.json()) as { id: string; name: string; fallbackModel?: unknown };
  };

  // POST: omitting fallbackModel keeps it absent
  const omitRes = await jsonReq('/api/bots', 'POST', { name: 'FbOmit', id: 'fb-omit-bot' });
  assert.equal(omitRes.status, 200);
  assert.equal((await getBotJson('fb-omit-bot')).fallbackModel, undefined);

  // POST: string fallbackModel is trimmed and persisted (including unknown strings, matching saveBot semantics)
  const postStrRes = await jsonReq('/api/bots', 'POST', {
    name: 'FbPostStr',
    id: 'fb-post-str-bot',
    fallbackModel: '  pi-test/test-reasoning  ',
  });
  assert.equal(postStrRes.status, 200);
  assert.equal((await getBotJson('fb-post-str-bot')).fallbackModel, 'pi-test/test-reasoning');

  const postUnknownStrRes = await jsonReq('/api/bots', 'POST', {
    name: 'FbPostUnknownStr',
    id: 'fb-post-unknown-str-bot',
    fallbackModel: 'nope/x',
  });
  assert.equal(postUnknownStrRes.status, 200);
  assert.equal((await getBotJson('fb-post-unknown-str-bot')).fallbackModel, 'nope/x');

  // POST: null / empty / whitespace strings leave fallbackModel unset
  for (const [idx, emptyVal] of ([null, '', '   '] as const).entries()) {
    const id = `fb-post-empty-${idx}`;
    const res = await jsonReq('/api/bots', 'POST', { name: `FbEmpty${idx}`, id, fallbackModel: emptyVal });
    assert.equal(res.status, 200);
    assert.equal((await getBotJson(id)).fallbackModel, undefined);
  }

  // POST: valid catalog object converts to provider/modelId and strips extra fields
  const postObjRes = await jsonReq('/api/bots', 'POST', {
    name: 'FbPostObj',
    id: 'fb-post-obj-bot',
    fallbackModel: { provider: 'pi-test', modelId: 'test-plain', extraField: 'ignored' },
  });
  assert.equal(postObjRes.status, 200);
  assert.equal((await getBotJson('fb-post-obj-bot')).fallbackModel, 'pi-test/test-plain');

  // POST: template creation also accepts valid object fallbackModel
  const postTplObjRes = await jsonReq('/api/bots', 'POST', {
    name: 'FbTplObj',
    id: 'fb-tpl-obj-bot',
    template: 'dev',
    fallbackModel: { provider: 'pi-test', modelId: 'test-reasoning' },
  });
  assert.equal(postTplObjRes.status, 200);
  assert.equal((await getBotJson('fb-tpl-obj-bot')).fallbackModel, 'pi-test/test-reasoning');

  // POST: invalid/missing object fallbackModel returns 400 and does not persist (plain & template)
  const invalidCases = [
    { id: 'fb-bad-both', fallbackModel: { provider: 'nope', modelId: 'x' }, label: 'nope/x' },
    { id: 'fb-bad-id', fallbackModel: { provider: 'pi-test', modelId: 'no-such-model' }, label: 'pi-test/no-such-model' },
    {
      id: 'fb-bad-provider',
      fallbackModel: { provider: 'wrong-provider', modelId: 'test-reasoning' },
      label: 'wrong-provider/test-reasoning',
    },
  ];
  for (const tc of invalidCases) {
    const res = await jsonReq('/api/bots', 'POST', { name: tc.id, id: tc.id, fallbackModel: tc.fallbackModel });
    assert.equal(res.status, 400, `expected 400 for POST fallbackModel ${tc.label}`);
    const payload = (await res.json()) as { error: string };
    assert.match(payload.error, new RegExp(`模型「${tc.label}」不在已配置的模型目录里。可用模型：`));
    assert.equal(platform.store.getBot(tc.id), undefined);
  }
  const badTplRes = await jsonReq('/api/bots', 'POST', {
    name: 'FbBadTpl',
    id: 'fb-bad-tpl-bot',
    template: 'dev',
    fallbackModel: { provider: 'nope', modelId: 'x' },
  });
  assert.equal(badTplRes.status, 400);
  assert.equal(platform.store.getBot('fb-bad-tpl-bot'), undefined);

  // Malformed objects / non-string scalars are rejected on POST without creating a bot
  for (const fallbackModel of [{ provider: 'pi-test' }, { modelId: 'test-reasoning' }, { provider: '', modelId: '' }, 123]) {
    const label = JSON.stringify(fallbackModel);
    const created = await jsonReq('/api/bots', 'POST', { name: 'FbBadShape', id: 'fb-bad-shape-bot', fallbackModel });
    assert.equal(created.status, 400, `expected 400 for POST fallbackModel ${label}`);
    assert.equal(platform.store.getBot('fb-bad-shape-bot'), undefined);
  }
});

test('PATCH /api/bots/:id validates and converts object fallbackModel refs without silently clearing (#1215)', async () => {
  const getBotJson = async (id: string) => {
    const res = await app.request(`http://localhost/api/bots/${id}`);
    assert.equal(res.status, 200);
    return (await res.json()) as { id: string; name: string; fallbackModel?: unknown };
  };

  // Seed fallbackModel as string, then update with valid object ref -> 200 and still set as string
  const botId = 'fb-patch-bot';
  const createRes = await jsonReq('/api/bots', 'POST', { name: 'FbPatch', id: botId });
  assert.equal(createRes.status, 200);
  const seedRes = await jsonReq(`/api/bots/${botId}`, 'PATCH', {
    fallbackModel: 'pi-test/test-reasoning',
    memory: 'original fallback memory',
  });
  assert.equal(seedRes.status, 200);
  assert.equal((await getBotJson(botId)).fallbackModel, 'pi-test/test-reasoning');

  const patchSameObjRes = await jsonReq(`/api/bots/${botId}`, 'PATCH', {
    fallbackModel: { provider: 'pi-test', modelId: 'test-reasoning', extraField: 'ignored' },
  });
  assert.equal(patchSameObjRes.status, 200);
  assert.equal(((await patchSameObjRes.json()) as { fallbackModel?: unknown }).fallbackModel, 'pi-test/test-reasoning');
  assert.equal((await getBotJson(botId)).fallbackModel, 'pi-test/test-reasoning');

  const patchOtherObjRes = await jsonReq(`/api/bots/${botId}`, 'PATCH', {
    fallbackModel: { provider: 'pi-test', modelId: 'test-plain' },
  });
  assert.equal(patchOtherObjRes.status, 200);
  assert.equal((await getBotJson(botId)).fallbackModel, 'pi-test/test-plain');

  // Restore to test-reasoning for rejection & preservation checks
  assert.equal(
    (await jsonReq(`/api/bots/${botId}`, 'PATCH', { fallbackModel: 'pi-test/test-reasoning' })).status,
    200,
  );
  const originalSoul = platform.store.readSoul(botId);
  const readMemoryText = () => platform.memory.read('bot', platform.store.getBot(botId)!).text;
  const originalMemory = readMemoryText();

  // Missing provider/model objects return 400 and leave fallbackModel, soul, and memory intact
  const invalidCases = [
    { fallbackModel: { provider: 'nope', modelId: 'x' }, label: 'nope/x' },
    { fallbackModel: { provider: 'pi-test', modelId: 'no-such-model' }, label: 'pi-test/no-such-model' },
    { fallbackModel: { provider: 'wrong-provider', modelId: 'test-reasoning' }, label: 'wrong-provider/test-reasoning' },
  ];
  for (const tc of invalidCases) {
    const res = await jsonReq(`/api/bots/${botId}`, 'PATCH', {
      fallbackModel: tc.fallbackModel,
      soul: 'should-not-write',
      memory: 'should-not-write',
    });
    assert.equal(res.status, 400, `expected 400 for PATCH fallbackModel ${tc.label}`);
    const payload = (await res.json()) as { error: string };
    assert.match(payload.error, new RegExp(`模型「${tc.label}」不在已配置的模型目录里。可用模型：`));
    assert.equal((await getBotJson(botId)).fallbackModel, 'pi-test/test-reasoning');
    assert.equal(platform.store.readSoul(botId), originalSoul);
    assert.equal(readMemoryText(), originalMemory);
  }

  // Malformed objects / non-string scalars are rejected without modifying state
  for (const fallbackModel of [{ provider: 'pi-test' }, { modelId: 'test-reasoning' }, { provider: '', modelId: '' }, 123]) {
    const label = JSON.stringify(fallbackModel);
    const patched = await jsonReq(`/api/bots/${botId}`, 'PATCH', { fallbackModel });
    assert.equal(patched.status, 400, `expected 400 for PATCH fallbackModel ${label}`);
    assert.equal((await getBotJson(botId)).fallbackModel, 'pi-test/test-reasoning');
  }

  // Omitting fallbackModel preserves it; string fallbackModel preserves trimming / existing string behavior
  const patchOtherFieldRes = await jsonReq(`/api/bots/${botId}`, 'PATCH', { name: 'FbPatchRenamed' });
  assert.equal(patchOtherFieldRes.status, 200);
  const afterRename = await getBotJson(botId);
  assert.equal(afterRename.name, 'FbPatchRenamed');
  assert.equal(afterRename.fallbackModel, 'pi-test/test-reasoning');

  const patchTrimmedStrRes = await jsonReq(`/api/bots/${botId}`, 'PATCH', {
    fallbackModel: '  pi-test/test-plain  ',
  });
  assert.equal(patchTrimmedStrRes.status, 200);
  assert.equal((await getBotJson(botId)).fallbackModel, 'pi-test/test-plain');

  const patchUnknownStrRes = await jsonReq(`/api/bots/${botId}`, 'PATCH', { fallbackModel: 'nope/x' });
  assert.equal(patchUnknownStrRes.status, 200);
  assert.equal((await getBotJson(botId)).fallbackModel, 'nope/x');

  // null, empty string, and whitespace string still clear fallbackModel
  for (const clearVal of [null, '', '   '] as const) {
    assert.equal(
      (await jsonReq(`/api/bots/${botId}`, 'PATCH', { fallbackModel: 'pi-test/test-reasoning' })).status,
      200,
    );
    const clearRes = await jsonReq(`/api/bots/${botId}`, 'PATCH', { fallbackModel: clearVal });
    assert.equal(clearRes.status, 200, `expected 200 for clearing with ${JSON.stringify(clearVal)}`);
    assert.equal((await getBotJson(botId)).fallbackModel, undefined);
  }
});

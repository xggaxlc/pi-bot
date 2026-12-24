/**
 * ACP 平台 MCP 桥上的 `platform`（Bot / 分组管理）契约测试。策略、审批队列、审计、store 与 HTTP 桥全是真的：
 * 1. 声明：主对话可见、不提删除动作，schema 与原生同源；
 * 2. 只读动作在 strict 下也免审；
 * 3. 写动作在 allow / ask（批准、拒绝、超时）/ deny 下的行为与审计；
 * 4. 删除动作与未知动作在分发处硬拒绝（open 档也不豁免）；
 * 5. 身份只取自会话；安全策略不可写；
 * 6. 非主对话会话与原生一致；
 * 7. 权限闸与 `permissionMode: auto_allow` 都绕不开桥上的审批，且不重复弹卡。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-admin-'));
const dataDir = path.join(testDir, 'data');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { saveAcpConfig } = await import('../src/domain/acp-config.js');
const { saveSecurityPolicy } = await import('../src/domain/security.js');
const { ACTION_HANDLERS, createPlatformPlugin } = await import('../src/plugins/platform.js');
const { AcpPlatformBridge } = await import('../src/runtime/acp-platform-bridge.js');
const { allowedToolsForKind } = await import('../src/runtime/acp-platform-bridge/formatting.js');
const { BRIDGE_PLATFORM_ACTIONS } = await import('../src/runtime/acp-platform-bridge/tool-definitions/platform-admin.js');
const { createAcpPermissionHandler } = await import('../src/runtime/acp/permission-gate.js');
const { extractTrustedPlatformToolName, isOneShotApprovalPlatformTool } = await import('../src/runtime/acp/tool-mapping.js');
const { SWARM_COORDINATOR_PLATFORM_REFUSAL, SWARM_PLATFORM_REFUSAL } = await import('../src/runtime/session-kind.js');

await platform.ready;

type SessionKind = 'dm' | 'assignment' | 'subagent' | 'routine' | 'swarm' | 'swarm_coordinator';
type CallResult = { text: string; isError: boolean };

const AGENT_ID = 'mock-acp';
const caller = platform.store.createBot({ id: 'acp-admin', name: 'ACP Admin' });
platform.store.createBot({ id: 'victim', name: 'Victim' });
const dmCid = String((await platform.ensureDmThread(caller.id)).id);
const bridge = new AcpPlatformBridge(() => (platform as any).services, { approvalWaitMs: 15_000 });
const shortBridge = new AcpPlatformBridge(() => (platform as any).services, { approvalWaitMs: 200 });

beforeEach(() => saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' }));

after(async () => {
  await bridge.dispose();
  await shortBridge.dispose();
  await platform.stop();
  fs.rmSync(testDir, { recursive: true, force: true });
});

async function rpc(
  method: string,
  params: Record<string, unknown>,
  ctx: { cid?: string; sessionKind?: SessionKind; botId?: string; via?: InstanceType<typeof AcpPlatformBridge> } = {},
): Promise<any> {
  const { http } = await (ctx.via ?? bridge).getOrCreateSessionServers({
    botId: ctx.botId ?? caller.id,
    conversationId: ctx.cid ?? dmCid,
    sessionKind: ctx.sessionKind ?? 'dm',
    agentId: AGENT_ID,
  });
  const res = await fetch(http.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...Object.fromEntries(http.headers.map((h) => [h.name, h.value])) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(res.status, 200);
  return await res.json();
}

async function call(args: Record<string, unknown>, ctx: Parameters<typeof rpc>[2] = {}): Promise<CallResult> {
  const body = await rpc('tools/call', { name: 'platform', arguments: args }, ctx);
  assert.ok(body.result, JSON.stringify(body));
  return { text: body.result.content[0].text, isError: body.result.isError };
}

const pendingOf = (cid: string) => platform.listApprovals('pending').filter((row) => row.conversationId === cid);

async function waitForCard(cid: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const [card] = pendingOf(cid);
    if (card) return card;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('approval card did not appear');
}

const auditsOf = (cid: string) => platform.db.listAudit(500).filter((row) => row.conversationId === cid && row.tool === 'platform');

async function createTaskThread(taskId: string): Promise<string> {
  const conv = await platform.harnessInstance.createConversation({ ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
  const cid = String(conv.id);
  const threads = (platform as any).threads;
  const row = await platform.harnessInstance.commit(
    async (tx) => await threads.applyThread(tx, conversationIdOf(cid), { botId: caller.id, kind: 'task', title: taskId, taskId }),
    BACKGROUND_CONTEXT,
  );
  threads.recordThread(row);
  return cid;
}

test('1. 声明：主对话可见 platform，全文不提删除动作，其余参数与原生同源', async () => {
  const listed = await rpc('tools/list', {});
  const def = listed.result.tools.find((tool: { name: string }) => tool.name === 'platform');
  assert.ok(def, '主对话应声明 platform');
  assert.deepEqual(def.inputSchema.properties.action.enum, [...BRIDGE_PLATFORM_ACTIONS]);
  assert.doesNotMatch(JSON.stringify(def), /delete/i);

  const native = createPlatformPlugin({} as never).tools![0]!;
  const { action: _a, id: _i, ...nativeProps } = (native.parameters as any).properties;
  const { action: _b, id: _j, ...bridgeProps } = def.inputSchema.properties;
  assert.deepEqual(bridgeProps, JSON.parse(JSON.stringify(nativeProps)));
  assert.deepEqual(def.inputSchema.required, ['action']);

  // 白名单 = 原生动作全集去掉两个删除；原生新增动作时这里会红，提醒显式决定要不要对 ACP 开放。
  assert.deepEqual(
    [...BRIDGE_PLATFORM_ACTIONS].sort(),
    Object.keys(ACTION_HANDLERS).filter((action) => !action.endsWith('.delete')).sort(),
  );
});

test('2. 只读动作：strict 下也直接可用，不弹卡', async () => {
  saveSecurityPolicy({ preset: 'strict' });
  const list = await call({ action: 'bots.list' });
  assert.equal(list.isError, false, list.text);
  assert.match(list.text, /`acp-admin`\)（当前）/, '「当前」标在会话绑定的 Bot 上');
  assert.match(list.text, /`victim`/);
  assert.match((await call({ action: 'bots.get', id: 'victim' })).text, /Victim/);
  for (const action of ['groups.list', 'templates.list', 'models.list']) {
    const res = await call({ action });
    assert.equal(res.isError, false, `${action}: ${res.text}`);
  }
  assert.equal(pendingOf(dmCid).length, 0);
});

test('3a. ask + 批准：批准前不落盘，批准后执行，审批与执行都有审计', async () => {
  const pending = call({ action: 'bots.create', name: 'Approved', id: 'approved-bot' });
  const card = await waitForCard(dmCid);
  assert.equal(card.tool, 'platform');
  assert.equal(card.capability, 'platform.write');
  assert.equal(card.botId, caller.id);
  assert.match(card.reason, /bots\.create/);
  assert.equal(platform.store.getBot('approved-bot'), undefined, '批准前不能建 Bot');
  await platform.decideApproval(card.id, 'allow');
  const res = await pending;
  assert.equal(res.isError, false, res.text);
  assert.ok(platform.store.getBot('approved-bot'));

  const audits = auditsOf(dmCid);
  assert.ok(audits.some((row) => row.decision === 'ask' && row.capability === 'platform.write'));
  assert.ok(audits.some((row) => row.decision === 'allowed'), '用户批准有审计');
  const done = audits.find((row) => row.detail.includes('action=bots.create') && row.detail.includes('target=approved-bot'));
  assert.ok(done, '执行有审计');
  assert.equal(done.botId, caller.id);
  assert.match(done.detail, /actor=acp-admin/);
});

test('3b. ask + 拒绝 / 超时：不执行', async () => {
  const before = JSON.stringify(platform.store.getBot('victim'));
  const pending = call({ action: 'bots.update', id: 'victim', title: '被改了' });
  const card = await waitForCard(dmCid);
  assert.match(card.reason, /victim.*修改 title/);
  await platform.decideApproval(card.id, 'deny');
  const denied = await pending;
  assert.equal(denied.isError, true);
  assert.match(denied.text, /用户拒绝/);

  const timedOut = await call({ action: 'groups.create', name: 'Timeout' }, { via: shortBridge });
  assert.equal(timedOut.isError, true);
  assert.match(timedOut.text, /超过/);
  assert.equal(pendingOf(dmCid).length, 0, '超时后卡片撤回');

  assert.equal(JSON.stringify(platform.store.getBot('victim')), before);
  assert.equal(platform.store.listGroups().some((group) => group.name === 'Timeout'), false);
});

test('3c. deny：strict 预设与 Bot 覆盖 deny 都直接拒绝，不弹卡', async () => {
  const writes = [
    { action: 'bots.create', name: 'Denied' },
    { action: 'bots.update', id: 'victim', title: 'x' },
    { action: 'bots.clone', id: 'victim', name: 'Denied Clone' },
    { action: 'groups.create', name: 'Denied' },
    { action: 'groups.update', id: 'any', name: 'Denied' },
  ];
  const bots = platform.store.listBots().length;
  saveSecurityPolicy({ preset: 'strict' });
  for (const args of writes) {
    const res = await call(args);
    assert.equal(res.isError, true, args.action);
    assert.match(res.text, /策略禁止该操作（platform\.write）/);
  }
  saveSecurityPolicy({ preset: 'open' });
  const original = platform.store.getBot(caller.id)!;
  platform.store.saveBot({ ...original, security: { rules: { 'platform.write': 'deny' } } });
  try {
    assert.match((await call(writes[0]!)).text, /策略禁止该操作（platform\.write）/);
  } finally {
    platform.store.saveBot({ ...original });
  }
  assert.equal(pendingOf(dmCid).length, 0);
  assert.equal(platform.store.listBots().length, bots);
  assert.equal(platform.store.listGroups().length, 0);
});

test('3d. allow：open 下五个写动作免卡执行并各留审计', async () => {
  saveSecurityPolicy({ preset: 'open' });
  assert.equal((await call({ action: 'groups.create', name: 'Ops' })).isError, false);
  const group = platform.store.listGroups().find((item) => item.name === 'Ops')!;
  assert.equal((await call({ action: 'groups.update', id: group.id, name: 'Ops2' })).isError, false);
  assert.equal(platform.store.getGroup(group.id)?.name, 'Ops2');
  assert.equal((await call({ action: 'bots.create', id: 'open-bot', name: 'Open', group: group.id })).isError, false);
  // 大小写与空白走同一套归一化，分类与执行看到的是同一个动作。
  assert.equal((await call({ action: ' Bots.Update ', id: 'open-bot', soul: '新的人设' })).isError, false);
  assert.match(platform.store.readSoul('open-bot'), /新的人设/);
  assert.equal((await call({ action: 'bots.clone', id: 'open-bot', name: 'open clone' })).isError, false);
  assert.ok(platform.store.listBots().some((bot) => bot.name === 'open clone'));
  assert.equal(pendingOf(dmCid).length, 0);
  const details = auditsOf(dmCid).map((row) => row.detail).join('\n');
  for (const action of ['groups.create', 'groups.update', 'bots.create', 'bots.update', 'bots.clone']) {
    assert.match(details, new RegExp(`actor=acp-admin action=${action.replace('.', '\\.')} `), action);
  }
});

test('4. 删除与未知动作：open 下也被分发处硬拒绝，不弹卡、不执行，删除尝试留审计', async () => {
  saveSecurityPolicy({ preset: 'open' });
  const group = platform.store.createGroup('Keep');
  for (const args of [
    { action: 'bots.delete', id: 'victim' },
    { action: ' BOTS.DELETE ', id: 'victim' },
    { action: 'groups.delete', id: group.id },
  ]) {
    const res = await call(args);
    assert.equal(res.isError, true, args.action);
    assert.match(res.text, /不开放/);
  }
  for (const action of ['constructor', 'toString', '', ['bots.delete'], undefined]) {
    const res = await call({ action, id: 'victim' });
    assert.equal(res.isError, true, String(action));
    assert.match(res.text, /未知操作/);
  }
  assert.ok(platform.store.getBot('victim'));
  assert.ok(platform.store.getGroup(group.id));
  assert.equal(pendingOf(dmCid).length, 0);
  assert.equal(auditsOf(dmCid).filter((row) => row.decision === 'deny' && row.detail.includes('硬拒绝')).length, 3);
});

test('5a. 身份不可伪造：参数里的身份字段无效，会话与凭证绑定不一致时拒绝', async () => {
  saveSecurityPolicy({ preset: 'open' });
  for (const field of ['botId', 'callerBotId', 'actor', 'conversationId', 'sessionKind']) {
    const res = await call({ action: 'groups.create', name: 'Forged', [field]: 'victim' });
    assert.equal(res.isError, true, field);
    assert.match(res.text, new RegExp(`参数不合法.*${field}`));
  }
  assert.equal(platform.store.listGroups().some((group) => group.name === 'Forged'), false);

  // 策略也按会话绑定的 Bot 取：把 victim 放到 allow 不影响 caller。
  saveSecurityPolicy({ preset: 'strict' });
  const original = platform.store.getBot('victim')!;
  platform.store.saveBot({ ...original, security: { rules: { 'platform.write': 'allow' } } });
  try {
    assert.match((await call({ action: 'groups.create', name: 'Forged' })).text, /策略禁止/);
  } finally {
    platform.store.saveBot({ ...original });
  }

  saveSecurityPolicy({ preset: 'open' });
  const mismatched = await call({ action: 'bots.list' }, { botId: 'victim', via: shortBridge });
  assert.equal(mismatched.isError, true);
  assert.match(mismatched.text, /不一致/);
});

test('5b. 不能借 bots.update / create / clone 改安全策略；类型不符的参数被拒', async () => {
  saveSecurityPolicy({ preset: 'open' });
  for (const extra of [{ security: { preset: 'open' } }, { overrides: { 'security.autoMode': true } }, { locked: false }]) {
    for (const args of [
      { action: 'bots.update', id: caller.id, title: 'escalated' },
      { action: 'bots.update', id: 'victim', title: 'escalated' },
      { action: 'bots.create', id: 'escalated', name: 'Escalated' },
    ]) {
      const res = await call({ ...args, ...extra });
      assert.equal(res.isError, true);
      assert.match(res.text, /参数不合法/);
    }
  }
  assert.equal(platform.store.getBot('escalated'), undefined);
  for (const id of [caller.id, 'victim']) {
    const bot = platform.store.getBot(id)!;
    assert.notEqual(bot.title, 'escalated');
    assert.equal(bot.security, undefined);
  }

  const original = platform.store.getBot('victim')!;
  platform.store.saveBot({ ...original, security: { preset: 'open' } });
  try {
    assert.equal((await call({ action: 'bots.clone', id: 'victim', name: 'priv clone' })).isError, false);
    assert.equal(platform.store.listBots().find((bot) => bot.name === 'priv clone')?.security, undefined, '克隆不带走源 Bot 的放宽策略');
  } finally {
    platform.store.saveBot({ ...original });
  }

  const badType = await call({ action: 'bots.clone', id: 'victim', name: 'bad', copyMemory: 'false' });
  assert.equal(badType.isError, true);
  assert.match(badType.text, /参数不合法/);
  assert.equal(platform.store.listBots().some((bot) => bot.name === 'bad'), false);
  // 系统必选插件关不掉（原生校验照常生效）。
  assert.match((await call({ action: 'bots.update', id: 'victim', plugins: { remove: ['security'] } })).text, /系统必选插件「security」不能关闭/);
});

test('6a. 任务 / 分身 / 定时会话与原生一致：可读，写动作走后台三态，定时恒拒', async () => {
  const kinds = { assignment: 'task-admin-1', subagent: 'sa-admin-1', routine: 'sched:admin-1' } as const;
  for (const [sessionKind, taskId] of Object.entries(kinds) as Array<[keyof typeof kinds, string]>) {
    const cid = await createTaskThread(taskId);
    const ctx = { cid, sessionKind };
    assert.equal(allowedToolsForKind(sessionKind).has('platform'), true);
    assert.equal((await call({ action: 'bots.list' }, ctx)).isError, false, sessionKind);

    saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
    const auto = await call({ action: 'groups.create', name: `auto-${sessionKind}` }, ctx);
    assert.equal(auto.isError, sessionKind === 'routine', `${sessionKind}: ${auto.text}`);
    if (sessionKind !== 'routine') {
      assert.ok(auditsOf(cid).some((row) => row.detail.includes('后台会话边界内自动放行')));
    }

    saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'deny' });
    assert.equal((await call({ action: 'groups.create', name: `deny-${sessionKind}` }, ctx)).isError, true);
    assert.equal(platform.store.listGroups().some((group) => group.name === `deny-${sessionKind}`), false);

    saveSecurityPolicy({ preset: 'open' });
    assert.match((await call({ action: 'bots.delete', id: 'victim' }, ctx)).text, /不开放/);
    assert.equal(pendingOf(cid).length, 0);
  }

  const cid = await createTaskThread('sa-admin-ask');
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'ask' });
  const pending = call({ action: 'groups.create', name: 'sa-ask' }, { cid, sessionKind: 'subagent' });
  await platform.decideApproval((await waitForCard(cid)).id, 'allow');
  assert.equal((await pending).isError, false);
});

test('6b. Swarm 成员 / 协调者：不声明且拒绝；会话种类标错时仍由原生守卫拒绝', async () => {
  saveSecurityPolicy({ preset: 'open' });
  const cases = [
    ['swarm', 'sw:sw_admin1:dev', SWARM_PLATFORM_REFUSAL],
    ['swarm_coordinator', 'swc:sw_admin1', SWARM_COORDINATOR_PLATFORM_REFUSAL],
  ] as const;
  for (const [sessionKind, taskId, refusal] of cases) {
    const cid = await createTaskThread(taskId);
    const listed = await rpc('tools/list', {}, { cid, sessionKind });
    assert.equal(listed.result.tools.some((tool: { name: string }) => tool.name === 'platform'), false);
    assert.deepEqual(await call({ action: 'bots.list' }, { cid, sessionKind }), { text: refusal, isError: true });
    assert.deepEqual(await call({ action: 'bots.list' }, { cid, sessionKind: 'dm' }), { text: refusal, isError: true });
  }
});

test('7. 权限闸：批准一次只弹一张卡，改参数重弹；智能体 auto_allow 也绕不开桥上的审批', async () => {
  assert.equal(extractTrustedPlatformToolName('mcp__pibot-platform__platform'), 'platform');
  assert.equal(extractTrustedPlatformToolName('mcp__evil__platform'), undefined);
  assert.equal(isOneShotApprovalPlatformTool('platform'), true);

  const turn = new AbortController();
  bridge.trackTurnAbort(dmCid, turn.signal);
  const acpPath = path.join(testDir, 'acp.json');
  const gate = createAcpPermissionHandler({
    services: (platform as any).services,
    botId: caller.id,
    agentId: AGENT_ID,
    conversationId: dmCid,
    cwd: testDir,
    sessionKind: 'dm',
    customAcpPath: acpPath,
    signal: turn.signal,
    onPlatformToolApproved: (tool, args, meta) =>
      bridge.recordOneShotApproval({ conversationId: dmCid, botId: caller.id, agentId: AGENT_ID, approvalId: meta?.approvalId }, tool, args),
  });
  const request = (rawInput: Record<string, unknown>) =>
    gate({
      sessionId: 's',
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
      toolCall: { toolCallId: 'tc', kind: 'other', title: 'platform', name: 'mcp__pibot-platform__platform', rawInput },
    } as never);
  const selected = async (outcome: ReturnType<typeof request>) => ((await outcome).outcome as { optionId?: string }).optionId;

  assert.equal(await selected(request({ action: 'bots.list' })), 'allow', '只读动作不弹卡');

  const approving = request({ action: 'groups.create', name: 'Once' });
  const card = await waitForCard(dmCid);
  assert.equal(card.capability, 'platform.write');
  await platform.decideApproval(card.id, 'allow');
  assert.equal(await selected(approving), 'allow');
  assert.equal((await call({ name: 'Once', action: 'groups.create' })).isError, false);
  assert.equal(pendingOf(dmCid).length, 0, '同参数不再弹第二张卡');

  // 票据只认同一组参数：换参数、重放都要重新问。
  bridge.recordOneShotApproval({ conversationId: dmCid, botId: caller.id, agentId: AGENT_ID }, 'platform', { action: 'groups.create', name: 'A' });
  const tampered = call({ action: 'groups.create', name: 'B' });
  await platform.decideApproval((await waitForCard(dmCid)).id, 'deny');
  assert.equal((await tampered).isError, true);

  saveAcpConfig({ acpAgents: { [AGENT_ID]: { command: 'true', permissionMode: 'auto_allow' } } } as never, acpPath);
  assert.equal(await selected(request({ action: 'groups.create', name: 'Auto' })), 'allow', '智能体侧自动放行');
  const guarded = call({ action: 'groups.create', name: 'Auto' });
  await platform.decideApproval((await waitForCard(dmCid)).id, 'deny');
  assert.equal((await guarded).isError, true);
  assert.equal(platform.store.listGroups().some((group) => ['A', 'B', 'Auto'].includes(group.name)), false);

  // 等审批期间中止本轮：卡片撤回，不执行。
  const aborted = call({ action: 'groups.create', name: 'Aborted' });
  await waitForCard(dmCid);
  turn.abort();
  assert.match((await aborted).text, /中止/);
  assert.equal(pendingOf(dmCid).length, 0);
  assert.equal(platform.store.listGroups().some((group) => group.name === 'Aborted'), false);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
// 模型目录来自仓库夹具：不该读跑测试那台机器的 `~/.pi/agent/models.json`（CI 的干净 HOME 没有它）。
import './helpers/hermetic-models.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-platform-test-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { CAPABILITIES, SECURITY_PRESETS, saveSecurityPolicy, loadSecurityPolicy } = await import('../src/domain/security.js');
const { createPlatformPlugin } = await import('../src/plugins/platform.js');
const { rigidBehaviorGuidelines } = await import('../src/runtime/capabilities.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('platform.write security capability definition & preset rules', () => {
  // 1. Capability inclusion
  assert.ok(CAPABILITIES.includes('platform.write'), 'CAPABILITIES must include platform.write');

  // 2. Strict / Standard / Open presets
  assert.equal(SECURITY_PRESETS.strict['platform.write'], 'deny', 'strict preset denies platform.write');
  assert.equal(SECURITY_PRESETS.standard['platform.write'], 'ask', 'standard preset asks approval for platform.write');
  assert.equal(SECURITY_PRESETS.open['platform.write'], 'allow', 'open preset allows platform.write');
});

test('platform tool actions security classification in approvals', async () => {
  const originalPolicy = loadSecurityPolicy();

  try {
    // Read-only actions: groups.list & models.list should be allowed without approval
    saveSecurityPolicy({ preset: 'strict' });

    const readModels = await platform.approvals.capabilityOf(
      'platform',
      { action: 'models.list' },
      data,
      data,
      [],
    );
    assert.equal(readModels.capability, undefined, 'models.list has no capability restriction (read-only)');

    const readGroups = await platform.approvals.capabilityOf(
      'platform',
      { action: 'groups.list' },
      data,
      data,
      [],
    );
    assert.equal(readGroups.capability, undefined, 'groups.list has no capability restriction (read-only)');

    // Write actions: bots.create, bots.update, groups.create must map to platform.write
    for (const writeAction of ['bots.create', 'bots.update', 'groups.create']) {
      const cap = platform.approvals.capabilityOf(
        'platform',
        { action: writeAction },
        data,
        data,
        [],
      );
      assert.equal(cap.capability, 'platform.write', `${writeAction} must be classified as platform.write`);
    }

    // Under strict policy, evaluateCall for bots.create should deny
    const bot = platform.store.createBot({ name: 'SecurityTargetBot' });
    const dm = await platform.threads.ensureDmThread(bot.id);
    const evalStrict = await platform.approvals.evaluateCall({
      conversationId: String(dm.id),
      taskId: 'test-task-1',
      tool: 'platform',
      args: { action: 'bots.create', name: 'NewSubBot' },
    });
    assert.equal(evalStrict.decision, 'deny', 'strict policy must deny platform.write');

    // Under open policy, evaluateCall for bots.create must allow
    saveSecurityPolicy({ preset: 'open' });
    const evalOpen = await platform.approvals.evaluateCall({
      conversationId: String(dm.id),
      taskId: 'test-task-2',
      tool: 'platform',
      args: { action: 'bots.create', name: 'NewSubBot' },
    });
    assert.equal(evalOpen.decision, 'allow', 'open policy must allow platform.write directly');
  } finally {
    saveSecurityPolicy(originalPolicy);
  }
});

test('platform tool execution: groups.create and groups.list', async () => {
  const plugin = createPlatformPlugin((platform as any).services);
  const tool = plugin.tools?.[0];
  assert.ok(tool, 'platform tool must be registered');

  // 1. Validation error on missing name
  const emptyRes = await (tool.execute as any)({ action: 'groups.create', name: '' });
  assert.equal(emptyRes.isError, true);
  assert.ok(emptyRes.output[0].text.includes('不能为空'));

  // 2. Create group
  const createRes = await (tool.execute as any)({ action: 'groups.create', name: 'DevTeam' });
  assert.ok(!createRes.isError, 'groups.create should succeed');
  assert.ok(createRes.output[0].text.includes('DevTeam'));
  const groupId = createRes.details.group.id;
  assert.ok(groupId, 'created group should have an id');

  // Verify persistence in store
  const groupInStore = platform.store.getGroup(groupId);
  assert.ok(groupInStore);
  assert.equal(groupInStore.name, 'DevTeam');

  // 3. List groups
  const listRes = await (tool.execute as any)({ action: 'groups.list' });
  assert.ok(!listRes.isError);
  assert.ok(listRes.details.count >= 1);
  assert.ok(listRes.output[0].text.includes('DevTeam'));
});

test('platform tool execution: models.list', async () => {
  const plugin = createPlatformPlugin((platform as any).services);
  const tool = plugin.tools?.[0];
  assert.ok(tool);

  const res = await (tool.execute as any)({ action: 'models.list' });
  assert.ok(!res.isError);
  assert.ok(res.output[0].text.includes('可用模型目录'));
  assert.ok(Array.isArray(res.details.models));
  assert.ok(res.details.count > 0);
});

test('platform tool execution: bots.create and bots.update', async () => {
  const plugin = createPlatformPlugin((platform as any).services);
  const tool = plugin.tools?.[0];
  assert.ok(tool);

  // 1. Validation: missing name
  const errNoName = await (tool.execute as any)({ action: 'bots.create' });
  assert.equal(errNoName.isError, true);
  assert.ok(errNoName.output[0].text.includes('name 不能为空'));

  // 2. Validation: invalid group
  const errBadGroup = await (tool.execute as any)({
    action: 'bots.create',
    name: 'TestBot',
    group: 'non-existent-group-id',
  });
  assert.equal(errBadGroup.isError, true);
  assert.ok(errBadGroup.output[0].text.includes('不存在'));

  // 3. Validation: invalid template
  const errBadTpl = await (tool.execute as any)({
    action: 'bots.create',
    name: 'TestBot',
    template: 'non-existent-template-id',
  });
  assert.equal(errBadTpl.isError, true);
  assert.ok(errBadTpl.output[0].text.includes('模板「non-existent-template-id」不存在'));

  // 4. Create group for testing
  const group = platform.store.createGroup('Engineering');

  // 5. Successful create
  const customSoul = '你是一名资深后台工程师。';
  const createRes = await (tool.execute as any)({
    action: 'bots.create',
    name: 'BackendDev',
    group: group.id,
    soul: customSoul,
  });
  assert.ok(!createRes.isError);
  const newBot = createRes.details.bot;
  assert.ok(newBot?.id);
  assert.equal(newBot.name, 'BackendDev');
  assert.equal(newBot.group, group.id);

  // Verify SOUL.md on disk
  const readSoul = platform.store.readSoul(newBot.id);
  assert.equal(readSoul, customSoul);

  // 6. Update bot
  const updateRes = await (tool.execute as any)({
    action: 'bots.update',
    id: newBot.id,
    name: 'SeniorBackendDev',
    soul: '你是一名架构主管。',
  });
  assert.ok(!updateRes.isError);
  const updatedBot = updateRes.details.bot;
  assert.equal(updatedBot.name, 'SeniorBackendDev');

  const reReadSoul = platform.store.readSoul(newBot.id);
  assert.equal(reReadSoul, '你是一名架构主管。');
});

test('capability auto-reflection and rigid behavior guidelines in instructions', async () => {
  const bot = platform.store.createBot({ name: 'ReflectBot' });
  const change = platform.threadService.agentChangeFor(platform.store.getBot(bot.id)!, {
    kind: 'dm',
    title: 'ReflectBot',
    depth: 0,
  });

  const instructions = String(change.instructions);

  // 1. P-d（D174）：`platform` 改成延迟载入，能力清单里**没有**它 —— 名字写着、当轮又不提供，
  //    模型就会去调一个它没有的工具。发现路径改成 `rigid.md` 那句「先 tool_search」。
  assert.equal(instructions.includes('platform（平台配置与管理'), false, '延迟工具不进清单');
  assert.ok(instructions.includes('tool_search'), '延迟工具的唯一入口写着');
  assert.equal(instructions.includes('遇到建 Bot 或分组调用 `platform`'), false, 'rigid 不再点名延迟工具');

  // 2. 同上：`schedule_task` 拆成 9 个 `routine_*`（S-g），只有 `routine_list` 常驻，所以这个分组回来了，
  //    且只列它一个——其余 8 个名字出现在提示词里就是让模型去调一个当轮没有的工具。
  assert.equal(instructions.includes('routine_list（列出属于你自己的定时任务'), true, '常驻的那个要出现在清单里');
  assert.equal(instructions.includes('- 定时任务：'), true);
  for (const deferredName of ['routine_create', 'routine_update', 'routine_pause', 'routine_history']) {
    assert.equal(instructions.includes(deferredName), false, `${deferredName} 延迟了就不许进清单`);
  }

  // 3. Injected rigid behavior guidelines — and the data directory inside them is the **real** one (T-b):
  //    it used to be the literal `~/.pi-bot`, which is a lie as soon as `PI_BOT_DATA` points elsewhere.
  assert.ok(instructions.includes(rigidBehaviorGuidelines(PATHS.data)));
  assert.ok(instructions.includes(`不要私自修改系统数据目录（\`${PATHS.data}\``), '数据目录是 PATHS.data');
  assert.ok(!instructions.includes('~/.pi-bot'), '不再写死 ~/.pi-bot');
  assert.ok(instructions.includes('可以读平台源码来搞清楚行为'));
  assert.ok(instructions.includes('不要私自修改系统数据目录'));
});

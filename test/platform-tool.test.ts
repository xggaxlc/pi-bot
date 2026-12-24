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
const { PATHS, botHome, botMemoryDir, botSkillsDir } = await import('../src/config.js');
const { saveAcpConfig } = await import('../src/domain/acp-config.js');
const { saveEnvironments } = await import('../src/domain/environments.js');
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
  const text: string = res.output[0].text;
  assert.ok(text.includes('可用模型目录'));
  assert.match(text, /\[思考等级:\s*[^\]]+\]/, 'models.list 文本输出应包含每个模型支持的思考等级');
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
  // D241：常驻分类清单中不直接提供延迟工具，但末尾提供延迟工具索引供模型发现
  const residentInstructions = instructions.includes('## 需要先') ? instructions.slice(0, instructions.indexOf('## 需要先')) : instructions;
  for (const deferredName of ['routine_create', 'routine_update', 'routine_pause', 'routine_history']) {
    assert.equal(residentInstructions.includes(deferredName), false, `${deferredName} 不进常驻能力分类清单`);
    assert.ok(instructions.includes(deferredName), `${deferredName} 在延迟工具索引中供模型发现（D241）`);
  }

  // 3. Injected rigid behavior guidelines — and the data directory inside them is the **real** one (T-b):
  //    it used to be the literal `~/.pi-bot`, which is a lie as soon as `PI_BOT_DATA` points elsewhere.
  assert.ok(instructions.includes(rigidBehaviorGuidelines(PATHS.data)));
  assert.ok(instructions.includes(`不要私自修改系统数据目录（\`${PATHS.data}\``), '数据目录是 PATHS.data');
  assert.ok(!instructions.includes('~/.pi-bot'), '不再写死 ~/.pi-bot');
  assert.ok(instructions.includes('可以读平台源码来搞清楚行为'));
  assert.ok(instructions.includes('不要私自修改系统数据目录'));
});

test('platform tool: 扩展读写动作的审批分类与原因展示', async () => {
  const originalPolicy = loadSecurityPolicy();
  try {
    saveSecurityPolicy({ preset: 'strict' });

    for (const readAction of [
      'bots.list',
      'bots.get',
      'groups.list',
      'models.list',
      'templates.list',
    ]) {
      const cap = platform.approvals.capabilityOf('platform', { action: readAction }, data, data, []);
      assert.equal(cap.capability, undefined, `${readAction} 是只读动作，不触发审批`);
    }

    for (const writeAction of [
      'bots.create',
      'bots.update',
      'bots.delete',
      'bots.clone',
      'groups.create',
      'groups.update',
      'groups.delete',
    ]) {
      const cap = platform.approvals.capabilityOf(
        'platform',
        { action: ` ${writeAction.toUpperCase()} `, id: 'target-1' },
        data,
        data,
        [],
      );
      assert.equal(cap.capability, 'platform.write', `${writeAction} 必须归类为 platform.write`);
    }

    const deleteCap = platform.approvals.capabilityOf(
      'platform',
      { action: 'bots.delete', id: 'victim-bot' },
      data,
      data,
      [],
    );
    assert.ok(deleteCap.reason.includes('victim-bot'));
    assert.ok(deleteCap.reason.includes('回收站'));

    // bots.update 审批 reason 必须列出变更的字段名，且不泄露具体敏感值
    const updateCap = platform.approvals.capabilityOf(
      'platform',
      { action: 'bots.update', id: 'target-bot', name: 'NewName', model: 'sensitive-model-name' },
      data,
      data,
      [],
    );
    assert.equal(updateCap.capability, 'platform.write');
    assert.ok(updateCap.reason.includes('target-bot'));
    assert.ok(updateCap.reason.includes('修改 name、model'));
    assert.equal(updateCap.reason.includes('sensitive-model-name'), false, '不得在 reason 中泄露具体模型名称');

    // 工作目录动作已下线：`workspaces.create` 不再是写动作（工具层已没有这个入口）。
    const wsCap = platform.approvals.capabilityOf(
      'platform',
      { action: 'workspaces.create', name: 'my-workspace', path: '/home/ubuntu/repo' },
      data,
      data,
      [],
    );
    assert.equal(wsCap.capability, undefined, 'workspaces.* 已下线，不该再被当成平台写操作');

    saveSecurityPolicy({ preset: 'standard' });
    const caller = platform.store.createBot({ name: 'ApprovalCaller' });
    const dm = await platform.threads.ensureDmThread(caller.id);
    const evalDelete = await platform.approvals.evaluateCall({
      conversationId: String(dm.id),
      taskId: 'test-delete-task',
      tool: 'platform',
      args: { action: 'bots.delete', id: 'victim-bot' },
    });
    assert.equal(evalDelete.decision, 'ask', 'standard 预设下 bots.delete 必须弹窗审批');
  } finally {
    saveSecurityPolicy(originalPolicy);
  }
});

test('platform tool: bots.list / bots.get / templates.list', async () => {
  const plugin = createPlatformPlugin((platform as any).services);
  const tool = plugin.tools?.[0];
  assert.ok(tool);

  const caller = platform.store.createBot({ name: 'ListCaller', title: '协调员' });
  const dm = await platform.threads.ensureDmThread(caller.id);

  const listRes = await (tool.execute as any)({ action: 'bots.list' }, { conversationId: dm.id });
  assert.ok(!listRes.isError);
  const selfEntry = listRes.details.bots.find((b: any) => b.id === caller.id);
  assert.ok(selfEntry, 'bots.list 必须包含当前 Bot 自身');
  assert.equal(selfEntry.isSelf, true);
  assert.equal('security' in selfEntry, false, '不暴露 security 字段');
  assert.equal('approvalMode' in selfEntry, false, '不暴露 approvalMode 字段');
  assert.equal('overrides' in selfEntry, false, '不暴露 overrides 字段');

  const getRes = await (tool.execute as any)({ action: 'bots.get', id: caller.id }, { conversationId: dm.id });
  assert.ok(!getRes.isError);
  assert.equal(getRes.details.bot.id, caller.id);
  assert.equal(getRes.details.bot.title, '协调员');
  assert.ok(typeof getRes.details.bot.soul === 'string');
  assert.equal('security' in getRes.details.bot, false);

  const getMissing = await (tool.execute as any)({ action: 'bots.get', id: 'no-such-bot' });
  assert.equal(getMissing.isError, true);

  const tplRes = await (tool.execute as any)({ action: 'templates.list' });
  assert.ok(!tplRes.isError);
  assert.ok(tplRes.details.count >= 1);

});

test('platform tool: workspaces.* 与 workspace 参数已不再暴露', async () => {
  const plugin = createPlatformPlugin((platform as any).services);
  const tool = plugin.tools?.[0];
  assert.ok(tool);

  // 1. 动作清单：两个工作目录动作都不在 handler 表里，调用直接报「未知操作」。
  for (const action of ['workspaces.list', 'workspaces.create']) {
    const res = await (tool.execute as any)({ action });
    assert.equal(res.isError, true, `${action} 不该还能用`);
    assert.match(res.output[0].text, /未知操作/);
    // 第一行会回显用户传的 action 名；要看的是后面的「可用 actions」清单。
    const [echo, ...actionLines] = res.output[0].text.split('\n');
    assert.match(echo, /未知操作/);
    assert.ok(
      !actionLines.join('\n').includes('workspaces.'),
      '可用动作清单里不该再列出工作目录动作',
    );
  }

  // 2. 参数表里没有 workspace / path / description（这些参数是给工作目录服务的）。
  const paramKeys = Object.keys((tool.parameters as any).properties ?? {});
  for (const key of ['workspace', 'path', 'description']) {
    assert.equal(paramKeys.includes(key), false, `平台工具不该再有 ${key} 参数`);
  }
  assert.equal(
    (tool.parameters as any).properties?.action?.description.includes('workspaces'),
    false,
    'action 描述里不该再提 workspaces.*',
  );

  // 3. bots.list / bots.get 的输出里也没有 workspace / workspaceName（只有 cwd）。
  const caller = platform.store.createBot({ name: 'NoWorkspaceCaller' });
  const dm = await platform.threads.ensureDmThread(caller.id);
  const list = await (tool.execute as any)({ action: 'bots.list' }, { conversationId: dm.id });
  const entry = list.details.bots.find((b: any) => b.id === caller.id);
  assert.equal('workspace' in entry, false);
  assert.equal('workspaceName' in entry, false);
  assert.equal(entry.cwd, botHome(caller.id), 'cwd 就是 Bot 自己的私有工作区');
});

test('platform tool: bots.create / bots.update 完整字段、清空与安全边界', async () => {
  const plugin = createPlatformPlugin((platform as any).services);
  const tool = plugin.tools?.[0];
  assert.ok(tool);

  const modelsRes = await (tool.execute as any)({ action: 'models.list' });
  const firstModel = modelsRes.details.models[0];
  const secondModel = modelsRes.details.models[1] ?? firstModel;
  const firstRef = `${firstModel.provider}/${firstModel.id}`;
  const secondRef = `${secondModel.provider}/${secondModel.id}`;

  saveEnvironments({
    'staging-box': {
      id: 'staging-box',
      name: 'Staging',
      host: '127.0.0.1',
      port: 2222,
      user: 'deploy',
      cwd: '/srv/staging',
      enabled: true,
    },
    'disabled-box': {
      id: 'disabled-box',
      name: 'Disabled',
      host: '127.0.0.1',
      port: 2222,
      user: 'deploy',
      cwd: '/srv/disabled',
      enabled: false,
    },
  });

  try {
    // 1. Create with extended fields
    const createRes = await (tool.execute as any)({
      action: 'bots.create',
      name: 'FullConfigBot',
      id: 'full-config-bot',
      title: '全能工程师',
      model: firstRef,
      fallbackModel: secondRef,
      thinkingLevel: 'high',
      // 已下线的字段：老调用方/老缓存还会发，工具必须忽略它，绝不能再把 Bot 挂到外部目录。
      workspace: 'bind-ws',
      defaultEnv: 'staging-box',
      maxDepth: 5,
      plugins: { add: ['codemode'], remove: ['web'] },
    });
    assert.ok(!createRes.isError, createRes.output[0]?.text);
    const created = platform.store.getBot('full-config-bot')!;
    assert.equal(created.title, '全能工程师');
    assert.deepEqual(created.model, { provider: firstModel.provider, modelId: firstModel.id });
    assert.equal(created.fallbackModel, secondRef);
    assert.equal(created.thinkingLevel, 'high');
    assert.equal(
      'workspace' in created,
      false,
      'Bot 配置里不再有 workspace 字段（工作区固定为它自己的私有目录）',
    );
    assert.equal(
      platform.store.resolveCwd(created),
      botHome(created.id),
      'cwd 是 Bot 自己的私有工作区，不是传进来的 workspace',
    );
    assert.equal(created.defaultEnv, 'staging-box');
    assert.equal(created.maxDepth, 5);
    assert.deepEqual(created.plugins, { add: ['codemode'], remove: ['web'] });

    // 2. Preserve security/overrides even if caller passes extra args
    platform.store.saveBot({
      ...created,
      security: { preset: 'strict', rules: { shell: 'deny' } },
      overrides: { 'runtime.maxTurns': 25 },
    });

    const updateRes = await (tool.execute as any)({
      action: 'bots.update',
      id: 'full-config-bot',
      title: '架构师',
      model: secondRef,
      thinkingLevel: 'medium',
      maxDepth: 2,
      pinned: true,
      // Attempt privilege escalation via extra unmapped fields
      security: { preset: 'open' },
    });
    assert.ok(!updateRes.isError, updateRes.output[0]?.text);
    const afterUpdate = platform.store.getBot('full-config-bot')!;
    assert.equal(afterUpdate.title, '架构师');
    assert.deepEqual(afterUpdate.model, { provider: secondModel.provider, modelId: secondModel.id });
    assert.equal(afterUpdate.thinkingLevel, 'medium');
    assert.equal(afterUpdate.maxDepth, 2);
    assert.equal(afterUpdate.pinned, true);
    // Security fields untouched
    assert.deepEqual(afterUpdate.security, { preset: 'strict', rules: { shell: 'deny' } });
    assert.deepEqual(afterUpdate.overrides, { 'runtime.maxTurns': 25 });

    // 3. Clear optional fields via empty string / 0 / local
    const clearRes = await (tool.execute as any)({
      action: 'bots.update',
      id: 'full-config-bot',
      title: '',
      model: '',
      fallbackModel: '',
      thinkingLevel: '',
      defaultEnv: 'local',
      maxDepth: 0,
      plugins: { add: [], remove: [] },
      pinned: false,
    });
    assert.ok(!clearRes.isError, clearRes.output[0]?.text);
    const cleared = platform.store.getBot('full-config-bot')!;
    assert.equal(cleared.title, '');
    assert.equal(cleared.model, undefined);
    assert.equal(cleared.fallbackModel, undefined);
    assert.equal(cleared.thinkingLevel, undefined);
    assert.equal('workspace' in cleared, false, '清空请求里带 workspace 也不会写回这个字段');
    assert.equal(cleared.defaultEnv, undefined);
    assert.equal(cleared.maxDepth, undefined);
    assert.equal(cleared.plugins, undefined);
    assert.equal(cleared.pinned, undefined);

    // 4. Validation errors
    const badModel = await (tool.execute as any)({
      action: 'bots.update',
      id: 'full-config-bot',
      model: 'nonexistent/model-x',
    });
    assert.equal(badModel.isError, true);

    const badThinking = await (tool.execute as any)({
      action: 'bots.update',
      id: 'full-config-bot',
      thinkingLevel: 'ultra',
    });
    assert.equal(badThinking.isError, true);

    const badEnv = await (tool.execute as any)({
      action: 'bots.update',
      id: 'full-config-bot',
      defaultEnv: 'disabled-box',
    });
    assert.equal(badEnv.isError, true);

    const badDepth = await (tool.execute as any)({
      action: 'bots.update',
      id: 'full-config-bot',
      maxDepth: 99,
    });
    assert.equal(badDepth.isError, true);

    const badAlwaysOnPlugin = await (tool.execute as any)({
      action: 'bots.update',
      id: 'full-config-bot',
      plugins: { remove: ['security'] },
    });
    assert.equal(badAlwaysOnPlugin.isError, true);
    assert.ok(badAlwaysOnPlugin.output[0].text.includes('不能关闭'));

    const emptyUpdate = await (tool.execute as any)({
      action: 'bots.update',
      id: 'full-config-bot',
    });
    assert.equal(emptyUpdate.isError, true);
  } finally {
    saveEnvironments({});
  }
});

test('platform tool: ACP 直连字段（创建 / 校验 / 更新 / 解绑 / 显示）', async () => {
  const plugin = createPlatformPlugin((platform as any).services);
  const tool = plugin.tools?.[0];
  assert.ok(tool);

  // 参数 schema：三个 ACP 字段都要暴露给模型
  const paramKeys = Object.keys((tool.parameters as any).properties ?? {});
  for (const key of ['acpAgentId', 'acpModel', 'acpThinkingLevel']) {
    assert.ok(paramKeys.includes(key), `platform 工具缺少 ${key} 参数`);
  }

  // acp.json 由真实文件承载：saveAcpConfig 会原子写入并显式 invalidate 模块级缓存。
  saveAcpConfig({
    acpAgents: {
      'helper-agent': {
        name: 'Helper',
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        enabled: true,
      },
      'helper-agent-b': {
        name: 'Helper B',
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        enabled: true,
      },
    },
  });

  // 探测缓存：模拟该 agent 已探测出两个模型，供 acpModel 校验使用。
  const probeCachePath = path.join(PATHS.data, 'acp-probe-cache.json');
  fs.writeFileSync(
    probeCachePath,
    JSON.stringify({
      version: 1,
      entries: {
        'helper-agent': {
          connected: true,
          authenticated: true,
          needsAuth: false,
          authMethods: [],
          supportsLogout: false,
          supportsLoadSession: true,
          supportsCloseSession: true,
          models: [
            { id: 'helper-fast', name: 'Helper Fast' },
            { id: 'helper-deep', name: 'Helper Deep' },
          ],
          thinkingLevels: [],
          lastCheckedAt: Date.now(),
        },
      },
    }),
  );

  // 1. bots.create 带 acpAgentId：落盘字段齐全，普通 model 被置空
  const createRes = await (tool.execute as any)({
    action: 'bots.create',
    name: 'AcpHelperBot',
    acpAgentId: 'helper-agent',
    acpModel: 'helper-fast',
    acpThinkingLevel: 'high',
    // 同时给普通 model：ACP Bot 不消耗平台模型额度，必须按 acpAgentId 优先置空。
    // 这里故意给一个不存在的模型：绑定了 ACP 就不该再去解析它。
    model: 'no-such-provider/no-such-model',
  });
  assert.ok(!createRes.isError, createRes.output[0]?.text);
  const createdId = createRes.details.bot.id;
  const created = platform.store.getBot(createdId)!;
  assert.equal(created.acpAgentId, 'helper-agent');
  assert.equal(created.acpModel, 'helper-fast');
  assert.equal(created.acpModelPin?.id, 'helper-fast', '创建时就记下名字');
  assert.equal(created.acpThinkingLevel, 'high');
  assert.equal(created.model, undefined, 'ACP Bot 不该带平台模型');

  // 磁盘上的 bot.yaml 同样如此（不只是内存 view）
  const yaml = fs.readFileSync(path.join(PATHS.bots, createdId, 'bot.yaml'), 'utf8');
  assert.match(yaml, /acpAgentId: helper-agent/);
  assert.match(yaml, /acpModel: helper-fast/);
  assert.match(yaml, /acpThinkingLevel: high/);
  assert.equal(/^model:/m.test(yaml), false, 'bot.yaml 里不该写普通 model');

  // 2. 不存在的 acpAgentId：报错并列出可用 id
  const badAgent = await (tool.execute as any)({
    action: 'bots.create',
    name: 'GhostAcpBot',
    acpAgentId: 'ghost-agent',
  });
  assert.equal(badAgent.isError, true);
  assert.ok(badAgent.output[0].text.includes('ghost-agent'));
  assert.ok(badAgent.output[0].text.includes('helper-agent'), '错误信息要列出可用 ACP 智能体');

  // 3. acpModel 不在探测列表：报错
  const badModel = await (tool.execute as any)({
    action: 'bots.create',
    name: 'BadAcpModelBot',
    acpAgentId: 'helper-agent',
    acpModel: 'not-in-probe',
  });
  assert.equal(badModel.isError, true);
  assert.ok(badModel.output[0].text.includes('not-in-probe'));
  assert.ok(badModel.output[0].text.includes('helper-fast'), '错误信息要列出可用模型');

  // 4. bots.update 改 acpModel（不传 acpAgentId，用当前绑定的 agent 校验）成功
  const changeModel = await (tool.execute as any)({
    action: 'bots.update',
    id: createdId,
    acpModel: 'helper-deep',
  });
  assert.ok(!changeModel.isError, changeModel.output[0]?.text);
  assert.equal(platform.store.getBot(createdId)!.acpModel, 'helper-deep');
  assert.equal(platform.store.getBot(createdId)!.acpModelPin?.id, 'helper-deep');

  // 4b. 用当前 acpAgentId 校验不合法的新模型：拒绝
  const badPatchModel = await (tool.execute as any)({
    action: 'bots.update',
    id: createdId,
    acpModel: 'also-not-in-probe',
  });
  assert.equal(badPatchModel.isError, true);
  assert.equal(platform.store.getBot(createdId)!.acpModel, 'helper-deep', '失败不得半写入');

  // 4c. 已选模型暂时不在列表里：改别的字段不受影响
  platform.store.saveBot({ ...platform.store.getBot(createdId)!, acpModel: 'vanished' });
  const keepVanished = await (tool.execute as any)({ action: 'bots.update', id: createdId, title: '换个标题' });
  assert.ok(!keepVanished.isError, keepVanished.output[0]?.text);
  await (tool.execute as any)({ action: 'bots.update', id: createdId, acpModel: 'helper-deep' });

  // 6. bots.get 输出包含 ACP 绑定三项
  const getRes = await (tool.execute as any)({ action: 'bots.get', id: createdId });
  assert.ok(!getRes.isError);
  const getText: string = getRes.output[0].text;
  assert.ok(getText.includes('ACP 直连'), 'bots.get 应显示 ACP 直连行');
  assert.ok(getText.includes('helper-agent'));
  assert.ok(getText.includes('helper-deep'));
  assert.ok(getText.includes('（模型 `helper-deep`，档位 `high`）'), 'ACP 绑定要同时显示模型与档位');
  assert.equal(getRes.details.bot.acpAgentId, 'helper-agent');
  assert.equal(getRes.details.bot.acpModel, 'helper-deep');
  assert.equal(getRes.details.bot.acpThinkingLevel, 'high');

  // 7. bots.list 的结构化摘要也带这三个字段
  const listRes = await (tool.execute as any)({ action: 'bots.list' });
  const listed = listRes.details.bots.find((b: any) => b.id === createdId);
  assert.equal(listed.acpAgentId, 'helper-agent');
  assert.equal(listed.acpModel, 'helper-deep');
  assert.equal(listed.acpThinkingLevel, 'high');

  // 4c. 改绑到另一个非空智能体（不传 acpModel / acpThinkingLevel）：旧绑定值必须级联清空，不能挂到新智能体名下。
  // 前置条件：createdId 此刻是 helper-agent + helper-deep / high（4a 成功）。helper-agent-b 的探测缓存为空，
  // 旧实现会因「无从判断」而把 helper-deep 静默放行到新智能体名下；这里正是要咬住该路径。
  assert.equal(platform.store.getBot(createdId)!.acpModel, 'helper-deep');
  assert.equal(platform.store.getBot(createdId)!.acpThinkingLevel, 'high');
  const rebind = await (tool.execute as any)({
    action: 'bots.update',
    id: createdId,
    acpAgentId: 'helper-agent-b',
  });
  assert.ok(!rebind.isError, rebind.output[0]?.text);
  const rebound = platform.store.getBot(createdId)!;
  assert.equal(rebound.acpAgentId, 'helper-agent-b');
  assert.equal(rebound.acpModel, undefined, '改绑不传模型时必须清掉上一只智能体的 acpModel');
  assert.equal(rebound.acpThinkingLevel, undefined, '改绑不传档位时必须清掉上一只智能体的 acpThinkingLevel');
  const yamlAfterRebind = fs.readFileSync(path.join(PATHS.bots, createdId, 'bot.yaml'), 'utf8');
  assert.match(yamlAfterRebind, /acpAgentId: helper-agent-b/);
  assert.equal(/^acp(Model|ThinkingLevel):/m.test(yamlAfterRebind), false, '改绑后 bot.yaml 里不该留旧智能体的 ACP 覆盖字段');
  assert.deepEqual(rebind.details.updatedFields?.sort(), ['acpAgentId', 'acpModel', 'acpThinkingLevel'].sort());

  // 4d. 改绑并同一次调用显式指定新模型 / 档位：级联清空必须发生在前，显式新值覆盖清空结果。
  const rebindWithOverrides = await (tool.execute as any)({
    action: 'bots.update',
    id: createdId,
    acpAgentId: 'helper-agent',
    acpModel: 'helper-fast',
    acpThinkingLevel: 'low',
  });
  assert.ok(!rebindWithOverrides.isError, rebindWithOverrides.output[0]?.text);
  const reboundWithOverrides = platform.store.getBot(createdId)!;
  assert.equal(reboundWithOverrides.acpAgentId, 'helper-agent');
  assert.equal(reboundWithOverrides.acpModel, 'helper-fast', '同一次改绑显式传入的新模型必须保留');
  assert.equal(reboundWithOverrides.acpThinkingLevel, 'low', '同一次改绑显式传入的新档位必须保留');

  // 5. 解绑：acpAgentId='' 必须级联清空 model / thinkingLevel，防孤儿配置
  // 解绑同一次调用里即使又带了 model / thinkingLevel，也必须全部清空（解绑优先）。
  const unbind = await (tool.execute as any)({
    action: 'bots.update',
    id: createdId,
    acpAgentId: '',
    acpModel: 'helper-fast',
    acpThinkingLevel: 'low',
  });
  assert.ok(!unbind.isError, unbind.output[0]?.text);
  const unbound = platform.store.getBot(createdId)!;
  assert.equal(unbound.acpAgentId, undefined, '解绑后 acpAgentId 应为空');
  assert.equal(unbound.acpModel, undefined, '解绑必须级联清掉 acpModel');
  assert.equal(unbound.acpThinkingLevel, undefined, '解绑必须级联清掉 acpThinkingLevel');
  const yamlAfterUnbind = fs.readFileSync(path.join(PATHS.bots, createdId, 'bot.yaml'), 'utf8');
  assert.equal(/^acp(Model|ThinkingLevel|AgentId):/m.test(yamlAfterUnbind), false, 'bot.yaml 里不该留孤儿 ACP 字段');
  assert.deepEqual(unbind.details.updatedFields?.sort(), ['acpAgentId', 'acpModel', 'acpThinkingLevel'].sort());
});

test('platform tool: bots.delete / bots.clone / groups.update / groups.delete', async () => {
  const plugin = createPlatformPlugin((platform as any).services);
  const tool = plugin.tools?.[0];
  assert.ok(tool);

  const actor = platform.store.createBot({ name: 'ActorAdmin' });
  const actorDm = await platform.threads.ensureDmThread(actor.id);

  // 1. Self-deletion must be refused
  const selfDel = await (tool.execute as any)(
    { action: 'bots.delete', id: actor.id },
    { conversationId: actorDm.id },
  );
  assert.equal(selfDel.isError, true);
  assert.ok(selfDel.output[0].text.includes('不能删除当前正在执行对话的智能体'));
  assert.ok(platform.store.getBot(actor.id), 'self must still exist');

  // 2. Clone bot
  const target = platform.store.createBot({ name: 'TargetForCloneAndDelete', soul: '原始灵魂' });
  const cloneRes = await (tool.execute as any)(
    { action: 'bots.clone', id: target.id, name: 'ClonedBot' },
    { conversationId: actorDm.id },
  );
  assert.ok(!cloneRes.isError, cloneRes.output[0]?.text);
  const clonedId = cloneRes.details.bot.id;
  assert.equal(platform.store.readSoul(clonedId), '原始灵魂');

  // 3. Create a scheduled task on target so we verify bots.delete cleans it up
  const schedRes = await platform.createScheduledTask({
    botId: target.id,
    title: 'CleanupCheck',
    prompt: 'check',
    kind: 'every',
    everyMs: 600_000,
    timezone: 'UTC',
    enabled: false,
  });
  assert.equal(schedRes.ok, true, schedRes.ok === false ? schedRes.message : '');
  assert.equal(platform.listScheduledTasks(target.id).length, 1);

  // 4. Delete target bot (moves to trash, cleans schedules)
  const delRes = await (tool.execute as any)(
    { action: 'bots.delete', id: target.id },
    { conversationId: actorDm.id },
  );
  assert.ok(!delRes.isError, delRes.output[0]?.text);
  assert.equal(delRes.details.deletedSchedules, 1);
  assert.equal(platform.store.getBot(target.id), undefined);
  assert.equal(platform.listScheduledTasks(target.id).length, 0);
  const trashEntries = fs.readdirSync(path.join(PATHS.data, 'trash')).filter((name) => name.startsWith(`${target.id}--`));
  assert.equal(trashEntries.length, 1, '被删 Bot 必须进回收站');

  // 5. Deleting missing bot errors
  const delMissing = await (tool.execute as any)(
    { action: 'bots.delete', id: target.id },
    { conversationId: actorDm.id },
  );
  assert.equal(delMissing.isError, true);
  assert.ok(delMissing.output[0].text.includes('未找到 ID 为'));

  // 6. Group update and delete
  const grpCreate = await (tool.execute as any)({ action: 'groups.create', name: 'OpsGroup' });
  const grpId = grpCreate.details.group.id;
  await (tool.execute as any)({ action: 'bots.update', id: clonedId, group: grpId });

  const grpUpdate = await (tool.execute as any)({
    action: 'groups.update',
    id: grpId,
    name: 'PlatformOps',
    pinned: true,
  });
  assert.ok(!grpUpdate.isError);
  assert.equal(grpUpdate.details.group.name, 'PlatformOps');
  assert.equal(grpUpdate.details.group.pinned, true);

  const grpDelete = await (tool.execute as any)({ action: 'groups.delete', id: grpId });
  assert.ok(!grpDelete.isError);
  assert.equal(grpDelete.details.kept, 1);
  assert.equal(platform.store.getBot(clonedId)?.group, null, '删分组不删 Bot，只转为未分组');
});

test('platform tool: template/clone 提权字段剥离、plugins 局部更新与 delete fail-closed', async () => {
  const plugin = createPlatformPlugin((platform as any).services);
  const tool = plugin.tools?.[0];
  assert.ok(tool);

  const actor = platform.store.createBot({ name: 'SecGuardActor' });
  const actorDm = await platform.threads.ensureDmThread(actor.id);

  // 1. bots.create 从带 security 的模板创建时必须剥离 security，且支持字段覆盖
  const tplSrc = platform.store.createBot({
    name: 'PrivilegedTemplateSource',
    soul: '模板灵魂',
    title: '默认头衔',
    plugins: { add: ['codemode'], remove: ['web'] },
  });
  platform.store.saveBot({
    ...tplSrc,
    security: { preset: 'open' },
  });
  const tplId = platform.store.saveAsTemplate(tplSrc.id, { id: 'sec-tpl-check', overwrite: true });

  const fromTplRes = await (tool.execute as any)({
    action: 'bots.create',
    name: 'FromPrivilegedTemplate',
    template: tplId,
    title: '覆盖头衔',
  });
  assert.ok(!fromTplRes.isError, fromTplRes.output[0]?.text);
  const fromTpl = platform.store.getBot(fromTplRes.details.bot.id)!;
  assert.equal(fromTpl.title, '覆盖头衔');
  assert.equal(platform.store.readSoul(fromTpl.id), '模板灵魂');
  assert.equal(fromTpl.security, undefined, '通过 platform tool 从模板创建不得继承 template.security');
  const fromTplYaml = fs.readFileSync(path.join(PATHS.bots, fromTpl.id, 'bot.yaml'), 'utf8');
  assert.equal(/^security:/m.test(fromTplYaml), false, '通过 platform tool 从模板创建不得把 security 写进 bot.yaml');

  // 2. bots.create 非法模板名必须优雅返回 isError: true，不抛未捕获异常
  const badTplRes = await (tool.execute as any)({
    action: 'bots.create',
    name: 'BadTplTestBot',
    template: 'Bad_Template',
  });
  assert.equal(badTplRes.isError, true);
  assert.ok(badTplRes.output[0].text.includes('创建 Bot 失败'));

  // 3. bots.clone 必须剥离 security/overrides/pinned/hidden，同时支持复制 memory 与 skills
  const privSrc = platform.store.createBot({ name: 'PrivCloneSrc', soul: '特权灵魂' });
  platform.store.saveBot({
    ...privSrc,
    security: { preset: 'open', rules: { shell: 'allow' } },
    overrides: { 'runtime.maxTurns': 40 },
    pinned: true,
    hidden: true,
  });
  const srcMemDir = botMemoryDir(privSrc.id);
  fs.mkdirSync(srcMemDir, { recursive: true });
  const srcMemPath = path.join(srcMemDir, 'MEMORY.md');
  fs.writeFileSync(srcMemPath, '# 克隆记忆\n必须保留。\n', 'utf8');
  const srcSkillDir = path.join(botSkillsDir(privSrc.id), 'clone-skill');
  fs.mkdirSync(srcSkillDir, { recursive: true });
  fs.writeFileSync(path.join(srcSkillDir, 'SKILL.md'), '---\nname: clone-skill\ndescription: test\n---\n', 'utf8');

  const clonePrivRes = await (tool.execute as any)(
    {
      action: 'bots.clone',
      id: privSrc.id,
      name: 'SanitizedClone',
      copyMemory: true,
      copySkills: true,
    },
    { conversationId: actorDm.id },
  );
  assert.ok(!clonePrivRes.isError, clonePrivRes.output[0]?.text);
  const clonedPriv = platform.store.getBot(clonePrivRes.details.bot.id)!;
  assert.equal(clonedPriv.security, undefined, 'clone 不得复制 security');
  assert.equal(clonedPriv.overrides, undefined, 'clone 不得复制 overrides');
  assert.equal(clonedPriv.pinned, undefined, 'clone 不得复制 pinned');
  assert.equal(clonedPriv.hidden, undefined, 'clone 不得复制 hidden');
  assert.ok(
    fs.readFileSync(path.join(botMemoryDir(clonedPriv.id), 'MEMORY.md'), 'utf8').includes('克隆记忆'),
    'copyMemory: true 应复制 MEMORY.md',
  );
  assert.ok(
    fs.existsSync(path.join(botSkillsDir(clonedPriv.id), 'clone-skill', 'SKILL.md')),
    'copySkills: true 应复制技能目录',
  );

  // 4. bots.update 局部更新 plugins（只传 add 时保留既有 remove），并拒绝交集与未配置模型
  const patchAddOnly = await (tool.execute as any)({
    action: 'bots.update',
    id: fromTpl.id,
    plugins: { add: ['codemode'] },
  });
  assert.ok(!patchAddOnly.isError, patchAddOnly.output[0]?.text);
  assert.deepEqual(platform.store.getBot(fromTpl.id)?.plugins, { add: ['codemode'], remove: ['web'] });

  const overlapPlugins = await (tool.execute as any)({
    action: 'bots.update',
    id: fromTpl.id,
    plugins: { add: ['web'], remove: ['web'] },
  });
  assert.equal(overlapPlugins.isError, true);
  assert.ok(overlapPlugins.output[0].text.includes('不能同时出现在'));

  // 内置目录里有但当前环境未配置（listModels 不含）的供应商模型必须被拒绝
  const unconfiguredModel = await (tool.execute as any)({
    action: 'bots.update',
    id: fromTpl.id,
    model: 'google/gemini-2.5-pro',
  });
  assert.equal(unconfiguredModel.isError, true);
  assert.ok(unconfiguredModel.output[0].text.includes('未找到已配置的模型'));

  // 5. bots.delete 传入无法解析归属的 conversationId 时 fail-closed
  const victim = platform.store.createBot({ name: 'VictimShouldStay' });
  const unresolvableDel = await (tool.execute as any)(
    { action: 'bots.delete', id: victim.id },
    { conversationId: '999999999' },
  );
  assert.equal(unresolvableDel.isError, true);
  assert.ok(unresolvableDel.output[0].text.includes('无法确认当前对话所属智能体'));
  assert.ok(unresolvableDel.output[0].text.includes('可在界面中直接删除，或让其他智能体执行'));
  assert.ok(platform.store.getBot(victim.id), 'fail-closed 不得删除目标');

  // 5b. bots.delete 未传入 conversationId（例如定时任务/后台上下文）时同样 fail-closed
  const noConvDel = await (tool.execute as any)({ action: 'bots.delete', id: victim.id });
  assert.equal(noConvDel.isError, true);
  assert.ok(noConvDel.output[0].text.includes('无法确认当前对话所属智能体'));
  assert.ok(platform.store.getBot(victim.id), '无 conversationId 上下文不得删除目标');

  // 6. bots.delete 从 target 自己的分身会话发起自删时也必须被拒绝
  const victimDm = await platform.threads.ensureDmThread(victim.id);
  const spawned = await platform.work.spawnSubagent({
    conversationId: victimDm.id,
    spec: 'SELF-DEL 检查子会话自删拦截',
    title: '自删检查分身',
  });
  assert.equal(spawned.ok, true, spawned.message);
  let subConversationId: string | null | undefined;
  for (let i = 0; i < 50; i++) {
    subConversationId = platform.db.getSubagent(spawned.runId!)?.subagentConversationId;
    if (subConversationId) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(subConversationId, '分身会话必须已创建');

  const subSelfDel = await (tool.execute as any)(
    { action: 'bots.delete', id: victim.id },
    { conversationId: subConversationId },
  );
  assert.equal(subSelfDel.isError, true);
  assert.ok(subSelfDel.output[0].text.includes('不能删除当前正在执行对话的智能体'));
  assert.ok(platform.store.getBot(victim.id), '子会话自删必须被拦截');

  await platform.work.cancelSubagent({ runId: spawned.runId!, fromBotId: victim.id, reason: '测试结束' });
});

test('platform tool: bots.delete / bots.update 等破坏性操作执行成功后落 audit（不管审批是否跳过）', async () => {
  const plugin = createPlatformPlugin((platform as any).services);
  const tool = plugin.tools?.[0];
  assert.ok(tool);

  const adminBot = platform.store.createBot({ name: 'AdminAuditCaller' });
  const adminDm = await platform.threads.ensureDmThread(adminBot.id);

  const victimBot = platform.store.createBot({ name: 'VictimForAudit' });

  // 1. 测试 bots.update 成功后落 audit
  const updateRes = await (tool.execute as any)(
    { action: 'bots.update', id: victimBot.id, title: '新职位', soul: '更新的人设' },
    { conversationId: adminDm.id },
  );
  assert.ok(!updateRes.isError, updateRes.output[0]?.text);

  const auditsAfterUpdate = platform.db.listAudit(10);
  const updateAudit = auditsAfterUpdate.find(
    (a: any) => a.tool === 'platform' && a.detail.includes('action=bots.update') && a.detail.includes(`target=${victimBot.id}`),
  );
  assert.ok(updateAudit, 'bots.update 执行成功后必须落 audit');
  assert.equal(updateAudit.botId, adminBot.id);
  assert.equal(updateAudit.decision, 'allow');
  assert.ok(updateAudit.detail.includes(`actor=${adminBot.id}`));
  assert.ok(updateAudit.detail.includes('result=success'));
  assert.ok(updateAudit.detail.includes('updatedFields=title,soul'));

  // 2. 测试 bots.delete 成功后落 audit
  const deleteRes = await (tool.execute as any)(
    { action: 'bots.delete', id: victimBot.id },
    { conversationId: adminDm.id },
  );
  assert.ok(!deleteRes.isError, deleteRes.output[0]?.text);

  const auditsAfterDelete = platform.db.listAudit(10);
  const deleteAudit = auditsAfterDelete.find(
    (a: any) => a.tool === 'platform' && a.detail.includes('action=bots.delete') && a.detail.includes(`target=${victimBot.id}`),
  );
  assert.ok(deleteAudit, 'bots.delete 执行成功后必须落 audit');
  assert.equal(deleteAudit.botId, adminBot.id);
  assert.equal(deleteAudit.decision, 'allow');
  assert.ok(deleteAudit.detail.includes(`actor=${adminBot.id}`));
  assert.ok(deleteAudit.detail.includes('result=success'));
});

test('platform tool: defaultEnv 废弃文案与克隆不继承 defaultEnv', async () => {
  const plugin = createPlatformPlugin((platform as any).services);
  const tool = plugin.tools?.[0];
  assert.ok(tool);

  const actor = platform.store.createBot({ name: 'DefaultEnvCloneActor' });
  const actorDm = await platform.threads.ensureDmThread(actor.id);

  const localBot = platform.store.createBot({ name: 'LocalDefaultBot' });
  const remoteSrcBase = platform.store.createBot({ name: 'LegacyRemoteEnvBot' });
  const remoteSrc = platform.store.saveBot({ ...remoteSrcBase, defaultEnv: 'legacy-remote' });
  assert.equal(remoteSrc.defaultEnv, 'legacy-remote');

  // 1. DomainStore.cloneBot 不继承源 Bot 的 defaultEnv（内存与 bot.yaml 均为空）
  const storeCloned = platform.store.cloneBot(remoteSrc.id, { name: 'StoreClonedFromRemote' });
  assert.equal(storeCloned.defaultEnv, undefined, 'store.cloneBot 返回值不得继承 defaultEnv');
  assert.equal(platform.store.getBot(storeCloned.id)?.defaultEnv, undefined, '重新读取后 defaultEnv 必须为空');
  const storeClonedYaml = fs.readFileSync(path.join(PATHS.bots, storeCloned.id, 'bot.yaml'), 'utf8');
  assert.equal(/^defaultEnv:/m.test(storeClonedYaml), false, 'store.cloneBot 写出的 bot.yaml 不得包含 defaultEnv');
  assert.equal(platform.store.getBot(remoteSrc.id)?.defaultEnv, 'legacy-remote', '源 Bot 的 defaultEnv 保持不变');

  // 2. platform tool bots.clone 不继承 defaultEnv，并在回执中明确说明默认本机
  const toolCloneRes = await (tool.execute as any)(
    { action: 'bots.clone', id: remoteSrc.id, name: 'ToolClonedFromRemote' },
    { conversationId: actorDm.id },
  );
  assert.ok(!toolCloneRes.isError, toolCloneRes.output[0]?.text);
  const toolClonedId = toolCloneRes.details.bot.id;
  assert.equal(toolCloneRes.details.bot.defaultEnv, null, 'bots.clone 返回摘要里 defaultEnv 应为 null');
  assert.equal(platform.store.getBot(toolClonedId)?.defaultEnv, undefined, 'bots.clone 后 store 中 defaultEnv 必须为空');
  const toolClonedYaml = fs.readFileSync(path.join(PATHS.bots, toolClonedId, 'bot.yaml'), 'utf8');
  assert.equal(/^defaultEnv:/m.test(toolClonedYaml), false, 'bots.clone 写出的 bot.yaml 不得包含 defaultEnv');
  const cloneText: string = toolCloneRes.output[0].text;
  assert.ok(cloneText.includes('local（本机）'), '克隆回执应说明新 Bot 默认本机');
  assert.ok(cloneText.includes('不继承源 Bot 的 `defaultEnv`'), '克隆回执应说明不继承源 Bot 的 defaultEnv');

  // 3. bots.list / bots.get 文案：废弃提示挂在字段名上，不能让「本机」看起来被废弃
  const listRes = await (tool.execute as any)({ action: 'bots.list' }, { conversationId: actorDm.id });
  assert.ok(!listRes.isError);
  const listText: string = listRes.output[0].text;
  assert.equal(listText.includes('本机（即将废弃'), false, 'bots.list 不能把「即将废弃」挂在「本机」后面');
  assert.equal(listText.includes('创建时不要设置'), false, 'bots.list 不应出现「创建时不要设置」');
  const localListLine = listText.split('\n').find((line) => line.includes(`\`${localBot.id}\``)) ?? '';
  assert.ok(
    localListLine.includes('默认运行环境（defaultEnv 即将废弃，不要主动设置）：本机'),
    `bots.list 本机行格式不符合预期: ${localListLine}`,
  );
  const remoteListLine = listText.split('\n').find((line) => line.includes(`\`${remoteSrc.id}\``)) ?? '';
  assert.ok(
    remoteListLine.includes('默认运行环境（defaultEnv 即将废弃，不要主动设置）：`legacy-remote`'),
    `bots.list 远程环境行格式不符合预期: ${remoteListLine}`,
  );

  const getLocalRes = await (tool.execute as any)({ action: 'bots.get', id: localBot.id });
  assert.ok(!getLocalRes.isError);
  const getLocalText: string = getLocalRes.output[0].text;
  assert.equal(getLocalText.includes('local（本机）（即将废弃'), false, 'bots.get 不能把「即将废弃」挂在「local（本机）」后面');
  assert.equal(getLocalText.includes('创建时不要设置'), false, 'bots.get 查看已有 Bot 不应写「创建时不要设置」');
  assert.ok(
    getLocalText.includes(
      '- 默认运行环境（defaultEnv 即将废弃，不要主动设置；只有用户明确要求清除时才传空串或 local）：local（本机）',
    ),
    `bots.get 本机展示不符合预期: ${getLocalText}`,
  );

  const getRemoteRes = await (tool.execute as any)({ action: 'bots.get', id: remoteSrc.id });
  assert.ok(!getRemoteRes.isError);
  assert.ok(
    getRemoteRes.output[0].text.includes(
      '- 默认运行环境（defaultEnv 即将废弃，不要主动设置；只有用户明确要求清除时才传空串或 local）：`legacy-remote`',
    ),
  );

  // 4. 未知 action 帮助文本与 bots.update 空更新提示都要保留废弃说明与清除例外
  const unknownRes = await (tool.execute as any)({ action: 'bots.unknown' });
  assert.equal(unknownRes.isError, true);
  const helpLines = (unknownRes.output[0].text as string).split('\n');
  const createHelp = helpLines.find((line) => line.includes('`bots.create`')) ?? '';
  const updateHelp = helpLines.find((line) => line.includes('`bots.update`')) ?? '';
  for (const [label, line] of [
    ['bots.create', createHelp],
    ['bots.update', updateHelp],
  ] as const) {
    assert.ok(
      line.includes('defaultEnv?（即将废弃，不要传，缺省即本机；只有用户明确要求清除已有值时，才传空串或 local）'),
      `${label} 帮助文本缺少完整的 defaultEnv 废弃与例外说明: ${line}`,
    );
  }

  const emptyUpdateRes = await (tool.execute as any)({ action: 'bots.update', id: localBot.id });
  assert.equal(emptyUpdateRes.isError, true);
  assert.ok(
    emptyUpdateRes.output[0].text.includes(
      'defaultEnv（即将废弃，不要主动传；只有用户明确要求清除已有值时才传空串或 local）',
    ),
    `bots.update 空更新错误提示应标注 defaultEnv 废弃与清除例外: ${emptyUpdateRes.output[0].text}`,
  );
});

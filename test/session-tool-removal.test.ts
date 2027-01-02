import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALL_KINDS,
  BASELINE_DM_OFFERED,
  EXT_TOOLS,
  EXPECTED_REMOVE,
  agentOf,
  botConfig,
  ctx,
  discoveryCatalog,
  discover,
  expectedRemoveFor,
  fixtureOf,
  namesOf,
  platform,
  runTool,
  threadIdentityOf,
  AgentDoc,
  AppSkills,
  conversationIdOf,
} from './helpers/session-tool-removal.js';

test('六类会话实际工具表：DM 与基线完全一致，非 DM 精确移除必拒工具且保留必须保留的工具', async () => {
  const dmAgent = await agentOf((await fixtureOf('dm')).cid);
  const dmOffered = namesOf(dmAgent.tools);
  assert.deepEqual(dmOffered, BASELINE_DM_OFFERED, '主对话 offered 工具表与基线 25 个工具逐字一致');

  const dmDoc = await platform.harnessInstance.snapshot(AgentDoc, conversationIdOf((await fixtureOf('dm')).cid), ctx);
  assert.equal(dmDoc?.tools, undefined, 'DM 的 AgentDoc.tools 不设置');

  for (const kind of ALL_KINDS) {
    const { cid } = await fixtureOf(kind);
    const agent = await agentOf(cid);
    const offered = new Set(namesOf(agent.tools));
    const deferred = new Set(namesOf(agent.deferred));
    const callable = new Set(namesOf(agent.callable));

    for (const name of expectedRemoveFor(kind)) {
      assert.equal(offered.has(name), false, `${kind}: ${name} 不应在 offered tools`);
      assert.equal(deferred.has(name), false, `${kind}: ${name} 不应在 tool_search 延迟候选`);
      assert.equal(callable.has(name), false, `${kind}: ${name} 不应在 codemode callable`);
    }

    // 未移除的基线常驻工具必须仍在 offered；callable 排除 tool_search（它 callers=['model']）。
    for (const name of BASELINE_DM_OFFERED) {
      if (expectedRemoveFor(kind).includes(name)) continue;
      assert.ok(offered.has(name), `${kind}: 未移除的常驻工具 ${name} 必须仍在 offered`);
      if (name !== 'tool_search') {
        assert.ok(callable.has(name), `${kind}: 未移除的常驻工具 ${name} 必须仍在 callable`);
      }
    }

    if (kind === 'task' || kind === 'subagent') {
      assert.ok(offered.has('report_to_user'), `${kind}: report_to_user 必须在工具表`);
      assert.equal(offered.has('request_secret'), true, `${kind}: request_secret 未从工具表移除`);
      for (const name of ['swarm', 'swarm_post', 'swarm_read', 'swarm_status']) {
        // 非 DM 本来就不挂 swarm 管理扩展（extensionsForThread 过滤掉），此处仍明确断言不在工具表
        assert.equal(offered.has(name), false, `${kind}: ${name} 不在工具表`);
      }
    }
    if (kind === 'swc') {
      assert.ok(offered.has('report_to_user'), 'swc: report_to_user 必须在工具表（挂决定卡）');
      for (const name of ['swarm', 'swarm_post', 'swarm_read']) {
        assert.ok(offered.has(name), `swc: ${name} 由协调者扩展常驻提供`);
        assert.ok(callable.has(name), `swc: ${name} 在 callable 中`);
      }
      assert.equal(offered.has('swarm_status'), false, 'swc: 协调者扩展不提供 swarm_status（与基线一致）');
    }
    if (kind === 'sw') {
      assert.equal(offered.has('report_to_user'), false, 'sw: report_to_user 在 omit 且非 hideOnly，必须移除');
      for (const name of ['swarm', 'swarm_post', 'swarm_read', 'swarm_status']) {
        assert.ok(offered.has(name), `sw: ${name} 由成员扩展常驻提供`);
        assert.ok(callable.has(name), `sw: ${name} 在 callable 中`);
      }
    }
    if (kind === 'routine') {
      assert.equal(offered.has('report_to_user'), false, 'routine: report_to_user 移除');
      for (const name of EXT_TOOLS) {
        assert.ok(deferred.has(name), `routine: ${name} 只隐藏不移除，必须在 tool_search 候选里`);
        assert.ok(callable.has(name), `routine: ${name} 保留在 callable（受原守卫约束）`);
        assert.equal(offered.has(name), false, `routine: ${name} 延迟工具未搜索前不在 offered`);
      }
      assert.ok(offered.has('routine_complete'), 'routine: routine_complete 保留');
      assert.ok(offered.has('routine_list'), 'routine: routine_list 保留');
    }
  }
});

test('hideOnly 与移除名单来自 omit 减去 hideOnly；所有会话 omit 内容原样不变', async () => {
  const cap = await import('../src/runtime/capabilities.js');
  const { SWARM_COORDINATOR_BLOCKED_TOOLS } = await import('../src/runtime/session-kind.js');
  assert.deepEqual(
    [...(cap.ROUTINE_SESSION_CAPABILITY_VIEW.omit ?? [])].sort(),
    [...EXPECTED_REMOVE.routine, ...EXT_TOOLS].sort(),
    'routine omit 23 项内容原样不变',
  );
  assert.deepEqual(
    [...(cap.ROUTINE_SESSION_CAPABILITY_VIEW.hideOnly ?? [])].sort(),
    [...EXT_TOOLS].sort(),
    'routine hideOnly 恰好是那 5 个 ext_*',
  );
  assert.deepEqual(
    [...(cap.TASK_OR_SUBAGENT_SESSION_CAPABILITY_VIEW.omit ?? [])].sort(),
    [...EXPECTED_REMOVE.task].sort(),
    'task/subagent omit 10 项内容原样不变',
  );
  assert.equal(cap.TASK_OR_SUBAGENT_SESSION_CAPABILITY_VIEW.hideOnly, undefined, 'task/subagent 无 hideOnly');
  assert.deepEqual(
    [...(cap.SWARM_MEMBER_CAPABILITY_VIEW.omit ?? [])].sort(),
    [...EXPECTED_REMOVE.sw].sort(),
    'sw omit 27 项（已移除 acp_run）',
  );
  assert.equal(cap.SWARM_MEMBER_CAPABILITY_VIEW.hideOnly, undefined, 'sw 无 hideOnly');
  assert.deepEqual(
    [...(cap.SWARM_COORDINATOR_CAPABILITY_VIEW.omit ?? [])].sort(),
    [...SWARM_COORDINATOR_BLOCKED_TOOLS].sort(),
  );
  assert.equal(cap.SWARM_COORDINATOR_CAPABILITY_VIEW.omit?.size, 26, 'swc omit 26 项（已移除 acp_run）');
  assert.deepEqual(cap.DM_SESSION_CAPABILITY_VIEW.omit, undefined, 'DM 无 omit');

  for (const kind of ALL_KINDS) {
    const { cid } = await fixtureOf(kind);
    const thread = await threadIdentityOf(cid);
    const change = platform.threadService.agentChangeFor(botConfig, thread as never, { peers: '', remote: '' });
    if (kind === 'dm') {
      assert.equal(change.tools, undefined, 'DM 不写 tools');
    } else {
      assert.ok(change.tools && 'remove' in change.tools);
      const removeNames = change.tools.remove.map((t) => t.name).sort();
      assert.deepEqual(removeNames, expectedRemoveFor(kind).slice().sort(), `${kind} tools.remove 名单与写死预期一致`);
      assert.equal(new Set(removeNames).size, removeNames.length, 'remove 名单无重复');
    }
  }
});

test('tool_search：定时会话能搜到并只载入 1 个 ext_*；搜不到已移除的工具；Swarm 搜不到 ext_*', async () => {
  const { cid } = await fixtureOf('routine');
  for (const name of EXT_TOOLS) {
    const res = await runTool(cid, 'tool-search', 'tool_search', { query: name });
    assert.deepEqual(res.details?.loaded, [name], `routine 搜 ${name} 必须只载入这 1 个`);
    assert.deepEqual(res.control?.addTools, [name]);
  }

  // 已移除的延迟工具不在 agent.deferred，上游模糊搜索只会命中其它未移除工具；关键是 message_task 本身绝不载入。
  for (const name of ['message_task', 'routine_create', 'routine_update']) {
    const res = await runTool(cid, 'tool-search', 'tool_search', { query: name });
    assert.equal(res.details?.loaded?.includes(name) ?? false, false, `routine 已移除的 ${name} 不应被 tool_search 载入`);
    assert.equal(res.control?.addTools?.includes(name) ?? false, false, `${name} 不应进 control.addTools`);
    const agentAfter = await agentOf(cid);
    assert.equal(namesOf(agentAfter.deferred).includes(name), false, `${name} 不在延迟候选`);
  }

  for (const kind of ['sw', 'swc'] as const) {
    const s = await fixtureOf(kind);
    for (const name of EXT_TOOLS) {
      const res = await runTool(s.cid, 'tool-search', 'tool_search', { query: name });
      assert.equal(res.details?.loaded?.includes(name) ?? false, false, `${kind} 已移除的 ${name} 不应被 tool_search 载入`);
      assert.equal(res.control?.addTools?.includes(name) ?? false, false);
      assert.equal(namesOf((await agentOf(s.cid)).deferred).includes(name), false, `${kind} 延迟候选不含 ${name}`);
    }
  }
});

test('codemode discovery / searchTools / describeTool 看不到被移除工具，hideOnly 与 report_to_user 保留处仍可见', async () => {
  for (const kind of ALL_KINDS) {
    const { cid } = await fixtureOf(kind);
    const agent = await agentOf(cid);
    const catalog = discoveryCatalog(agent);
    for (const name of expectedRemoveFor(kind)) {
      assert.equal(discover(catalog, 'describeTool', [name]), undefined, `${kind}: describeTool('${name}') 应为 undefined`);
      const found = discover(catalog, 'searchTools', [name, { limit: 20 }]) as Array<{ name: string }>;
      assert.equal(
        found.some((row) => row.name === name),
        false,
        `${kind}: searchTools('${name}') 不应找到已移除的 ${name}`,
      );
    }
    if (kind === 'routine') {
      for (const name of EXT_TOOLS) {
        assert.notEqual(discover(catalog, 'describeTool', [name]), undefined, `routine: ${name} 在 codemode 目录可见`);
      }
    }
    if (kind === 'task' || kind === 'subagent' || kind === 'swc' || kind === 'dm') {
      assert.notEqual(discover(catalog, 'describeTool', ['report_to_user']), undefined, `${kind}: report_to_user 在 codemode 可调用`);
    }
  }
});

test('提示词点名与凭据指引：任务/分身/定时/主对话的 secrets 规则齐全，移除工具不在非索引区被点名', async () => {
  for (const kind of ['task', 'subagent', 'routine', 'dm'] as const) {
    const { cid } = await fixtureOf(kind);
    const thread = await threadIdentityOf(cid);
    const change = platform.threadService.agentChangeFor(botConfig, thread as never, { peers: '', remote: '' });
    const text = String(change.instructions);
    const clean = text.replace(/## 需要先 `tool_search` 才可用的工具[\s\S]*?(?=\n<\/capabilities>|\n## |$)/, '');
    assert.ok(text.includes('## 凭据与密钥'), `${kind} 保留凭据与密钥段标题`);
    assert.ok(text.includes('禁止让用户在聊天里发送密码'), `${kind} 保留「不要让用户发明文」`);
    assert.ok(
      text.includes('缺少凭据时请在结果中写明所需变量名') || text.includes('缺少凭据时在结果中写明所需变量名'),
      `${kind} 保留缺少凭据时在结果里写明变量名的指引`,
    );
    if (kind === 'task' || kind === 'subagent' || kind === 'dm') {
      assert.ok(text.includes('request_secret'), `${kind} 仍点名可用的 request_secret`);
      assert.ok(text.includes('弹卡'), `${kind} 原 secrets.md 弹卡指引保留`);
      assert.ok(text.includes('`report_to_user` 只传 `text` 与 `kind`'), `${kind} 保留 report_to_user 参数纪律行`);
    } else {
      assert.equal(
        new RegExp('(?<![A-Za-z0-9_])request_secret(?![A-Za-z0-9_])').test(clean),
        false,
        'routine 移除了 request_secret，非索引提示词不再点名它',
      );
      assert.equal(
        /(?<![A-Za-z0-9_])report_to_user(?![A-Za-z0-9_])/.test(clean),
        false,
        'routine 非索引区不点名 report_to_user',
      );
    }
  }
});

test('非 DM 各类会话非索引提示词与技能索引不点名未提供的工具（含 sw: / swc: / 定时）', async () => {
  const registered = new Set<string>();
  const dmAgent = await agentOf((await fixtureOf('dm')).cid);
  for (const ext of dmAgent.extensions) {
    for (const tool of ext.tools ?? []) registered.add(tool.name);
  }
  for (const kind of ALL_KINDS) {
    const { cid } = await fixtureOf(kind);
    const thread = await threadIdentityOf(cid);
    const change = platform.threadService.agentChangeFor(botConfig, thread as never, { peers: '', remote: '' });
    const system = String(change.instructions);
    const clean = system
      .replace(/## 需要先 `tool_search` 才可用的工具[\s\S]*?(?=\n<\/capabilities>|$)/, '')
      .replace(/^- [a-z0-9-]+ \((?:builtin|bot|shared|agents)\): /gm, '- <skill>: ');
    const offered = new Set(namesOf((await agentOf(cid)).tools));
    for (const name of registered) {
      if (offered.has(name)) continue;
      if (kind === 'sw' || kind === 'swc') continue; // sw: / swc: 角色段原样保留，不在快照场景里
      assert.equal(
        new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(clean),
        false,
        `${kind}: 非索引提示词不应点名未提供工具 ${name}`,
      );
    }
    const skillsDoc = await platform.harnessInstance.snapshot(AppSkills, conversationIdOf(cid), ctx);
    if (expectedRemoveFor(kind).includes('spawn_subagent')) {
      assert.equal(skillsDoc?.text.includes('- subagent-coding ('), false, `${kind}: 技能索引不列 subagent-coding 行`);
      assert.ok(skillsDoc?.text.includes('- fast-coding ('), `${kind}: 其它技能索引行保留`);
    } else {
      assert.ok(skillsDoc?.text.includes('- subagent-coding ('), `${kind}: 保留 spawn_subagent 时照常列出 subagent-coding`);
    }
  }
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Isolated temporary data directory for this test suite adhering to PI_BOT_TEST=1 isolation
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-remote-tools-test-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { saveEnvironments } = await import('../src/domain/environments.js');
const { renderRemoteEnvironmentsPrompt } = await import('../src/runtime/threads.js');
const {
  resolveRemoteEnvironment,
  createRemoteTools,
} = await import('../src/plugins/remote-tools.js');
const { buildExtensions, PLUGIN_META } = await import('../src/plugins/index.js');
const { createApprovals } = await import('../src/runtime/approvals.js');
const { BotDb } = await import('../src/db.js');
const { DomainStore } = await import('../src/domain/store.js');
const { EventBus } = await import('../src/runtime/events.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('renderRemoteEnvironmentsPrompt: injects prompt section when environments configured, empty when none', () => {
  // 1. 无环境时返回空串
  assert.equal(renderRemoteEnvironmentsPrompt({}), '');

  // 2. 有配置时注入 <remote-environments> 章节与指引准则
  const prompt = renderRemoteEnvironmentsPrompt({
    'dev-vps': {
      id: 'dev-vps',
      name: '开发测试机',
      description: '日常开发与调试环境',
      host: '10.0.0.1',
      port: 22,
      user: 'dev',
      cwd: '/home/dev/app',
    },
    'prod-vps': {
      id: 'prod-vps',
      name: '生产备份机',
      description: '',
      host: '10.0.0.2',
      port: 2222,
      user: 'admin',
      cwd: '/opt/prod',
    },
  });

  assert.ok(prompt.includes('<remote-environments>'));
  assert.ok(prompt.includes('</remote-environments>'));
  assert.ok(prompt.includes('## 远程服务器环境（Remote Environments）'));
  assert.ok(prompt.includes('- dev-vps (开发测试机): 日常开发与调试环境'));
  assert.ok(prompt.includes('- prod-vps (生产备份机)'));
  assert.equal(prompt.includes('默认工作目录'), false);
  assert.ok(prompt.includes('基础工具（bash, read, write, edit, list_dir, grep, glob 等）运行在当前会话绑定的执行环境'));
  assert.ok(!prompt.includes('macOS 宿主'), 'the host OS must not be hard-coded');
  assert.ok(prompt.includes('调用 remote_* 工具必须提供明确的 machine 标识（例如 machine="dev-vps"）'));
});

test('threads.instructionsFor dynamically senses configured remote environments', () => {
  const bot = platform.store.listBots()[0] ?? {
    id: 'test-bot',
    name: '测试助手',
    instructions: '基础指令',
  };

  // 初始：没有任何远程机器配置
  saveEnvironments({});
  const initialInstructions = platform.threads.instructionsFor(bot, {
    kind: 'dm',
    title: '直接对话',
    depth: 0,
  });
  assert.ok(!initialInstructions.includes('<remote-environments>'));

  // 动态新增远程机器
  saveEnvironments({
    'ci-node': {
      id: 'ci-node',
      name: 'CI构建机',
      description: '前端及后端编译测试机器',
      host: '192.168.1.100',
      port: 22,
      user: 'runner',
      cwd: '/builds',
    },
  });

  // 再次获取提示词，立即动态感知已注入
  const updatedInstructions = platform.threads.instructionsFor(bot, {
    kind: 'dm',
    title: '直接对话',
    depth: 0,
  });
  assert.ok(updatedInstructions.includes('<remote-environments>'));
  assert.ok(updatedInstructions.includes('- ci-node (CI构建机): 前端及后端编译测试机器'));
  assert.equal(updatedInstructions.includes('默认工作目录'), false);

  // 清除配置后，立即恢复无注入状态
  saveEnvironments({});
  const clearedInstructions = platform.threads.instructionsFor(bot, {
    kind: 'dm',
    title: '直接对话',
    depth: 0,
  });
  assert.ok(!clearedInstructions.includes('<remote-environments>'));
});

test('remote-tools plugin registration and tool definitions', () => {
  // 1. 验证 PLUGIN_META
  const meta = PLUGIN_META.find((item) => item.id === 'remote-tools');
  assert.ok(meta, 'PLUGIN_META 必须包含 remote-tools');
  assert.equal(meta.alwaysOn, true);

  // 2. 验证 buildExtensions 挂载
  const exts = buildExtensions((platform as any).services);
  const plugin = exts.get('remote-tools');
  assert.ok(plugin, 'buildExtensions 必须包含 remote-tools 扩展');
  assert.equal(plugin.name, 'remote-tools');

  // 3. 远程工具集：env_list / remote_bash + 5 个薄包装文件工具（均 deferred）；remote_list_dir 仍不添加
  const toolNames = plugin!.tools.map((t: any) => t.name);
  assert.deepEqual(remoteFileToolsIn(toolNames), [], 'remote_list_dir 不得出现在注册表里');
  for (const name of ['env_list', 'remote_bash', 'remote_read', 'remote_edit', 'remote_write', 'remote_grep', 'remote_glob']) {
    assert.ok(toolNames.includes(name), `missing ${name}`);
  }
});

/** 仍明确不添加的远程目录列举工具。 */
const REMOVED_REMOTE_FILE_TOOLS = ['remote_list_dir'];

/** 判据：给定一份工具名清单，报出里面不应该出现的 remote 文件工具。 */
function remoteFileToolsIn(names: readonly string[]): string[] {
  return REMOVED_REMOTE_FILE_TOOLS.filter((name) => names.includes(name));
}

/** 全平台真注册表里的工具名（不只是 remote-tools 这一个扩展）。 */
function registeredToolNames(): string[] {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions;
  const names: string[] = [];
  for (const extension of extensions.values()) {
    for (const tool of extension.tools ?? []) names.push(tool.name);
  }
  return names;
}

test('全平台注册的工具集包含 5 个远程文件工具与 remote_bash，不包含 remote_list_dir', () => {
  const names = registeredToolNames();
  for (const name of ['remote_bash', 'remote_read', 'remote_edit', 'remote_write', 'remote_grep', 'remote_glob']) {
    assert.ok(names.includes(name), `missing ${name}`);
  }
  assert.deepEqual(remoteFileToolsIn(names), [], `不应存在：${remoteFileToolsIn(names).join(', ')}`);
});

test('正控：把 remote_list_dir 塞回注册表，上一条用例的判据必须挂', () => {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions;
  const remoteTools = extensions.get('remote-tools')!;
  const before = remoteTools.tools!;
  remoteTools.tools = [...before, { name: 'remote_list_dir' } as any];
  try {
    assert.deepEqual(
      remoteFileToolsIn(registeredToolNames()),
      ['remote_list_dir'],
      '正控失败：塞回 remote_list_dir 却没被逮到',
    );
  } finally {
    remoteTools.tools = before;
  }
  assert.deepEqual(remoteFileToolsIn(registeredToolNames()), [], '正控收尾：注册表必须复原');
});

test('resolveRemoteEnvironment: unknown machine throws error listing all candidates', () => {
  saveEnvironments({
    'web-node': {
      id: 'web-node',
      name: 'Web节点',
      description: 'Web服务',
      host: '1.1.1.1',
      port: 22,
      user: 'ubuntu',
      cwd: '/app',
    },
    'db-node': {
      id: 'db-node',
      name: '数据库节点',
      description: 'DB服务',
      host: '2.2.2.2',
      port: 22,
      user: 'postgres',
      cwd: '/var/lib/postgresql',
    },
  });

  // 存在的目标返回配置
  const resolved = resolveRemoteEnvironment('web-node');
  assert.equal(resolved.id, 'web-node');

  // 不存在的目标抛出包含候选列表的友好错误
  assert.throws(
    () => resolveRemoteEnvironment('non-existent'),
    /未找到远程机器环境 "non-existent"。当前已配置的可用候选机器：web-node, db-node/,
  );

  // 无候选时
  saveEnvironments({});
  assert.throws(
    () => resolveRemoteEnvironment('any'),
    /未找到远程机器环境 "any"。当前已配置的可用候选机器：（暂无已配置的远程机器）/,
  );
});

test('mock remote execution: remote_bash 不需要真 SSH（R-e 之后这个插件只剩它和 env_list）', async () => {
  // 设置测试环境资产配置
  saveEnvironments({
    'mock-box': {
      id: 'mock-box',
      name: 'Mock机器',
      description: '测试纯Mock环境',
      host: '127.0.0.1',
      port: 22,
      user: 'test',
      cwd: '/home/test/app',
    },
  });

  const mockRemoteEnv = {
    cwd: '/home/test/app',
    exec: async (command: string, options: any) => {
      if (command.includes('fail')) {
        return { ok: true, value: { exitCode: 127 } };
      }
      if (command.includes('crash')) {
        return { ok: false, error: { message: 'remote network timeout' } };
      }
      const output = `executed: ${command}`;
      if (options?.onOutput) options.onOutput(output);
      return { ok: true, value: { exitCode: 0 } };
    },
  };

  const mockServices = {
    ...(platform as any).services,
    environmentsPool: {
      getRemoteExecutionEnv: () => mockRemoteEnv,
    },
  };

  const tools = createRemoteTools(mockServices);
  const ctx = { abortSignal: new AbortController().signal };
  const mockApi = { output: () => {}, outputWindow: undefined };

  // 1. remote_bash 成功
  const bashSuccess = await (tools.remoteBash as any).execute(
    { machine: 'mock-box', command: 'echo hello' },
    mockApi,
    ctx,
  );
  assert.equal(bashSuccess.isError, undefined);
  // G-4：远端 stdout 是外部内容，包进 <untrusted_data>（这是我们自己的句子以外的字节）。
  assert.ok(bashSuccess.output[0].text.startsWith('<untrusted_data source="remote_bash" machine="mock-box" command="echo hello">'));
  assert.ok(bashSuccess.output[0].text.includes('executed: echo hello'));
  assert.ok(bashSuccess.output[0].text.endsWith('</untrusted_data>'));

  // 2. remote_bash 非零退出码
  const bashFail = await (tools.remoteBash as any).execute(
    { machine: 'mock-box', command: 'fail command' },
    mockApi,
    ctx,
  );
  assert.equal(bashFail.isError, true);
  assert.ok(bashFail.output[0].text.includes('127'));

  // 3. remote_bash 远端故障（严禁回退本机）
  const bashCrash = await (tools.remoteBash as any).execute(
    { machine: 'mock-box', command: 'crash now' },
    mockApi,
    ctx,
  );
  assert.equal(bashCrash.isError, true);
  assert.ok(bashCrash.output[0].text.includes('remote network timeout'));
});

test('security auditing: remote_bash audited as shell / shell.dangerous with ssh:<machine> tag', () => {
  const store = new DomainStore();
  const db = new BotDb();
  const events = new EventBus();

  const approvals = createApprovals({
    store,
    db,
    events,
    whoIs: async () => ({
      bot: {
        id: 'dev-bot',
        name: 'Dev',
        security: {
          rules: {
            shell: 'allow',
            'shell.dangerous': 'ask',
          },
        },
      },
    }),
  });

  const dangerousPatterns = ['rm -rf', ':(){ :|:& };:'];

  // 1. 普通 remote_bash -> capability: 'shell', 标签带有 [ssh:target-box]
  const normalResult = approvals.capabilityOf(
    'remote_bash',
    { machine: 'target-box', command: 'ls -la /app' },
    '/tmp/local',
    '/tmp/uploads',
    dangerousPatterns,
  );
  assert.equal(normalResult.capability, 'shell');
  assert.ok(normalResult.reason.includes('[ssh:target-box]'));
  assert.ok(normalResult.reason.includes('执行命令：ls -la /app'));

  // 2. 高危 remote_bash -> capability: 'shell.dangerous', 标签带有 [ssh:target-box]
  const dangerousResult = approvals.capabilityOf(
    'remote_bash',
    { machine: 'target-box', command: 'rm -rf /' },
    '/tmp/local',
    '/tmp/uploads',
    dangerousPatterns,
  );
  assert.equal(dangerousResult.capability, 'shell.dangerous');
  assert.ok(dangerousResult.reason.includes('[ssh:target-box]'));
  assert.ok(dangerousResult.reason.includes('危险命令：rm -rf /'));
});

test('security auditing: MCP 工具名命中 network 裁决（mcp_ 前缀修复）', () => {
  // 工具名是 `mcp_<server>_<tool>`；之前裁决写的是 `startsWith('mcp__')`，谁也对不上，
  // 于是 strict 预设下的 network 规则对 MCP 完全无效。
  const approvals = createApprovals({
    store: new DomainStore(),
    db: new BotDb(),
    events: new EventBus(),
    whoIs: async () => ({
      bot: { id: 'dev-bot', name: 'Dev', security: { rules: { network: 'ask' } } },
    }),
  });

  const echo = approvals.capabilityOf('mcp_demo_echo', { query: 'x' }, '/tmp/local', '/tmp/uploads', []);
  assert.equal(echo.capability, 'network');
  assert.ok(echo.reason.startsWith('mcp_demo_echo '));

  const calc = approvals.capabilityOf('mcp_calc_add_numbers', { a: 1 }, '/tmp/local', '/tmp/uploads', []);
  assert.equal(calc.capability, 'network');

  // 内置联网工具照旧
  assert.equal(approvals.capabilityOf('web_fetch', { url: 'https://example.com' }, '/tmp/local', '/tmp/uploads', []).capability, 'network');
  // 不是 MCP 的普通工具不能被误判成联网
  assert.equal(approvals.capabilityOf('read', { path: 'a.txt' }, '/tmp/local', '/tmp/uploads', []).capability, 'fs.read.inside');
});

test('security auditing: remote SSH path containment uses pure POSIX rules without local realpathOf', () => {
  const approvals = createApprovals({
    store: new DomainStore(),
    db: new BotDb(),
    events: new EventBus(),
    whoIs: async () => ({
      bot: { id: 'dev-bot', name: 'Dev' },
    }),
  });
  const remote = { id: 'prod-box', cwd: '/nonexistent-remote-root/work' };

  assert.equal(
    approvals.capabilityOf('read', { path: 'a.txt' }, '/tmp/local', '/tmp/uploads', [], remote).capability,
    'fs.read.inside',
  );
  assert.equal(
    approvals.capabilityOf('read', { path: '/etc/passwd' }, '/tmp/local', '/tmp/uploads', [], remote).capability,
    'fs.read.outside',
  );
  assert.equal(
    approvals.capabilityOf('write', { path: '../escape.txt' }, '/tmp/local', '/tmp/uploads', [], remote).capability,
    'fs.write.outside',
  );
  assert.equal(
    approvals.capabilityOf('read', { path: '~/secret' }, '/tmp/local', '/tmp/uploads', [], remote).capability,
    'fs.read.outside',
  );
  assert.equal(
    approvals.capabilityOf('read', { path: '~' }, '/tmp/local', '/tmp/uploads', [], remote).capability,
    'fs.read.outside',
  );
  assert.equal(
    approvals.capabilityOf('read', { path: '..foo/ok.txt' }, '/tmp/local', '/tmp/uploads', [], remote).capability,
    'fs.read.inside',
  );
  assert.equal(
    approvals.capabilityOf('read', { path: '/nonexistent-remote-root/work/sub/b.ts' }, '/tmp/local', '/tmp/uploads', [], remote)
      .capability,
    'fs.read.inside',
  );
  assert.equal(
    approvals.capabilityOf('read', { path: 'a.txt' }, '/tmp/local', '/tmp/uploads', [], { id: 'no-cwd' }).capability,
    'fs.read.outside',
  );
  assert.equal(
    approvals.capabilityOf('read', { path: 'a.txt' }, '/tmp/local', '/tmp/uploads', [], { id: 'rel-cwd', cwd: 'relative/dir' })
      .capability,
    'fs.read.outside',
  );
});

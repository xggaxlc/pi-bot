import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Isolated temporary data directory for this test suite adhering to PI_BOT_TEST=1 isolation
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-remote-tools-test-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { saveEnvironments } = await import('../src/domain/environments.js');
const { renderRemoteEnvironmentsPrompt } = await import('../src/runtime/threads.js');
const {
  resolveRemoteEnvironment,
  resolveRemotePath,
  createRemoteTools,
  createRemoteToolsPlugin,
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
  assert.ok(prompt.includes('- dev-vps (开发测试机): 日常开发与调试环境 (默认工作目录: /home/dev/app)'));
  assert.ok(prompt.includes('- prod-vps (生产备份机): (默认工作目录: /opt/prod)'));
  assert.ok(prompt.includes('本地工具（bash, read, write, edit, list_dir 等）只在 pi-bot 服务所在的本机运行'));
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
  assert.ok(updatedInstructions.includes('- ci-node (CI构建机): 前端及后端编译测试机器 (默认工作目录: /builds)'));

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

  // 3. 验证 5 个工具均已定义
  const toolNames = plugin.tools.map((t: any) => t.name);
  assert.ok(toolNames.includes('remote_bash'));
  assert.ok(toolNames.includes('remote_read'));
  assert.ok(toolNames.includes('remote_write'));
  assert.ok(toolNames.includes('remote_edit'));
  assert.ok(toolNames.includes('remote_list_dir'));
});

test('resolveRemotePath: validates and normalizes paths strictly without escaping cwd', () => {
  const cwd = '/var/www/app';

  // 1. 正常相对路径解析在 cwd 内
  assert.equal(resolveRemotePath(cwd, 'package.json'), '/var/www/app/package.json');
  assert.equal(resolveRemotePath(cwd, 'src/index.ts'), '/var/www/app/src/index.ts');
  assert.equal(resolveRemotePath(cwd, './config/app.yaml'), '/var/www/app/config/app.yaml');

  // 2. 相对路径中的 .. 未超出 cwd
  assert.equal(resolveRemotePath(cwd, 'src/../config.json'), '/var/www/app/config.json');

  // 3. 相对路径试图越权逃逸跳出 cwd
  assert.throws(
    () => resolveRemotePath(cwd, '../escape.txt'),
    /路径越权逃逸：路径 "\.\.\/escape\.txt" 超出远程机器限定的工作目录/,
  );
  assert.throws(
    () => resolveRemotePath(cwd, '../../etc/passwd'),
    /路径越权逃逸：路径 "\.\.\/\.\.\/etc\/passwd" 超出远程机器限定的工作目录/,
  );

  // 4. 绝对路径在 cwd 范围内的规范化
  assert.equal(resolveRemotePath(cwd, '/var/www/app/src/../test.js'), '/var/www/app/test.js');
  assert.equal(resolveRemotePath(cwd, '/var/www/app/nested/file.txt'), '/var/www/app/nested/file.txt');

  // 5. 绝对路径试图越权逃出 cwd（如读取系统文件、/root/.ssh 等敏感目录）一律阻断
  assert.throws(
    () => resolveRemotePath(cwd, '/var/log/syslog'),
    /路径越权逃逸：路径 "\/var\/log\/syslog" 超出远程机器限定的工作目录/,
  );
  assert.throws(
    () => resolveRemotePath(cwd, '/root/.ssh/id_rsa'),
    /路径越权逃逸：路径 "\/root\/\.ssh\/id_rsa" 超出远程机器限定的工作目录/,
  );
  assert.throws(
    () => resolveRemotePath(cwd, '/etc/passwd'),
    /路径越权逃逸：路径 "\/etc\/passwd" 超出远程机器限定的工作目录/,
  );

  // 6. 空路径、全空白与非法字符
  assert.throws(() => resolveRemotePath(cwd, ''), /文件路径不能为空/);
  assert.throws(() => resolveRemotePath(cwd, '   \t  \n '), /文件路径不能为空/);
  assert.throws(() => resolveRemotePath(cwd, 'test\0.txt'), /路径包含非法字符/);

  // 7. 极端畸变攻防测试：Windows 风格反斜杠与混合反斜杠越权试图绕过沙箱
  assert.throws(
    () => resolveRemotePath(cwd, '..\\..\\etc\\passwd'),
    /路径越权逃逸：路径/,
  );
  assert.throws(
    () => resolveRemotePath(cwd, 'sub\\..\\..\\..\\etc\\shadow'),
    /路径越权逃逸：路径/,
  );
  assert.throws(
    () => resolveRemotePath(cwd, 'nested/..\\..\\etc\\hosts'),
    /路径越权逃逸：路径/,
  );
  assert.throws(
    () => resolveRemotePath(cwd, 'C:\\Windows\\System32\\cmd.exe'),
    /路径越权逃逸：路径/,
  );

  // 8. 内部反斜杠合法相对子路径正常解析在 cwd 内
  assert.equal(
    resolveRemotePath(cwd, 'sub\\folder\\file.txt'),
    '/var/www/app/sub/folder/file.txt',
  );
  assert.equal(
    resolveRemotePath(cwd, '.\\config\\local.json'),
    '/var/www/app/config/local.json',
  );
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

test('mock remote tools execution: bash, read, write, edit, list_dir work without real SSH', async () => {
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

  // 模拟远程执行环境 (Pure Mock RemoteExecutionEnv, 绝对不连接真实外部网络或 SSH)
  const virtualFs = new Map<string, string>();
  virtualFs.set('/home/test/app/greeting.txt', 'hello world\nsecond line\nthird line');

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
    readTextFile: async (filePath: string) => {
      const content = virtualFs.get(filePath);
      if (content === undefined) {
        return { ok: false, error: { code: 'ENOENT', message: 'No such file' } };
      }
      return { ok: true, value: content };
    },
    writeFile: async (filePath: string, content: string) => {
      virtualFs.set(filePath, content);
      return { ok: true, value: undefined };
    },
    createDir: async () => ({ ok: true, value: undefined }),
    fileInfo: async (target: string) => {
      if (target === '/home/test/app') {
        return { ok: true, value: { kind: 'directory' } };
      }
      return { ok: false, error: { code: 'ENOENT', message: 'Not found' } };
    },
    listDir: async (target: string) => {
      if (target === '/home/test/app') {
        return {
          ok: true,
          value: [
            { name: 'greeting.txt', kind: 'file' },
            { name: 'node_modules', kind: 'directory' },
            { name: 'sub', kind: 'directory' },
          ],
        };
      }
      return { ok: true, value: [] };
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
  // G-4：远端 stdout 是外部内容，包进 <external>（这是我们自己的句子以外的字节）。
  assert.ok(bashSuccess.output[0].text.startsWith('<external source="remote_bash" machine="mock-box" command="echo hello">'));
  assert.ok(bashSuccess.output[0].text.includes('executed: echo hello'));
  assert.ok(bashSuccess.output[0].text.endsWith('</external>'));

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

  // 4. remote_read 成功与分页
  const readRes = await (tools.remoteRead as any).execute(
    { machine: 'mock-box', path: 'greeting.txt', offset: 2, limit: 1 },
    mockApi,
    ctx,
  );
  assert.equal(readRes.isError, undefined);
  assert.ok(readRes.output[0].text.startsWith('<external source="remote_read" machine="mock-box" path="/home/test/app/greeting.txt">'));
  assert.ok(readRes.output[0].text.includes('second line'), '分页照常生效');
  assert.ok(readRes.output[0].text.endsWith('</external>'));

  // 5. remote_read 不存在文件返回错误（严禁静默回退本机）
  const readNotFound = await (tools.remoteRead as any).execute(
    { machine: 'mock-box', path: 'non-exist.txt' },
    mockApi,
    ctx,
  );
  assert.equal(readNotFound.isError, true);
  assert.ok(readNotFound.output[0].text.includes('No such file'));

  // 6. remote_write 写入新文件
  const writeRes = await (tools.remoteWrite as any).execute(
    { machine: 'mock-box', path: 'new.txt', content: 'new content here' },
    mockApi,
    ctx,
  );
  assert.equal(writeRes.isError, undefined);
  assert.equal(virtualFs.get('/home/test/app/new.txt'), 'new content here');

  // 7. remote_edit 精确文本替换
  const editRes = await (tools.remoteEdit as any).execute(
    {
      machine: 'mock-box',
      path: 'new.txt',
      edits: [{ oldText: 'here', newText: 'updated!' }],
    },
    mockApi,
    ctx,
  );
  assert.equal(editRes.isError, undefined);
  assert.equal(virtualFs.get('/home/test/app/new.txt'), 'new content updated!');

  // 7.1 remote_edit oldText 未找到时返回错误
  const editNotFound = await (tools.remoteEdit as any).execute(
    {
      machine: 'mock-box',
      path: 'new.txt',
      edits: [{ oldText: 'non-existing-snippet', newText: 'foo' }],
    },
    mockApi,
    ctx,
  );
  assert.equal(editNotFound.isError, true);
  assert.ok(editNotFound.output[0].text.includes('oldText not found'));

  // 7.2 remote_edit oldText 匹配多处时返回错误
  virtualFs.set('/home/test/app/duplicate.txt', 'dup line\ndup line');
  const editDup = await (tools.remoteEdit as any).execute(
    {
      machine: 'mock-box',
      path: 'duplicate.txt',
      edits: [{ oldText: 'dup line', newText: 'single line' }],
    },
    mockApi,
    ctx,
  );
  assert.equal(editDup.isError, true);
  assert.ok(editDup.output[0].text.includes('matches multiple locations'));

  // 8. remote_list_dir 跳过 node_modules
  const listRes = await (tools.remoteListDir as any).execute(
    { machine: 'mock-box', path: '.' },
    mockApi,
    ctx,
  );
  assert.equal(listRes.isError, undefined);
  assert.ok(listRes.output[0].text.includes('greeting.txt'));
  assert.ok(listRes.output[0].text.includes('sub/'));
  assert.ok(!listRes.output[0].text.includes('node_modules'));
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
        approvalMode: 'on',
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
      bot: { id: 'dev-bot', name: 'Dev', approvalMode: 'on', security: { rules: { network: 'ask' } } },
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

/**
 * Codex ACP `INITIAL_AGENT_MODE` 装配层门禁。
 *
 * 只测 `applyBundledAcpEnvDefaults()` 时，`process-pool.ts` 里真正的 spawn 调用可以整行删掉、或改成传死值而测试
 * 全绿，Codex 静默回落 Guardian（`DEFAULT_AGENT_MODE = agent`）。这里用一个**名为 `codex-acp` 的入口**
 * （符号链接到当前 node）跑假 ACP agent，断言子进程真实拿到的 env。
 *
 * 入口必须是 `codex-acp`：`applyBundledAcpEnvDefaults()` 只对内嵌 Codex 生效；假 agent 自己改名为 `agy` 会
 * 让这条用例永远绿。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-env-guard-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const {
  AcpClientManager,
  applyBundledAcpEnvDefaults,
  CODEX_BUILTIN_AGENT_MODES,
  isCodexAgentMode,
  resolveCodexInitialAgentMode,
} = await import('../src/runtime/acp-manager.js');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

// `isCodexAcpCommand()` 认 basename：符号链接名就是 `codex-acp`，spawn 时跑的是同一个 node + 假 agent。
const codexWrapper = path.join(testDir, 'codex-acp');
fs.symlinkSync(process.execPath, codexWrapper);

after(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

/** 一行一条（`emit` 一次一个 `write`）；别的写入是测试报告器自己的输出。 */
async function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const target = process.stderr as unknown as { write: (chunk: unknown) => boolean };
  const original = target.write.bind(process.stderr);
  const lines: string[] = [];
  target.write = ((chunk: unknown) => {
    const text = String(chunk);
    if (/^\[\d{4}-\d{2}-\d{2}T/.test(text)) lines.push(text.replace(/\n$/, ''));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: await fn(), lines };
  } finally {
    target.write = original;
  }
}

function modeOf(text: string): string | undefined {
  return text.match(/agentmode=(\S+)/)?.[1];
}

test('codex-acp dist 的 _AgentMode 内置档位与本仓白名单一致（升级依赖会提醒复核）', () => {
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve('@agentclientprotocol/codex-acp/package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { main?: string };
  const distPath = path.resolve(path.dirname(pkgPath), pkg.main ?? 'dist/index.js');
  const dist = fs.readFileSync(distPath, 'utf8');
  const ids = [...dist.matchAll(/static \w+ = new _AgentMode\(\s*"([^"]+)"/g)].map((m) => m[1]!);
  assert.ok(
    ids.length > 0,
    `没能从 ${distPath} 解析出 _AgentMode 档位；codex-acp 升级改了产物格式，请人工核对白名单`,
  );
  assert.deepEqual(
    [...ids].sort(),
    [...CODEX_BUILTIN_AGENT_MODES].sort(),
    'codex-acp 的合法档位变了：同步 CODEX_BUILTIN_AGENT_MODES，并复核 permission-profile 的放行口径',
  );
});

test('isCodexAgentMode：内置四档 + permission-profile:<id> 合法，拼错 / 空白 / 空 id 非法', () => {
  for (const mode of ['read-only', 'workspace-write', 'agent', 'agent-full-access'] as const) {
    assert.equal(isCodexAgentMode(mode), true, mode);
  }
  assert.equal(isCodexAgentMode('permission-profile:p-1'), true);
  assert.equal(isCodexAgentMode('permission-profile:a.b_c-d'), true);

  for (const bad of [
    '',
    ' ',
    ' workspace-write',
    'workspace-write ',
    'workspace_write',
    'agent_full_access',
    'readonly',
    'permission-profile:',
    'permission-profile: has-space',
    'permission-profile:a\tb',
    'permission-profile:a\u0000b',
  ]) {
    assert.equal(isCodexAgentMode(bad), false, JSON.stringify(bad));
  }
});

test('agent 级显式合法值原样保留并 trim 后写回，不告警', async () => {
  const cases: Array<[string, string, string]> = [
    ['workspace-write', 'follow_policy', 'workspace-write'],
    ['  read-only  ', 'auto_allow', 'read-only'],
    ['agent', 'read_only', 'agent'],
    ['agent-full-access', 'read_only', 'agent-full-access'],
    ['permission-profile:my-profile', 'follow_policy', 'permission-profile:my-profile'],
  ];
  for (const [explicit, permissionMode, expected] of cases) {
    const config = { command: 'codex-acp', env: { INITIAL_AGENT_MODE: explicit } };
    const { result: env, lines } = await captureStderr(async () =>
      applyBundledAcpEnvDefaults(config, permissionMode, { PATH: '/usr/bin' }),
    );
    assert.equal(env.INITIAL_AGENT_MODE, expected, `${JSON.stringify(explicit)} 应写回 ${expected}`);
    assert.equal(config.env.INITIAL_AGENT_MODE, explicit, '不得修改调用方的 config.env');
    assert.deepEqual(
      lines.filter((line) => line.includes('INITIAL_AGENT_MODE')),
      [],
      `合法值不应告警: ${lines.join('\n')}`,
    );
  }
});

test('非法 agent 级值：覆盖为平台映射并告警（带原值与替换值），不静默沿用', async () => {
  const cases: Array<[string, 'follow_policy' | 'auto_allow' | 'read_only', string]> = [
    [' workspace_write ', 'follow_policy', 'workspace-write'],
    ['workspace_write', 'follow_policy', 'workspace-write'],
    ['agent_full_access', 'auto_allow', 'agent-full-access'],
    ['yolo', 'read_only', 'read-only'],
  ];
  for (const [explicit, permissionMode, expected] of cases) {
    const { result: env, lines } = await captureStderr(async () =>
      applyBundledAcpEnvDefaults(
        { command: 'codex-acp', env: { INITIAL_AGENT_MODE: explicit } },
        permissionMode,
        { PATH: '/usr/bin' },
      ),
    );
    assert.equal(env.INITIAL_AGENT_MODE, expected, `${JSON.stringify(explicit)} 应被覆盖`);
    const warn = lines.find((line) => line.includes('INITIAL_AGENT_MODE'));
    assert.ok(warn, `非法值必须告警: ${JSON.stringify(explicit)}`);
    assert.ok(warn.includes(JSON.stringify(explicit)) || warn.includes(explicit), `告警要带原值: ${warn}`);
    assert.ok(warn.includes(expected), `告警要带替换值: ${warn}`);
    assert.match(warn, /acp-manager/);
  }
});

test('空串 / 纯空白 = 未设置：用平台映射且不告警', async () => {
  for (const empty of ['', '   ']) {
    const { result: env, lines } = await captureStderr(async () =>
      applyBundledAcpEnvDefaults(
        { command: 'codex-acp', env: { INITIAL_AGENT_MODE: empty } },
        'follow_policy',
        { PATH: '/usr/bin' },
      ),
    );
    assert.equal(env.INITIAL_AGENT_MODE, 'workspace-write');
    assert.deepEqual(lines, []);
  }
});

test('宿主继承的 INITIAL_AGENT_MODE 不享有否决权：只有 agent 级 env 能覆盖', async () => {
  // 宿主有值 + agent 级没值 → 平台映射 + 告警。
  const hostEnv = { PATH: '/usr/bin', INITIAL_AGENT_MODE: 'agent' };
  const { result: inherited, lines } = await captureStderr(async () =>
    applyBundledAcpEnvDefaults({ command: 'codex-acp' }, 'follow_policy', hostEnv),
  );
  assert.equal(inherited.INITIAL_AGENT_MODE, 'workspace-write', '宿主变量不能压过平台策略');
  assert.equal(hostEnv.INITIAL_AGENT_MODE, 'agent', '不得修改调用方 env');
  const warn = lines.find((line) => line.includes('INITIAL_AGENT_MODE'));
  assert.ok(warn?.includes('忽略宿主环境变量继承'), `应告警说明宿主值被忽略: ${lines.join('\n')}`);
  assert.ok(warn?.includes('"agent"'), `告警要带宿主原值: ${warn}`);

  // 宿主有值 + agent 级有值 → 用 agent 级。
  const { result: overridden } = await captureStderr(async () =>
    applyBundledAcpEnvDefaults(
      { command: 'codex-acp', env: { INITIAL_AGENT_MODE: 'read-only' } },
      'auto_allow',
      hostEnv,
    ),
  );
  assert.equal(overridden.INITIAL_AGENT_MODE, 'read-only');

  // 其他 env 的继承不受影响（只处理这一个键）。
  assert.equal(inherited.PATH, '/usr/bin');
  assert.equal(inherited.OPENAI_API_KEY, undefined);
});

test('agy 等非 Codex 命令完全不动：非法 config.env 也原样透传', () => {
  const env = { PATH: '/usr/bin', INITIAL_AGENT_MODE: ' workspace_write ' };
  const out = applyBundledAcpEnvDefaults(
    { command: 'agy', env: { INITIAL_AGENT_MODE: 'workspace_write' } },
    'auto_allow',
    env,
  );
  assert.equal(out, env);
  assert.equal(out.INITIAL_AGENT_MODE, ' workspace_write ');
});

test('平台映射永远不产出 agent（Guardian）档', () => {
  for (const mode of ['read_only', 'deny_all', 'follow_policy', 'ask', 'auto_allow', 'workspace_edits'] as const) {
    assert.notEqual(resolveCodexInitialAgentMode(mode), 'agent', mode);
  }
});

test('装配层：spawn 出来的 Codex 子进程真的拿到按 permissionMode 映射的 INITIAL_AGENT_MODE', async () => {
  const cfgPath = path.join(testDir, 'acp-guard-e2e.json');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000 });
  manager.upsertAgent(
    'guard-follow',
    {
      name: 'Guard Follow',
      command: codexWrapper,
      args: [fixturePath],
      cwd: workspaceDir,
      permissionMode: 'follow_policy',
    },
    cfgPath,
  );
  manager.upsertAgent(
    'guard-full',
    {
      name: 'Guard Full',
      command: codexWrapper,
      args: [fixturePath],
      cwd: workspaceDir,
      permissionMode: 'auto_allow',
    },
    cfgPath,
  );
  manager.upsertAgent(
    'guard-explicit',
    {
      name: 'Guard Explicit',
      command: codexWrapper,
      args: [fixturePath],
      cwd: workspaceDir,
      permissionMode: 'read_only',
      env: { INITIAL_AGENT_MODE: ' agent-full-access ' },
    },
    cfgPath,
  );
  manager.upsertAgent(
    'guard-illegal',
    {
      name: 'Guard Illegal',
      command: codexWrapper,
      args: [fixturePath],
      cwd: workspaceDir,
      permissionMode: 'auto_allow',
      env: { INITIAL_AGENT_MODE: 'workspace_write' },
    },
    cfgPath,
  );
  try {
    const follow = await captureStderr(async () =>
      manager.runPrompt({
        agentId: 'guard-follow',
        prompt: 'CHECK_AGENT_MODE',
        cwd: workspaceDir,
        customPath: cfgPath,
      }),
    );
    assert.equal(modeOf(follow.result.text), 'workspace-write', follow.result.text);
    assert.deepEqual(
      follow.lines.filter((line) => line.includes('INITIAL_AGENT_MODE')),
      [],
    );

    const full = await captureStderr(async () =>
      manager.runPrompt({
        agentId: 'guard-full',
        prompt: 'CHECK_AGENT_MODE',
        cwd: workspaceDir,
        customPath: cfgPath,
      }),
    );
    assert.equal(modeOf(full.result.text), 'agent-full-access', full.result.text);

    const explicit = await captureStderr(async () =>
      manager.runPrompt({
        agentId: 'guard-explicit',
        prompt: 'CHECK_AGENT_MODE',
        cwd: workspaceDir,
        customPath: cfgPath,
      }),
    );
    assert.equal(modeOf(explicit.result.text), 'agent-full-access', explicit.result.text);

    const illegal = await captureStderr(async () =>
      manager.runPrompt({
        agentId: 'guard-illegal',
        prompt: 'CHECK_AGENT_MODE',
        cwd: workspaceDir,
        customPath: cfgPath,
      }),
    );
    assert.equal(modeOf(illegal.result.text), 'agent-full-access', illegal.result.text);
    assert.ok(
      illegal.lines.some(
        (line) => line.includes('INITIAL_AGENT_MODE') && line.includes('workspace_write'),
      ),
      `非法值应在启动时告警: ${illegal.lines.join('\n')}`,
    );
  } finally {
    await manager.closeAll();
  }
});

test('装配层：部署机全局导出的 INITIAL_AGENT_MODE 不会压过平台策略', async () => {
  const previous = process.env.INITIAL_AGENT_MODE;
  process.env.INITIAL_AGENT_MODE = 'agent';
  const cfgPath = path.join(testDir, 'acp-guard-host.json');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000 });
  manager.upsertAgent(
    'guard-host',
    {
      name: 'Guard Host',
      command: codexWrapper,
      args: [fixturePath],
      cwd: workspaceDir,
      permissionMode: 'follow_policy',
    },
    cfgPath,
  );
  manager.upsertAgent(
    'guard-host-override',
    {
      name: 'Guard Host Override',
      command: codexWrapper,
      args: [fixturePath],
      cwd: workspaceDir,
      permissionMode: 'auto_allow',
      env: { INITIAL_AGENT_MODE: 'read-only' },
    },
    cfgPath,
  );
  try {
    const hostInherited = await captureStderr(async () =>
      manager.runPrompt({
        agentId: 'guard-host',
        prompt: 'CHECK_AGENT_MODE',
        cwd: workspaceDir,
        customPath: cfgPath,
      }),
    );
    assert.equal(
      modeOf(hostInherited.result.text),
      'workspace-write',
      `宿主 INITIAL_AGENT_MODE 压过了平台策略: ${hostInherited.result.text}`,
    );
    assert.ok(
      hostInherited.lines.some((line) => line.includes('忽略宿主环境变量继承')),
      `应告警宿主值被忽略: ${hostInherited.lines.join('\n')}`,
    );

    const agentLevelWins = await captureStderr(async () =>
      manager.runPrompt({
        agentId: 'guard-host-override',
        prompt: 'CHECK_AGENT_MODE',
        cwd: workspaceDir,
        customPath: cfgPath,
      }),
    );
    assert.equal(modeOf(agentLevelWins.result.text), 'read-only', agentLevelWins.result.text);
  } finally {
    await manager.closeAll();
    if (previous === undefined) delete process.env.INITIAL_AGENT_MODE;
    else process.env.INITIAL_AGENT_MODE = previous;
  }
});

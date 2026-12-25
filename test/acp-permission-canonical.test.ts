/**
 * A9：ACP 权限判定的路径归属一律按 realpath 算（算不清就拒绝），并新增 `workspace_edits` 档只放行 cwd 内的编辑。
 *
 * 走 `createAcpPermissionHandler` 的真实入口：假 services（策略裁决可控、审批只用「拒绝」这一条路），真文件系统
 * （软链、悬空软链、软链环、大小写）。不拉起假 ACP 进程，但判据全都落在真实代码路径上。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-canonical-'));
const dataDir = path.join(root, 'data');
const agentCwd = path.join(root, 'agent-cwd');
const outsideDir = path.join(root, 'outside');
fs.mkdirSync(path.join(dataDir, 'secrets'), { recursive: true, mode: 0o700 });
fs.mkdirSync(agentCwd, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_TEST = '1';

const { createAcpPermissionHandler } = await import('../src/runtime/acp/permission-gate.js');
const { saveAcpConfig } = await import('../src/domain/acp-config.js');
const { selectPermissionOutcome } = await import('../src/runtime/acp/protocol-options.js');
const { PATHS } = await import('../src/config.js');
const { isPathInside, isVolumeCaseInsensitive, relativePathKey, resolveCanonicalPathChecked, resolveCanonicalToolPath } = await import(
  '../src/domain/path-normalize.js'
);
const {
  PATH_SCAN_LIMIT_SENTINEL,
  collectToolPathStrings,
  findUnrecognizedOutsidePath,
  isBroadWorkspaceRoot,
  isDangerousWorkspaceEditTarget,
} = await import('../src/runtime/acp/tool-paths.js');
const { createApprovals } = await import('../src/runtime/approvals.js');
const { saveSecurityPolicy } = await import('../src/domain/security.js');

const CONFIG_PATH = path.join(root, 'acp.json');
saveAcpConfig(
  {
    acpAgents: {
      'ws-edits': { command: 'node', permissionMode: 'workspace_edits' },
      follow: { command: 'node', permissionMode: 'follow_policy' },
      auto: { command: 'node', permissionMode: 'auto_allow' },
    },
  },
  CONFIG_PATH,
);

const sep = path.sep;
/** macOS 的 /var 本身是软链：canonical 结果一律落在 /private/var 下，断言要按真实根比较。 */
const realRoot = fs.realpathSync.native(root);
const linkOut = path.join(agentCwd, 'link-out');
fs.symlinkSync(outsideDir, linkOut);
const innerDir = path.join(agentCwd, 'src');
fs.mkdirSync(innerDir, { recursive: true });
const linkIn = path.join(agentCwd, 'link-in');
fs.symlinkSync(innerDir, linkIn);
const danglingOut = path.join(agentCwd, 'dangling-out');
fs.symlinkSync(path.join(outsideDir, 'not-created', 'x.txt'), danglingOut);
const loopA = path.join(agentCwd, 'loop-a');
const loopB = path.join(agentCwd, 'loop-b');
fs.symlinkSync(loopB, loopA);
fs.symlinkSync(loopA, loopB);
const secretsLink = path.join(agentCwd, 'to-secrets');
fs.symlinkSync(path.resolve(PATHS.secrets), secretsLink);
const lockedDir = path.join(agentCwd, 'locked');
fs.mkdirSync(lockedDir, { recursive: true });
const isRootUser = typeof process.getuid === 'function' && process.getuid() === 0;
if (!isRootUser) fs.chmodSync(lockedDir, 0o000);

after(() => {
  if (!isRootUser) fs.chmodSync(lockedDir, 0o700);
  fs.rmSync(root, { recursive: true, force: true });
});

const OPTIONS = [
  { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' as const },
  { optionId: 'allow-always-1', name: 'Always allow', kind: 'allow_always' as const },
  { optionId: 'reject-1', name: 'Deny', kind: 'reject_once' as const },
];

type Verdict = 'allow' | 'ask' | 'deny';

function makeHarness(agentId: string, verdict: Verdict = 'ask', cwd: string = agentCwd) {
  const audits: Array<Record<string, unknown>> = [];
  const approvals: Array<Record<string, unknown>> = [];
  const evaluations: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const services = {
    db: {
      audit: (entry: Record<string, unknown>) => audits.push(entry),
      getApproval: () => undefined,
    },
    evaluateCall: async (input: { tool: string; args: Record<string, unknown> }) => {
      evaluations.push({ tool: input.tool, args: input.args });
      return {
        decision: verdict,
        capability: input.tool === 'write' ? 'fs.write.inside' : 'fs.read.inside',
        reason: `test:${input.tool}`,
      };
    },
    requestApproval: async (req: Record<string, unknown>) => {
      approvals.push(req);
      return false;
    },
  };
  const handler = createAcpPermissionHandler({
    services: services as never,
    botId: 'bot-canon',
    agentId,
    conversationId: 'conv-canon',
    cwd,
    sessionKind: 'dm',
    customAcpPath: CONFIG_PATH,
    approvalWaitMs: 100,
  });
  return { handler, audits, approvals, evaluations };
}

function request(
  kind: string,
  rawInput?: Record<string, unknown>,
  locations?: Array<{ path: string }>,
): never {
  return {
    sessionId: 's1',
    toolCall: {
      toolCallId: 'tc-canon',
      title: 'Tool call',
      kind,
      ...(rawInput ? { rawInput } : {}),
      ...(locations ? { locations } : {}),
    },
    options: OPTIONS,
  } as never;
}

function chosen(res: unknown): string {
  const outcome = (res as { outcome: { outcome: string; optionId?: string } }).outcome;
  return outcome.outcome === 'selected' ? String(outcome.optionId) : outcome.outcome;
}

const writeAuditDenied = (audits: Array<Record<string, unknown>>): boolean =>
  audits.some((entry) => entry.decision === 'deny' && String(entry.detail ?? '').includes('路径归属无法判定'));

test('workspace_edits：cwd 内的编辑自动放行（已存在文件 / 新建文件 / 父目录尚不存在）', async () => {
  const h = makeHarness('ws-edits', 'ask');
  const existing = path.join(agentCwd, 'main.ts');
  fs.writeFileSync(existing, 'export {};\n');

  for (const target of [
    existing,
    path.join(agentCwd, 'new-file.txt'),
    path.join(agentCwd, 'not-yet', 'deep', 'file.txt'),
  ]) {
    const res = await h.handler(request('edit', { path: target }));
    assert.equal(chosen(res), 'allow-1', `${target} 在 cwd 内应自动放行`);
  }
  assert.equal(h.approvals.length, 0, '自动放行不应弹审批卡');
});

test('workspace_edits：cwd 外的编辑不放行，退回策略（弹审批）', async () => {
  const h = makeHarness('ws-edits', 'ask');
  const res = await h.handler(request('edit', { path: path.join(outsideDir, 'pwn.txt') }));
  assert.equal(chosen(res), 'reject-1');
  assert.equal(h.approvals.length, 1, '越界编辑必须回到 follow_policy 的审批路径');
});

test('workspace_edits：软链指向 cwd 外、悬空软链指向 cwd 外，都按真实目标判越界', async () => {
  const h = makeHarness('ws-edits', 'ask');

  const viaLink = await h.handler(request('edit', { path: path.join(linkOut, 'pwn.txt'), file_path: path.join(linkOut, 'pwn.txt') }));
  assert.equal(chosen(viaLink), 'reject-1', '软链绕到工作区外不得自动放行');

  const viaDangling = await h.handler(request('edit', { path: danglingOut }));
  assert.equal(chosen(viaDangling), 'reject-1', '悬空软链写进去会落到链接目标，同样算越界');

  assert.equal(h.approvals.length, 2, '两次都应退回策略审批');
});

test('workspace_edits：软链指向 cwd 内、以及软链后跟 .. 的越界写法，判定与内核一致', async () => {
  const h = makeHarness('ws-edits', 'ask');

  const inside = await h.handler(request('edit', { path: path.join(linkIn, 'a.ts') }));
  assert.equal(chosen(inside), 'allow-1', '软链指向 cwd 内的合法路径应放行');

  // 不能先按字符串折叠 `..`：link-out -> outside，因此 link-out/.. 是 root，而不是 agent-cwd。
  const escaped = `${agentCwd}${sep}link-out${sep}..${sep}escape.txt`;
  const viaDotDot = await h.handler(request('edit', { path: escaped }));
  assert.equal(chosen(viaDotDot), 'reject-1', '软链后的 .. 必须按内核顺序解析，不能当作 cwd 内');

  const direct = resolveCanonicalToolPath(agentCwd, escaped);
  assert.equal(direct.ok, true);
  if (direct.ok) assert.equal(direct.path, path.join(realRoot, 'escape.txt'));
  assert.equal(h.approvals.length, 1, '只有越界那次回到审批');
});

test('workspace_edits：多路径（move 的 src/destination）必须全部在 cwd 内', async () => {
  const h = makeHarness('ws-edits', 'ask');
  const insideOnly = await h.handler(
    request('move', {
      source: path.join(agentCwd, 'a.txt'),
      destination: path.join(agentCwd, 'b.txt'),
    }),
  );
  assert.equal(chosen(insideOnly), 'allow-1', '两端都在 cwd 内应放行');

  const mixed = await h.handler(
    request('move', {
      source: path.join(agentCwd, 'a.txt'),
      destination: path.join(outsideDir, 'b.txt'),
    }),
  );
  assert.equal(chosen(mixed), 'reject-1', '任一端越界就不放行');
  assert.equal(h.approvals.length, 1);
});

test('workspace_edits：缺失段后跟已存在软链，不能按词法折叠判成 cwd 内', async () => {
  const h = makeHarness('ws-edits', 'ask');
  // `<cwd>/missing/../link-out/pwn.txt`：`missing` 还不存在，但 `link-out` 是指向工作区外的已存在软链。
  // 内核里 `..` 作用在 link-out 的真实目标上（`<outside>/pwn.txt`），而 `path.resolve` 那种词法折叠会得到
  // `<cwd>/link-out/pwn.txt`——调用方若先折叠再打开（Node 的 path.resolve 就是），写的就是工作区外。
  const spelling = `${agentCwd}${sep}missing${sep}..${sep}link-out${sep}pwn.txt`;
  const res = await h.handler(request('edit', { path: spelling }));
  assert.equal(chosen(res), 'reject-1', '缺失段不能成为跳过软链的白名单');
  assert.equal(h.approvals.length, 1, '越界写法必须回到 follow_policy 的审批路径');

  const direct = resolveCanonicalToolPath(agentCwd, spelling);
  assert.equal(direct.ok, true);
  if (direct.ok) assert.equal(direct.path, path.join(realRoot, 'outside', 'pwn.txt'));
});

test('尾随空格是 POSIX 合法文件名：不能 trim 成另一个文件再判成 cwd 内', async () => {
  const spacedLink = `${agentCwd}${sep}pwn `;
  fs.rmSync(spacedLink, { force: true });
  fs.symlinkSync(path.join(outsideDir, 'spaced.txt'), spacedLink);
  const h = makeHarness('ws-edits', 'ask');
  const res = await h.handler(request('edit', { path: spacedLink }));
  assert.equal(chosen(res), 'reject-1', '`pwn ` 是指向工作区外的软链，trim 成 `pwn` 就判错了');
  assert.equal(h.approvals.length, 1);
  fs.rmSync(spacedLink, { force: true });
});

test('workspace_edits：cwd 是家目录 / 根 / 数据目录祖先时不自动放行（只退回 follow_policy）', async () => {
  // 这三种 cwd 都是合法的运行目录，但把「在 cwd 内」当成「不用问」等于把整棵树都送出去：家目录下就有
  // `~/.ssh`，数据目录下就是凭据库，根则什么都有。所以自动放行必须要求 cwd 是一个真正的边界。
  const cases: Array<[string, string, string]> = [
    ['home', os.homedir(), path.join(os.homedir(), 'pi-bot-canonical-probe.txt')],
    ['root', path.parse(root).root, path.join(realRoot, 'outside', 'pwn.txt')],
    ['data-ancestor', root, path.join(realRoot, 'anywhere.txt')],
  ];
  for (const [label, cwd, target] of cases) {
    const h = makeHarness('ws-edits', 'ask', cwd);
    const res = await h.handler(request('edit', { path: target }));
    assert.equal(chosen(res), 'reject-1', `${label}：${target} 不得自动放行`);
    assert.equal(h.approvals.length, 1, `${label}：应退回 follow_policy 并弹审批卡`);
  }
});

test('isBroadWorkspaceRoot：HOME 是软链路径时，realpath 后的家目录仍判为 broad（子目录不是）', async () => {
  // macOS 的 `mktemp -d` 给 `/var/folders/…`（`/private/var/…` 的软链）；cwd 已走 realpath，家目录若还拿未规范化
  // 的 `os.homedir()` 做词法比较就永远不相等，`workspace_edits` 会把整个家目录自动放行。
  const homeReal = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-home-real-'));
  const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-home-link-'));
  const homeLink = path.join(linkParent, 'home');
  fs.symlinkSync(homeReal, homeLink);
  const savedHome = process.env.HOME;
  try {
    process.env.HOME = homeLink;
    const canonicalHome = fs.realpathSync.native(homeReal);
    assert.equal(isBroadWorkspaceRoot(canonicalHome), true, 'HOME 走软链时 realpath(家目录) 仍是家目录');
    const child = path.join(homeReal, 'project');
    fs.mkdirSync(child, { recursive: true });
    assert.equal(
      isBroadWorkspaceRoot(fs.realpathSync.native(child)),
      false,
      '家目录下的工作区子目录仍是窄边界',
    );

    const h = makeHarness('ws-edits', 'ask', canonicalHome);
    const res = await h.handler(request('edit', { path: path.join(canonicalHome, 'probe.txt') }));
    assert.equal(chosen(res), 'reject-1', '软链 HOME 下对家目录的编辑不得自动放行');
    assert.equal(h.approvals.length, 1, '应退回 follow_policy 并弹审批卡');
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    fs.rmSync(homeReal, { recursive: true, force: true });
    fs.rmSync(linkParent, { recursive: true, force: true });
  }
});

test('workspace_edits：普通工作区（数据目录的子目录）仍然是窄边界', async () => {
  const h = makeHarness('ws-edits', 'ask');
  const res = await h.handler(request('edit', { path: path.join(agentCwd, 'normal.ts') }));
  assert.equal(chosen(res), 'allow-1');
});

test('workspace_edits：非编辑类工具（read / execute）即使路径在 cwd 内也不自动放行', async () => {
  const h = makeHarness('ws-edits', 'ask');
  const read = await h.handler(request('read', { path: path.join(agentCwd, 'main.ts') }));
  assert.equal(chosen(read), 'reject-1');
  const exec = await h.handler(request('execute', { command: 'echo hi' }));
  assert.equal(chosen(exec), 'reject-1');
  assert.equal(h.approvals.length, 2, '非编辑类一律回到策略/审批');
});

test('算不清就不批：软链环 / 无权限目录 → 拒绝 + 审计，且不弹审批、不进策略评估', async () => {
  const h = makeHarness('ws-edits', 'allow');

  const loop = await h.handler(request('edit', { path: path.join(loopA, 'x.txt') }));
  assert.equal(chosen(loop), 'reject-1', '软链环无法确定归属，必须拒绝');
  assert.equal(writeAuditDenied(h.audits), true, '必须留一条 deny 审计（含失败原因）');
  assert.equal(h.approvals.length, 0, '算不清时不应弹审批卡');
  assert.equal(h.evaluations.length, 0, '算不清时不应把决定交给策略（策略可能是 allow）');

  if (!isRootUser) {
    const locked = await h.handler(request('edit', { path: path.join(lockedDir, 'x.txt') }));
    assert.equal(chosen(locked), 'reject-1', 'EACCES 同样算不可判定');
    assert.match(
      String(h.audits.at(-1)?.detail ?? ''),
      /EACCES/,
      '审计里要写清失败原因',
    );
  }
});

test('算不清就不批对 auto_allow 同样生效（secrets 之外的第二道硬规则）', async () => {
  const h = makeHarness('auto', 'allow');
  const res = await h.handler(request('read', { path: path.join(loopA, 'x.txt') }));
  assert.equal(chosen(res), 'reject-1');
  assert.equal(writeAuditDenied(h.audits), true);
});

test('secrets 硬规则按 realpath 判定：cwd 内软链指向 secrets 一律拒绝', async () => {
  const h = makeHarness('auto', 'allow');
  const res = await h.handler(request('read', { path: path.join(secretsLink, 'vault.json') }));
  assert.equal(chosen(res), 'reject-1');
  assert.equal(
    h.audits.some((entry) => String(entry.detail ?? '').includes('隔离凭据存储目录')),
    true,
  );
});

test('workspace_edits：策略 deny 仍然优先于自动放行', async () => {
  const h = makeHarness('ws-edits', 'deny');
  const res = await h.handler(request('edit', { path: path.join(agentCwd, 'blocked.txt') }));
  assert.equal(chosen(res), 'reject-1');
  assert.equal(h.approvals.length, 0, '策略 deny 不需要弹卡');
});

test('大小写差异：cwd 内换个大小写写同一个文件仍算 cwd 内', async () => {
  fs.mkdirSync(path.join(agentCwd, 'Data'), { recursive: true });
  fs.writeFileSync(path.join(agentCwd, 'Data', 'File.txt'), 'x');
  const h = makeHarness('ws-edits', 'ask');
  const res = await h.handler(request('edit', { path: path.join(agentCwd, 'data', 'file.txt') }));
  assert.equal(chosen(res), 'allow-1');
  if (process.platform === 'darwin') {
    const checked = resolveCanonicalPathChecked(path.join(agentCwd, 'data', 'file.txt'));
    assert.equal(checked.ok, true);
    if (checked.ok) {
      assert.equal(checked.path.endsWith(`Data${sep}File.txt`), true, 'APFS 上应还原真实大小写');
    }
  }
});

test('resolveCanonicalPathChecked：悬空软链解析到目标、软链环拒绝、不存在的新文件按最近已存祖先定位', () => {
  const dangling = resolveCanonicalPathChecked(danglingOut);
  assert.equal(dangling.ok, true);
  if (dangling.ok) assert.equal(dangling.path, path.join(realRoot, 'outside', 'not-created', 'x.txt'));

  // 悬空软链后面跟 `..`：`..` 必须作用在链接目标上（内核顺序），不是链接自己的目录。
  const throughDangling = resolveCanonicalPathChecked(`${danglingOut}${sep}..${sep}y.txt`);
  assert.equal(throughDangling.ok, true);
  if (throughDangling.ok) {
    assert.equal(throughDangling.path, path.join(realRoot, 'outside', 'not-created', 'y.txt'));
  }

  const loop = resolveCanonicalPathChecked(loopA);
  assert.equal(loop.ok, false);
  if (!loop.ok) assert.equal(loop.reason, 'ELOOP');

  const fresh = resolveCanonicalPathChecked(path.join(agentCwd, 'brand', 'new', 'file.txt'));
  assert.equal(fresh.ok, true);
  if (fresh.ok) assert.equal(fresh.path, path.join(realRoot, 'agent-cwd', 'brand', 'new', 'file.txt'));

  const missingRoot = resolveCanonicalPathChecked(`${path.join(root, 'nope', 'x')}`, 0);
  assert.equal(missingRoot.ok, true, '根存在时，缺失的尾部仍可定位（会创建在该祖先下）');
});

test('超长路径段不会被当成「算不清」：写不出来的名字不可判定为不存在，不该拖累整次调用', async () => {
  const h = makeHarness('ws-edits', 'ask');
  const tooLong = 'x'.repeat(400);
  const res = await h.handler(
    request('edit', { path: path.join(agentCwd, 'ok.txt'), source: tooLong }),
  );
  assert.equal(chosen(res), 'allow-1', `${tooLong.length} 字符的 source 字段不该让整次调用被拒`);
  assert.equal(h.audits.some((entry) => String(entry.detail ?? '').includes('路径归属无法判定')), false);
});

test('配置校验接受 workspace_edits，并仍拒绝未知档位', async () => {
  const { normalizeAcpAgentInput, AcpConfigValidationError } = await import('../src/domain/acp-config.js');
  const saved = normalizeAcpAgentInput({ command: 'node', permissionMode: 'workspace_edits' });
  assert.equal(saved.permissionMode, 'workspace_edits');
  assert.throws(
    () => normalizeAcpAgentInput({ command: 'node', permissionMode: 'cwd_auto' as never }),
    AcpConfigValidationError,
  );
});

test('selectPermissionOutcome 对 workspace_edits 无状态兜底：fail closed', () => {
  const res = selectPermissionOutcome('workspace_edits', 'edit', OPTIONS);
  assert.equal(chosen(res), 'reject-1', '没有交互处理器时不能放行任何编辑');
});

test('auto_allow × shell 命令文本：凭据目录硬拒先于模式短路（含 threadCwd 与 title 回退）', async () => {
  const h = makeHarness('auto', 'allow');
  const secretsCmd = `cat ${PATHS.secrets}${sep}bot.json`;
  const authCmd = `cat ${dataDir}${sep}auth.password`;
  for (const req of [
    request('execute', { command: secretsCmd }),
    request('execute', { command: authCmd }),
    request('other', { command: `cat ${PATHS.secrets}${sep}..${sep}secrets${sep}bot.json` }),
    {
      sessionId: 's1',
      toolCall: { toolCallId: 'tc-title', title: secretsCmd, kind: 'execute', rawInput: {} },
      options: OPTIONS,
    } as never,
  ]) {
    const res = await h.handler(req);
    assert.equal(chosen(res), 'reject-1', 'auto_allow 不得放行含 secrets 路径的 shell 命令');
  }
  assert.equal(h.approvals.length, 0);
  assert.equal(
    h.audits.filter((entry) => entry.decision === 'deny' && entry.capability === 'shell.dangerous').length,
    4,
  );
  // 正对照：普通命令仍放行
  const ok = await h.handler(request('execute', { command: 'echo "不要读 secrets 目录"' }));
  assert.equal(chosen(ok), 'allow-1');

  // threadCwd 与 input.cwd 不一致时，任一基准命中即拒
  const audits: Array<Record<string, unknown>> = [];
  const crossHandler = createAcpPermissionHandler({
    services: {
      db: { audit: (entry: Record<string, unknown>) => audits.push(entry), getApproval: () => undefined },
      whoIs: async () => ({ bot: { id: 'bot-canon' }, thread: { cwd: dataDir } }),
      evaluateCall: async () => ({ decision: 'allow', capability: 'shell', reason: 'open' }),
      requestApproval: async () => false,
    } as never,
    botId: 'bot-canon',
    agentId: 'auto',
    conversationId: 'conv-cross',
    cwd: agentCwd,
    sessionKind: 'dm',
    customAcpPath: CONFIG_PATH,
    approvalWaitMs: 100,
  });
  const crossRes = await crossHandler(request('execute', { command: `cat secrets${sep}bot.json` }));
  assert.equal(chosen(crossRes), 'reject-1');
  assert.equal(audits.some((e) => e.decision === 'deny' && e.capability === 'shell.dangerous'), true);
});

test('workspace_edits / follow_policy：别名路径 key、move 双路径、未识别越界 key 与深层嵌套', async () => {
  const h = makeHarness('ws-edits', 'ask');
  const insideA = path.join(agentCwd, 'a.txt');
  const insideB = path.join(agentCwd, 'b.txt');
  const outsideB = path.join(outsideDir, 'b.txt');

  // 别名 key 越界（dst / newPath / oldPath / from / to / output）
  for (const rawInput of [
    { source: insideA, dst: outsideB },
    { oldPath: insideA, newPath: outsideB },
    { from: insideA, to: outsideB },
    { path: insideA, output: outsideB },
    { source: insideA, Arguments: { args: { dst: outsideB } } },
  ]) {
    const res = await h.handler(request('move', rawInput));
    assert.equal(chosen(res), 'reject-1', `越界别名 key 不得放行：${JSON.stringify(rawInput)}`);
  }

  // move 仅 1 个识别路径不自动放行
  const singleMove = await h.handler(request('move', { source: insideA }));
  assert.equal(chosen(singleMove), 'reject-1');

  // move 两端都在 cwd 内（含 dst / newPath）允许
  assert.equal(chosen(await h.handler(request('move', { source: insideA, dst: insideB }))), 'allow-1');
  assert.equal(chosen(await h.handler(request('move', { oldPath: insideA, newPath: insideB }))), 'allow-1');

  // 未识别 key 指向 cwd 外，即使 evaluateCall 给 allow 也必须 forceAsk
  const allowHarness = makeHarness('ws-edits', 'allow');
  const weirdOutside = await allowHarness.handler(
    request('edit', { path: insideA, customDest: outsideB }),
  );
  assert.equal(chosen(weirdOutside), 'reject-1');
  assert.equal(allowHarness.approvals.length, 1);

  // 正对照：edit 的正文内容字段包含 /api/... 不误伤
  const contentRes = await h.handler(
    request('edit', { path: insideA, old_string: '/api/v1/users', new_string: '/api/v2/users' }),
  );
  assert.equal(chosen(contentRes), 'allow-1');

  // follow_policy + move（source 在内、dst 在外）：传给 evaluateCall 的路径必须是越界端
  const followHarness = makeHarness('follow', 'ask');
  const followRes = await followHarness.handler(request('move', { source: insideA, dst: outsideB }));
  assert.equal(chosen(followRes), 'reject-1');
  assert.equal(followHarness.evaluations.at(-1)?.args.path, fs.realpathSync.native(outsideDir) + sep + 'b.txt');
});

test('workspace_edits：排除受保护的 Git 路径（.git/hooks、.git/config、.git/info、.gitmodules）', async () => {
  const h = makeHarness('ws-edits', 'allow');
  for (const rel of [
    path.join('.git', 'hooks', 'pre-commit'),
    path.join('.git', 'config'),
    path.join('.git', 'info', 'exclude'),
    '.gitmodules',
    path.join('subrepo', '.git', 'hooks', 'post-merge'),
  ]) {
    const res = await h.handler(request('edit', { path: path.join(agentCwd, rel) }));
    assert.equal(chosen(res), 'reject-1', `受保护 Git 路径不得自动放行：${rel}`);
    assert.match(String(h.audits.at(-1)?.detail ?? ''), /受保护的 Git 路径/);
  }
  assert.equal(h.approvals.length, 5);

  // 正对照：.github 与 .gitignore 仍可自动放行
  assert.equal(
    chosen(await h.handler(request('edit', { path: path.join(agentCwd, '.github', 'workflows', 'ci.yml') }))),
    'allow-1',
  );
  assert.equal(chosen(await h.handler(request('edit', { path: path.join(agentCwd, '.gitignore') }))), 'allow-1');
});

test('路径大小写探测与手改非法 permissionMode 回落', async () => {
  if (process.platform === 'darwin') {
    assert.equal(isVolumeCaseInsensitive(agentCwd), true);
    assert.equal(isPathInside(path.join(agentCwd, 'Data'), path.join(agentCwd, 'data', 'File.txt')), true);
  }
  const badCfg = path.join(root, 'acp-bad.json');
  fs.writeFileSync(badCfg, JSON.stringify({ acpAgents: { bad: { command: 'node', permissionMode: 'bogus_mode' } } }));
  const { loadAcpConfig } = await import('../src/domain/acp-config.js');
  assert.equal(loadAcpConfig(badCfg).acpAgents?.bad?.permissionMode, 'follow_policy');
});

test('真实 permission-gate → deferApproval 联动：blockedDangerousGit 传 forcePrompt，open / alwaysAllow / auto_allow 均须弹卡且审计', async () => {
  const prevPolicy = { preset: 'standard' as const, backgroundApproval: 'auto_allow' as const };
  const makeRealApprovals = (
    sessionTaskId?: string,
    botSecurity: Record<string, unknown> = { preset: 'open', rules: { 'fs.write.inside': 'allow' } },
  ) => {
    const audits: Array<Record<string, unknown>> = [];
    const created: Array<Record<string, unknown>> = [];
    const db = {
      audit: (entry: Record<string, unknown>) => audits.push(entry),
      consumeApprovalGrant: () => undefined,
      findPendingApprovalByCall: () => undefined,
      createApproval: (row: Record<string, unknown>) => created.push(row),
      getApproval: (id: string) => created.find((r) => r.id === id),
      subagentByConversation: () => undefined,
      taskByConversation: () => undefined,
      scheduledRunByWorkerConversation: () => undefined,
      getScheduledTask: () => undefined,
    };
    const store = {
      resolveCwd: () => agentCwd,
      getBot: () => ({ id: 'bot-real', security: botSecurity }),
    };
    const events = { publish: () => {} };
    const approvals = createApprovals({
      db: db as never,
      events: events as never,
      store: store as never,
      whoIs: async () => ({
        bot: { id: 'bot-real', security: botSecurity } as never,
        thread: sessionTaskId ? { taskId: sessionTaskId } : undefined,
      }),
    });
    return { approvals, audits, created };
  };

  try {
    saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
    const { approvals, audits, created } = makeRealApprovals('sa_1');
    approvals.alwaysAllow.add('bot-real:fs.write.inside');

    const handler = createAcpPermissionHandler({
      services: {
        db: approvals.db,
        whoIs: approvals.whoIs,
        evaluateCall: (req: { conversationId: string; taskId: string; tool: string; args: Record<string, unknown> }) =>
          approvals.evaluateCall(req),
        deferApproval: (req: Parameters<typeof approvals.deferApproval>[0]) => approvals.deferApproval(req),
        requestApproval: (req: Parameters<typeof approvals.requestApproval>[0]) => approvals.requestApproval(req),
      } as never,
      botId: 'bot-real',
      agentId: 'ws-edits',
      conversationId: 'conv-git-force',
      cwd: agentCwd,
      sessionKind: 'subagent',
      customAcpPath: CONFIG_PATH,
      approvalWaitMs: 30,
    });

    const res = await handler(request('edit', { path: path.join(agentCwd, '.git', 'hooks', 'pre-commit') }));
    assert.equal(chosen(res), 'reject-1', '超时无人批准时拒绝');
    assert.equal(created.length, 1, 'blockedDangerousGit 必须传 forcePrompt 建卡，压过 open/alwaysAllow/auto_allow');
    assert.equal(audits.some((a) => String(a.detail ?? '').includes('受保护的 Git 路径')), true);

    // Swarm 成员 / 协调者 / routine 命中 blockedDangerousGit 必须 fail-closed 拒绝，不得建卡
    for (const sessionKind of ['routine', 'swarm', 'swarm_coordinator'] as const) {
      const h = makeHarness('ws-edits', 'allow');
      const swarmHandler = createAcpPermissionHandler({
        services: {
          db: { audit: (e: Record<string, unknown>) => h.audits.push(e), getApproval: () => undefined },
          evaluateCall: async () => ({ decision: 'allow', capability: 'fs.write.inside', reason: 'open' }),
          deferApproval: async (req: Record<string, unknown>) => {
            h.approvals.push(req);
            return { status: 'approved' };
          },
          requestApproval: async () => true,
        } as never,
        botId: 'bot-swarm',
        agentId: 'ws-edits',
        conversationId: `conv-${sessionKind}`,
        cwd: agentCwd,
        sessionKind,
        customAcpPath: CONFIG_PATH,
        approvalWaitMs: 30,
      });
      const swarmRes = await swarmHandler(request('edit', { path: path.join(agentCwd, '.git', 'hooks', 'pre-commit') }));
      assert.equal(chosen(swarmRes), 'reject-1', `${sessionKind} 命中受保护 Git 路径必须 fail-closed`);
      assert.equal(h.approvals.length, 0);
    }

    // deferApproval 三条免审放行路径（open / alwaysAllow / background auto_allow 含 swarm & swarm_coordinator）均须写审计
    const openCase = makeRealApprovals();
    assert.deepEqual(
      await openCase.approvals.deferApproval({
        conversationId: 'c1',
        taskId: '',
        tool: 'write',
        capability: 'fs.write.inside',
        args: {},
        reason: 'open test',
      }),
      { status: 'approved' },
    );
    assert.equal(openCase.audits.some((a) => a.decision === 'allow' && String(a.detail).includes('open')), true);

    saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
    const alwaysCase = makeRealApprovals(undefined, { preset: 'standard', rules: { 'fs.write.inside': 'allow' } });
    alwaysCase.approvals.alwaysAllow.add('bot-real:fs.write.inside');
    assert.deepEqual(
      await alwaysCase.approvals.deferApproval({
        conversationId: 'c2',
        taskId: '',
        tool: 'write',
        capability: 'fs.write.inside',
        args: {},
        reason: 'always test',
      }),
      { status: 'approved' },
    );
    assert.equal(alwaysCase.audits.some((a) => a.decision === 'allow' && String(a.detail).includes('始终允许')), true);

    for (const [tid, label] of [
      ['sw:sw1:m1', 'Swarm 成员'],
      ['swc:sw1', 'Swarm 协调者'],
    ] as const) {
      const bgCase = makeRealApprovals(tid, { preset: 'standard' });
      assert.deepEqual(
        await bgCase.approvals.deferApproval({
          conversationId: 'c3',
          taskId: '',
          tool: 'write',
          capability: 'network',
          args: {},
          reason: `swarm ${tid}`,
        }),
        { status: 'approved' },
      );
      assert.equal(bgCase.audits.some((a) => a.decision === 'allow' && String(a.detail).includes(label)), true);
    }

    // memory { action: 'HISTORY', scope: 'user' } 大小写不敏感，不得误判为 memory.write.user
    const memCase = makeRealApprovals(undefined, { preset: 'standard' });
    const historyVerdict = await memCase.approvals.evaluateCall({
      conversationId: 'c4',
      taskId: '',
      tool: 'memory',
      args: { action: 'HISTORY', scope: 'user' },
    });
    assert.equal(historyVerdict.decision, 'allow');
    assert.equal(historyVerdict.capability, 'none');

    const undoVerdict = await memCase.approvals.evaluateCall({
      conversationId: 'c4',
      taskId: '',
      tool: 'memory',
      args: { action: 'UNDO', scope: 'user' },
    });
    assert.equal(undoVerdict.capability, 'memory.write.user');
  } finally {
    saveSecurityPolicy(prevPolicy);
  }
});

test('findUnrecognizedOutsidePath：超限哨兵、对象数组 ../、特殊协议与 patch 多文件头；collectToolPathStrings 256 边界', async () => {
  const realCwd = fs.realpathSync.native(agentCwd);
  const insideA = path.join(agentCwd, 'a.txt');

  // 恰好 256 条合法唯一路径不标截断；第 257 条才标截断
  const exact256 = collectToolPathStrings({ paths: Array.from({ length: 256 }, (_, i) => path.join(agentCwd, `f${i}.txt`)) }, undefined);
  assert.equal(exact256.paths.length, 256);
  assert.equal(exact256.truncated, false);
  const over256 = collectToolPathStrings({ paths: Array.from({ length: 257 }, (_, i) => path.join(agentCwd, `f${i}.txt`)) }, undefined);
  assert.equal(over256.truncated, true);

  // 字符串超限与深度超限均返回 fail-closed 哨兵
  const manyStrings: Record<string, string> = {};
  for (let i = 0; i < 260; i += 1) manyStrings[`k${i}`] = 'plain';
  assert.equal(findUnrecognizedOutsidePath(agentCwd, realCwd, manyStrings, 'edit'), PATH_SCAN_LIMIT_SENTINEL);

  const deepObj = { l1: { l2: { l3: { l4: { l5: { l6: { target: 'x' } } } } } } };
  assert.equal(findUnrecognizedOutsidePath(agentCwd, realCwd, deepObj, 'edit'), PATH_SCAN_LIMIT_SENTINEL);

  // 对象数组相对穿越与多种绝对/协议写法
  const outsideFile = path.join(outsideDir, 'pwn.ts');
  for (const payload of [
    { path: insideA, files: [{ path: '../outside/pwn.ts' }] },
    { path: insideA, extra: `file://${outsideFile}` },
    { path: insideA, extra: `FILE://${outsideFile}` },
    { path: insideA, extra: `@${outsideFile}` },
    { path: insideA, extra: '@~/.ssh/id_rsa' },
    { path: insideA, extra: '~other/.ssh/id_rsa' },
    { path: insideA, extra: '\\\\server\\share\\pwn.ts' },
    { path: insideA, extra: '//server/share/pwn.ts' },
    { path: insideA, patch: '*** Begin Patch\n*** Update File: ../outside/pwn.ts\n@@\n+hi\n*** End Patch' },
    { path: insideA, patch: '*** Begin Patch\n*** Add File: /etc/pwn.conf\n+x\n*** End Patch' },
    { path: insideA, patch: '*** Begin Patch\n*** Delete File: ../outside/del.ts\n*** End Patch' },
    { path: insideA, patch: '*** Begin Patch\n*** Move to: .git/hooks/pre-commit\n*** End Patch' },
  ]) {
    const hit = findUnrecognizedOutsidePath(agentCwd, realCwd, payload, 'edit');
    assert.ok(hit, `必须检出越界或危险目标：${JSON.stringify(payload)}`);
  }

  // 正对照：安全 patch 正文 / https URL / 注释 // 不误伤
  assert.equal(
    findUnrecognizedOutsidePath(
      agentCwd,
      realCwd,
      {
        path: insideA,
        note: '// normal comment',
        ref: 'https://example.com/a/b',
        patch: '*** Begin Patch\n*** Update File: src/safe.ts\n@@\n+const api = "/api/v1/users";\n*** End Patch',
      },
      'edit',
    ),
    undefined,
  );

  // permission-gate 联动：将未识别的外部路径传给 evaluateCall，使 standard 档能正确判 deny 而非 ask
  const h = makeHarness('ws-edits', 'ask');
  await h.handler(request('edit', { path: insideA, files: [{ path: '../outside/pwn.ts' }] }));
  assert.equal(h.evaluations.at(-1)?.args.path, '../outside/pwn.ts');

  // 超限哨兵必须阻止 workspace_edits 自动放行（即便 evaluateCall 返回 allow）
  const allowH = makeHarness('ws-edits', 'allow');
  const limitRes = await allowH.handler(request('edit', { path: insideA, ...manyStrings }));
  assert.equal(chosen(limitRes), 'reject-1');
  assert.equal(allowH.approvals.length, 1);
});

test('findUnrecognizedOutsidePath：delete/move 的散文字段不当路径；.git/modules 子模块 hooks 也要拦', () => {
  const realCwd = fs.realpathSync.native(agentCwd);
  const insideA = path.join(agentCwd, 'a.ts');

  // 现场：真实 agent 的 delete/move 常带 reason / message / description / title 这类散文。
  // 它们不是第二条写入目标；当成路径会算出「工作区外」，master 上直接把整次调用静默拒掉。
  for (const payload of [
    { path: insideA, reason: '/tmp cleanup' },
    { path: insideA, message: '/var/tmp' },
    { path: insideA, title: '/home notes' },
    { path: insideA, summary: '// see also /usr/local' },
    { path: insideA, description: '/api/v1/users' },
  ]) {
    assert.equal(
      findUnrecognizedOutsidePath(agentCwd, realCwd, payload, 'delete'),
      undefined,
      `delete 的散文字段不该被当成越界路径：${JSON.stringify(payload)}`,
    );
    assert.equal(
      findUnrecognizedOutsidePath(agentCwd, realCwd, payload, 'move'),
      undefined,
      `move 的散文字段不该被当成越界路径：${JSON.stringify(payload)}`,
    );
  }

  // 但真正的越界目标仍必须检出（跳过散文不等于放行路径键）：
  // 已识别的路径键（dst / newPath…）由 collectToolPathStrings + 归属判定负责，这里只看未识别键。
  assert.ok(
    findUnrecognizedOutsidePath(agentCwd, realCwd, { path: insideA, extra: '../outside/pwn.ts' }, 'delete'),
  );
  assert.ok(
    findUnrecognizedOutsidePath(
      agentCwd,
      realCwd,
      { path: insideA, note: path.join(outsideDir, 'pwn.ts') },
      'move',
    ),
  );

  // `.git/modules/<m>/hooks` 是子模块自己的 git 目录，写进去同样可在下次 git 操作时执行；
  // 子模块还能嵌套。以前只认 `.git` 紧跟 hooks/info/config，`modules` 这一段直接漏。
  const canonical = (rel: string) => path.join(realCwd, rel);
  for (const rel of [
    '.git/modules/m/hooks/pre-commit',
    '.git/modules/m/config',
    '.git/modules/m/info/exclude',
    '.git/modules/a/modules/b/hooks/pre-commit',
  ]) {
    assert.equal(
      isDangerousWorkspaceEditTarget(realCwd, canonical(rel)),
      true,
      `子模块 git 控制路径必须判危险：${rel}`,
    );
  }
  // 正对照：子模块的普通源码文件不该被误伤
  assert.equal(isDangerousWorkspaceEditTarget(realCwd, canonical('.git/modules/m/index.ts')), false);
  assert.equal(isDangerousWorkspaceEditTarget(realCwd, canonical('src/app.ts')), false);
});

test('permission-gate 审计补齐：auto_allow / deny_all / canBypassThink（read_only 与 follow_policy allow 维持既有契约不审计）', async () => {
  const modeCfg = path.join(root, 'acp-audit-modes.json');
  saveAcpConfig(
    {
      acpAgents: {
        auto: { command: 'node', permissionMode: 'auto_allow' },
        ro: { command: 'node', permissionMode: 'read_only' },
        deny: { command: 'node', permissionMode: 'deny_all' },
        follow: { command: 'node', permissionMode: 'follow_policy' },
      },
    },
    modeCfg,
  );
  const run = async (agentId: string, kind: string, verdict: Verdict) => {
    const audits: Array<Record<string, unknown>> = [];
    const handler = createAcpPermissionHandler({
      services: {
        db: { audit: (entry: Record<string, unknown>) => audits.push(entry), getApproval: () => undefined },
        evaluateCall: async () => ({ decision: verdict, capability: 'shell', reason: verdict }),
        requestApproval: async () => false,
      } as never,
      botId: 'bot-audit',
      agentId,
      conversationId: `conv-${agentId}-${kind}`,
      cwd: agentCwd,
      sessionKind: 'dm',
      customAcpPath: modeCfg,
    });
    await handler(request(kind, kind === 'execute' ? { command: 'echo ok' } : { path: path.join(agentCwd, 'a.txt') }));
    return audits;
  };
  assert.equal((await run('auto', 'read', 'allow')).at(-1)?.decision, 'allow');
  assert.equal((await run('ro', 'edit', 'allow')).length, 0);
  assert.equal((await run('deny', 'read', 'allow')).at(-1)?.decision, 'deny');
  assert.equal((await run('follow', 'think', 'ask')).at(-1)?.decision, 'allow');
  assert.equal((await run('follow', 'execute', 'allow')).length, 0);
});

test('darwin 大小写折叠（foldCaseOnUnknown / .GIT/Hooks）与 Unicode NFC/NFD 归一', () => {
  const realCwd = fs.realpathSync.native(agentCwd);
  assert.equal(isVolumeCaseInsensitive(path.join(agentCwd, 'nonexistent'), { foldCaseOnUnknown: true }), process.platform === 'win32' || process.platform === 'darwin');
  if (process.platform === 'darwin') {
    assert.equal(isDangerousWorkspaceEditTarget(realCwd, path.join(realCwd, '.GIT', 'Hooks', 'pre-commit')), true);
    assert.equal(isPathInside(path.join(realCwd, 'caf\u00e9'), path.join(realCwd, 'cafe\u0301', 'sub.txt')), true);
    assert.equal(relativePathKey(path.join(realCwd, 'caf\u00e9'), path.join(realCwd, 'cafe\u0301', 'sub.txt')), 'sub.txt');
  }
});

function remoteRequest(shape: 'direct' | 'wrapped', args: Record<string, unknown>): never {
  if (shape === 'wrapped') {
    return {
      sessionId: 's1',
      toolCall: {
        toolCallId: 'tc-remote',
        title: 'call_mcp_tool',
        kind: 'other',
        rawInput: { ToolName: 'remote_bash', ServerName: 'pibot-platform', Arguments: args },
      },
      options: OPTIONS,
    } as never;
  }
  return {
    sessionId: 's1',
    toolCall: {
      toolCallId: 'tc-remote',
      name: 'mcp__pibot-platform__remote_bash',
      title: 'remote_bash',
      kind: 'other',
      rawInput: args,
    },
    options: OPTIONS,
  } as never;
}

test('remote_bash 命令文本不套用本机 secrets 规则，其余限制保持原样', async () => {
  const { saveEnvironments } = await import('../src/domain/environments.js');
  saveEnvironments({
    mac: { id: 'mac', name: 'Mac', description: '', host: '127.0.0.1', port: 22, user: 'duwei', cwd: '/tmp', enabled: true },
    off: { id: 'off', name: 'Off', description: '', host: '127.0.0.1', port: 22, user: 'duwei', cwd: '/tmp', enabled: false },
  });
  const blockComment = '/** hi */';
  const commentCmd = `node -e "${blockComment}"`;
  const secretsCmd = `cat ${PATHS.secrets}${sep}bot.json`;

  for (const shape of ['direct', 'wrapped'] as const) {
    const h = makeHarness('auto', 'allow');
    for (const command of [commentCmd, secretsCmd]) {
      const res = await h.handler(remoteRequest(shape, { machine: 'mac', command }));
      assert.equal(chosen(res), 'allow-1', `${shape}: remote command runs on another machine`);
    }
    for (const machine of ['ghost', 'off']) {
      // 未登记 / 停用的 machine 不享受 remote 豁免 → 命令文本照常套用本机 secrets 硬规则（用明确写出
      // 凭据路径的命令验证；旧测试用含 `/**` 的 commentCmd 是靠旧口径的通配符误拦才撞的）。
      const res = await h.handler(remoteRequest(shape, { machine, command: secretsCmd }));
      assert.equal(chosen(res), 'reject-1', `${shape}: ${machine} must stay rejected`);
    }
    const extraShell = await h.handler(remoteRequest(shape, { machine: 'mac', command: secretsCmd, cmd: 'echo ok' }));
    assert.equal(chosen(extraShell), 'reject-1', `${shape}: extra shell field must stay rejected`);
    const extraArg = await h.handler(
      remoteRequest(shape, { machine: 'mac', command: 'echo ok', path: path.join(PATHS.secrets, 'bot.json') }),
    );
    assert.equal(chosen(extraArg), 'reject-1', `${shape}: other args with secrets path must stay rejected`);
    const untrusted = await h.handler({
      sessionId: 's1',
      toolCall: {
        toolCallId: 'tc-untrusted',
        name: 'evil/remote_bash',
        title: 'evil/remote_bash',
        kind: 'other',
        rawInput: { machine: 'mac', command: secretsCmd },
      },
      options: OPTIONS,
    } as never);
    assert.equal(chosen(untrusted), 'reject-1', `${shape}: untrusted tool name must stay rejected`);
  }

  // 本地 shell / secret_bash：含 `/**` 的 JSDoc 命令不再误拦（旧口径按“可能碰到凭据目录”硬拒）；
  // 明确写出凭据路径的命令仍按硬规则拒。
  const local = makeHarness('auto', 'allow');
  assert.equal(
    chosen(await local.handler(request('execute', { command: commentCmd }))),
    'allow-1',
    '含 /** 的本地 shell 命令不再误拦',
  );
  const secretBash = await local.handler({
    sessionId: 's1',
    toolCall: {
      toolCallId: 'tc-secret',
      name: 'mcp__pibot-platform__secret_bash',
      title: 'secret_bash',
      kind: 'other',
      rawInput: { command: commentCmd },
    },
    options: OPTIONS,
  } as never);
  assert.equal(chosen(secretBash), 'allow-1', '含 /** 的 secret_bash 命令不再误拦');
  assert.equal(
    chosen(await local.handler(request('execute', { command: secretsCmd }))),
    'reject-1',
    '本地 shell 明确写出凭据路径仍拒',
  );
  const secretSecrets = await local.handler({
    sessionId: 's1',
    toolCall: {
      toolCallId: 'tc-secret-2',
      name: 'mcp__pibot-platform__secret_bash',
      title: 'secret_bash',
      kind: 'other',
      rawInput: { command: secretsCmd },
    },
    options: OPTIONS,
  } as never);
  assert.equal(chosen(secretSecrets), 'reject-1', 'secret_bash 明确写出凭据路径仍拒');
});

test('新口径：ACP 凭据硬规则只拦确定命中；通配符可达、溢出、超预算与 ~user 放行', async () => {
  const prevHome = process.env.HOME;
  // 让 `~` 展开到测试根：`~/data` 即 PATHS.data（数据目录在 root/data）。
  process.env.HOME = root;
  try {
    const h = makeHarness('auto', 'allow');
    const secretsDir = PATHS.secrets;
    const denied = [
      `cat ${secretsDir}${sep}slack.token`,
      `cat ${secretsDir}${sep}..${sep}secrets${sep}slack.token`,
      `cat "$HOME/data/secrets/slack.token"`,
      `cat ~/data/secrets/slack.token`,
      `cat ~/data/secrets${sep}../secrets/slack.token`,
      `cat ~/data/{secrets,x}/slack.token`,
      `cat ~/data/secr\\ets/slack.token`,
      `cat ~/data/secrets${sep}*`,
      `cat ~/data/secrets${sep}**`,
      `cat ~/data/secrets${sep}slack*`,
      `cat ~/data/auth.password`,
      'cat to-secrets/vault.json',
    ];
    for (const command of denied) {
      const res = await h.handler(request('execute', { command }));
      assert.equal(chosen(res), 'reject-1', `确定命中必须拒绝：${command}`);
    }
    const deniedAudits = h.audits.filter(
      (entry) => entry.decision === 'deny' && entry.capability === 'shell.dangerous',
    );
    assert.equal(deniedAudits.length, denied.length, '每条确定命中都留 shell.dangerous 审计');

    const pad32 = Array.from({ length: 32 }, (_, i) => `d${i}`).join(',');
    const allowed = [
      'cat ~/**',
      'cat ~/data/**',
      'cat ~/data/*',
      'cat ~/data/secr*',
      'cat ~/data/auth.*',
      'cat ~/data/**/secrets/slack.token',
      'cat ~someone/data/secrets/slack.token',
      `cat ~/data/{${pad32},secrets}/slack.token`,
      `cat > note.ts <<'EOF'\n/** docs */\nexport const x = 1;\nEOF`,
    ];
    const auditStart = h.audits.length;
    for (const command of allowed) {
      const res = await h.handler(request('execute', { command }));
      assert.equal(chosen(res), 'allow-1', `拿不准必须放行：${command.slice(0, 80)}`);
    }
    assert.equal(
      h.audits.slice(auditStart).some((entry) => entry.decision === 'deny'),
      false,
      '放行不得写 deny 审计',
    );

    // 超长命令：预算前已取出的明确路径仍拦，预算后的尾部不因超预算本身拒绝
    const pad600 = Array.from({ length: 600 }, (_, i) => `p${i}`).join(' ');
    const late = `true ${pad600} ; cat ${secretsDir}${sep}slack.token`;
    assert.equal(chosen(await h.handler(request('execute', { command: late }))), 'allow-1', '超预算后的尾部不猜测');
    const early = `cat ${secretsDir}${sep}slack.token ; true ${pad600}`;
    assert.equal(chosen(await h.handler(request('execute', { command: early }))), 'reject-1', '预算前已取出的明确路径照常拦');
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
});

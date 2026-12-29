import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-remote-relax-test-'));
const dataDir = path.join(testDir, 'data');
const localWorkspace = path.join(testDir, 'local-ws');
const remoteCwd = path.join(testDir, 'remote-cwd');
const outsideDir = path.join(testDir, 'outside');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(localWorkspace, { recursive: true });
fs.mkdirSync(remoteCwd, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { PATHS } = await import('../src/config.js');
const { platform } = await import('../src/server.js');
const { saveEnvironments } = await import('../src/domain/environments.js');
const { saveSecurityPolicy } = await import('../src/domain/security.js');
const { matchRemoteFileSecretPath } = await import('../src/domain/sensitive-path.js');
const { createRemoteSensitiveGuard } = await import('../src/plugins/coding/secrets-guard.js');
const { sanitizeRemoteGrepStderr, verifyRemoteCanonicalTarget } = await import('../src/plugins/remote-files.js');
const { createRemoteTools } = await import('../src/plugins/remote-tools.js');
const { precheckRemoteFileCall } = await import('../src/runtime/remote-file-approval.js');
const { analyzeToolCallRisk } = await import('../src/runtime/risk-classifier.js');
const { createAcpPermissionHandler } = await import('../src/runtime/acp/permission-gate.js');
const { AcpPlatformBridge } = await import('../src/runtime/acp-platform-bridge.js');

await platform.ready;

const services = (platform as any).services;
const originalGetRemoteExecutionEnv = services.environmentsPool.getRemoteExecutionEnv.bind(services.environmentsPool);

function makeTrapLocalEnv(): ExecutionEnv {
  return new Proxy({ id: 'node:local', cwd: localWorkspace } as unknown as ExecutionEnv, {
    get(_target, prop) {
      if (prop === 'id') return 'node:local';
      if (prop === 'cwd') return localWorkspace;
      return () => {
        throw new Error('local env must never be touched by remote_* tools');
      };
    },
  });
}

function wrapAsRemoteEnv(
  base: NodeExecutionEnv,
  envId: string,
  options?: { disableListFiles?: boolean; disableExec?: boolean },
): ExecutionEnv {
  return {
    id: envId,
    cwd: base.cwd,
    absolutePath: base.absolutePath.bind(base),
    joinPath: base.joinPath.bind(base),
    readTextFile: base.readTextFile.bind(base),
    readBinaryFile: base.readBinaryFile.bind(base),
    openBinaryReader: base.openBinaryReader.bind(base),
    openTextLineReader: base.openTextLineReader.bind(base),
    readTextLines: base.readTextLines.bind(base),
    writeFile: base.writeFile.bind(base),
    appendFile: base.appendFile.bind(base),
    truncateFile: base.truncateFile.bind(base),
    flushFile: base.flushFile.bind(base),
    flushDir: base.flushDir.bind(base),
    renameFile: base.renameFile.bind(base),
    fileInfo: base.fileInfo.bind(base),
    listDir: base.listDir.bind(base),
    listFiles: options?.disableListFiles ? undefined : base.listFiles?.bind(base),
    openFileSearch: base.openFileSearch?.bind(base),
    openDirReader: base.openDirReader?.bind(base),
    canonicalPath: base.canonicalPath.bind(base),
    exists: base.exists.bind(base),
    createDir: base.createDir.bind(base),
    remove: base.remove.bind(base),
    createTempDir: base.createTempDir.bind(base),
    createTempFile: base.createTempFile.bind(base),
    watch: base.watch.bind(base),
    exec: options?.disableExec ? undefined : base.exec.bind(base),
    cleanup: base.cleanup.bind(base),
  } as unknown as ExecutionEnv;
}

function seedEnvs() {
  saveEnvironments({
    'mock-dev': {
      id: 'mock-dev',
      name: 'Mock Dev',
      description: 'Dev box',
      host: '127.0.0.1',
      port: 2222,
      user: 'ubuntu',
      cwd: remoteCwd,
      enabled: true,
    },
    'mock-ro': {
      id: 'mock-ro',
      name: 'Mock RO',
      description: 'Read only',
      host: '127.0.0.1',
      port: 2222,
      user: 'ubuntu',
      cwd: remoteCwd,
      enabled: true,
      readOnly: true,
    },
  });
}

function textOf(res: { output?: Array<{ type: string; text?: string }> }): string {
  return (res.output ?? []).map((p) => p.text ?? '').join('\n');
}

async function callMcpTool(endpoint: { url: string; token: string }, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${endpoint.url}/tools/call`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${endpoint.token}`,
    },
    body: JSON.stringify({ name, arguments: args }),
  });
  if (!res.ok) return { isError: true, text: await res.text() };
  const body = (await res.json()) as { text?: string; isError?: boolean };
  return { isError: body.isError === true, text: body.text ?? '' };
}

beforeEach(() => {
  fs.rmSync(remoteCwd, { recursive: true, force: true });
  fs.rmSync(outsideDir, { recursive: true, force: true });
  fs.mkdirSync(remoteCwd, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(remoteCwd, 'hello.txt'), 'hello\n', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'ext.txt'), 'OUTSIDE_NEEDLE_1\n', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'ext.md'), '# outside\n', 'utf8');
  seedEnvs();
  saveSecurityPolicy({ preset: 'standard' });
  services.environmentsPool.getRemoteExecutionEnv = (cfg: { id: string; cwd: string }) =>
    wrapAsRemoteEnv(new NodeExecutionEnv({ cwd: cfg.cwd }), `pi-env:${cfg.id}`);
});

after(async () => {
  services.environmentsPool.getRemoteExecutionEnv = originalGetRemoteExecutionEnv;
  await platform.stop();
  fs.rmSync(testDir, { recursive: true, force: true });
});

test('cwd 外绝对路径与 ../ 读写编辑和搜索放行，standard 预设能力归 *.inside 且为 allow', async () => {
  const tools = createRemoteTools(services);
  const trapApi = { env: makeTrapLocalEnv() } as never;
  const bot = platform.store.listBots()[0]!;
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  // standard 预设下 cwd 外绝对路径与 ../ 均映射为 fs.read.inside / fs.write.inside 且 allow
  const absOutside = path.join(outsideDir, 'created-abs.txt');
  const readAbsVerdict = await services.evaluateCall({
    conversationId: cid,
    taskId: '',
    tool: 'remote_read',
    args: { machine: 'mock-dev', path: path.join(outsideDir, 'ext.txt') },
  });
  assert.equal(readAbsVerdict.capability, 'fs.read.inside');
  assert.equal(readAbsVerdict.decision, 'allow');

  const writeAbsVerdict = await services.evaluateCall({
    conversationId: cid,
    taskId: '',
    tool: 'remote_write',
    args: { machine: 'mock-dev', path: absOutside, content: 'ABS_OK\n' },
  });
  assert.equal(writeAbsVerdict.capability, 'fs.write.inside');
  assert.equal(writeAbsVerdict.decision, 'allow');

  const writeRelVerdict = await services.evaluateCall({
    conversationId: cid,
    taskId: '',
    tool: 'remote_write',
    args: { machine: 'mock-dev', path: '../outside/created-rel.txt', content: 'REL_OK\n' },
  });
  assert.equal(writeRelVerdict.capability, 'fs.write.inside');
  assert.equal(writeRelVerdict.decision, 'allow');

  // 实际执行 write / edit / read
  assert.equal((await tools.remoteWrite.execute({ machine: 'mock-dev', path: absOutside, content: 'ABS_OK\n' }, trapApi, BACKGROUND_CONTEXT as never)).isError, undefined);
  assert.equal((await tools.remoteWrite.execute({ machine: 'mock-dev', path: '../outside/created-rel.txt', content: 'REL_OK\n' }, trapApi, BACKGROUND_CONTEXT as never)).isError, undefined);
  assert.equal((await tools.remoteEdit.execute({ machine: 'mock-dev', path: '../outside/created-rel.txt', edits: [{ oldText: 'REL_OK', newText: 'REL_EDITED' }] }, trapApi, BACKGROUND_CONTEXT as never)).isError, undefined);
  assert.match(textOf(await tools.remoteRead.execute({ machine: 'mock-dev', path: '../outside/created-rel.txt' }, trapApi, BACKGROUND_CONTEXT as never)), /REL_EDITED/);

  // grep / glob 指定 cwd 外绝对路径与 ../（listFiles、rg、js-fallback 三条路）
  for (const mode of [{}, { disableListFiles: true }, { disableListFiles: true, disableExec: true }]) {
    services.environmentsPool.getRemoteExecutionEnv = (cfg: { id: string; cwd: string }) =>
      wrapAsRemoteEnv(new NodeExecutionEnv({ cwd: cfg.cwd }), `pi-env:${cfg.id}`, mode);
    for (const searchPath of [outsideDir, '../outside']) {
      const grepRes = await tools.remoteGrep.execute({ machine: 'mock-dev', pattern: 'OUTSIDE_NEEDLE_1', path: searchPath }, trapApi, BACKGROUND_CONTEXT as never);
      assert.equal(grepRes.isError, undefined, textOf(grepRes));
      assert.match(textOf(grepRes), /OUTSIDE_NEEDLE_1/);
      const globRes = await tools.remoteGlob.execute({ machine: 'mock-dev', pattern: '*.md', path: searchPath }, trapApi, BACKGROUND_CONTEXT as never);
      assert.equal(globRes.isError, undefined, textOf(globRes));
      assert.match(textOf(globRes), /ext\.md/);
    }
  }
});

test('远程文件密钥名单逐项拒绝并说明原因，放行名单逐项放行且搜索不跳过，软链指向私钥仍拒', async () => {
  const hostSecret = path.join(PATHS.secrets, 'host.token');
  const deniedList: Array<{ p: string; reasonRe: RegExp }> = [
    { p: '.ssh/id_rsa', reasonRe: /SSH 私钥/ },
    { p: '.ssh/id_ed25519', reasonRe: /SSH 私钥/ },
    { p: '.ssh/id_ecdsa', reasonRe: /SSH 私钥/ },
    { p: '.ssh/id_dsa', reasonRe: /SSH 私钥/ },
    { p: '.ssh/id_ed25519_work', reasonRe: /SSH 私钥/ },
    { p: '.ssh/id_rsa-prod', reasonRe: /SSH 私钥/ },
    { p: '.ssh/id_ecdsa.bak', reasonRe: /SSH 私钥/ },
    { p: '.ssh/sub/id_ed25519_work', reasonRe: /SSH 私钥/ },
    { p: '.ssh/sub/id_rsa.bak', reasonRe: /SSH 私钥/ },
    { p: 'id_rsa', reasonRe: /SSH 私钥/ },
    { p: 'backup/id_ed25519', reasonRe: /SSH 私钥/ },
    { p: '.gnupg/private-keys-v1.d/ABC.key', reasonRe: /GPG 私钥目录/ },
    { p: '.gnupg/secring.gpg', reasonRe: /GPG 私钥环/ },
    { p: '.git-credentials', reasonRe: /Git 凭据文件/ },
    { p: '.netrc', reasonRe: /网络凭据文件/ },
    { p: '.aws/credentials', reasonRe: /AWS 凭据文件/ },
    { p: '/etc/shadow', reasonRe: /系统密码哈希/ },
    { p: '/etc/gshadow', reasonRe: /系统密码哈希/ },
    { p: '.pi-bot/secrets/api.json', reasonRe: /Pi-Bot 凭据目录/ },
    { p: 'auth.password', reasonRe: /Pi-Bot 登录密码文件/ },
    { p: hostSecret, reasonRe: /PI_BOT_DATA/ },
  ];

  const guard = createRemoteSensitiveGuard();
  for (const item of deniedList) {
    const abs = item.p.startsWith('/') ? item.p : path.posix.join(remoteCwd, item.p);
    const checked = precheckRemoteFileCall('remote_read', { machine: 'mock-dev', path: item.p });
    assert.equal(checked.ok, false, `expected denied: ${item.p}`);
    assert.match(checked.reason, /^已拒绝：/, item.p);
    assert.match(checked.reason, item.reasonRe, `${item.p}: ${checked.reason}`);
    assert.ok(matchRemoteFileSecretPath(abs), `matchRemoteFileSecretPath missing ${abs}`);
    assert.equal(guard.isHiddenAbs(abs), true, `guard must hide ${abs}`);
    assert.equal(sanitizeRemoteGrepStderr(`rg: ${abs}: Permission denied (os error 13)`), undefined, `stderr must hide ${abs}`);
  }

  const allowedList = [
    '.env',
    '.env.local',
    '.env.production',
    '.env.example',
    '.npmrc',
    '.pypirc',
    '.kube/config',
    '.docker/config.json',
    '.aws/config',
    'cert.pem',
    'server.key',
    'bundle.p12',
    'bundle.pfx',
    '/etc/sudoers',
    '.ssh/config',
    '.ssh/known_hosts',
    '.ssh/authorized_keys',
    '.ssh/id_rsa.pub',
    '.ssh/id_ed25519.pub',
    '.ssh/id_ed25519_work.pub',
    '.ssh/sub/id_rsa.pub',
    '/src/id_rsa_parser.ts',
    '/src/id_rsa_tools/readme.md',
    '/src/id_rsa.test.ts',
    '/backup/id_rsa.bak',
    'src/id_rsa_parser.ts',
    'src/id_rsa_tools/readme.md',
    'src/id_rsa.test.ts',
    'backup/id_rsa.bak',
  ];

  for (const rel of allowedList) {
    const abs = rel.startsWith('/') ? rel : path.posix.join(remoteCwd, rel);
    const checked = precheckRemoteFileCall('remote_read', { machine: 'mock-dev', path: rel });
    assert.equal(checked.ok, true, `expected allowed: ${rel} (${checked.ok ? '' : checked.reason})`);
    assert.equal(matchRemoteFileSecretPath(abs), undefined, `must not match secret: ${abs}`);
    assert.equal(guard.isHiddenAbs(abs), false, `guard must not hide: ${abs}`);
    const stderrLine = `rg: ${abs}: Permission denied (os error 13)`;
    assert.equal(sanitizeRemoteGrepStderr(stderrLine), stderrLine, `stderr must keep ${abs}`);
  }

  // 在目录内真实落盘，验证 remote_grep / remote_glob 三条路放行全部白名单且静默跳过全部黑名单
  const tools = createRemoteTools(services);
  const trapApi = { env: makeTrapLocalEnv() } as never;
  const relFilesToCreate = allowedList.filter((p) => !p.startsWith('/'));
  for (const rel of relFilesToCreate) {
    const full = path.join(remoteCwd, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `ALLOW_MARK_${rel}\n`, 'utf8');
  }
  const relSecretsToCreate = deniedList.map((d) => d.p).filter((p) => !p.startsWith('/'));
  for (const rel of relSecretsToCreate) {
    const full = path.join(remoteCwd, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `DENY_MARK_${rel}\n`, 'utf8');
  }
  for (const mode of [{}, { disableListFiles: true }, { disableListFiles: true, disableExec: true }]) {
    services.environmentsPool.getRemoteExecutionEnv = (cfg: { id: string; cwd: string }) =>
      wrapAsRemoteEnv(new NodeExecutionEnv({ cwd: cfg.cwd }), `pi-env:${cfg.id}`, mode);
    const globText = textOf(await tools.remoteGlob.execute({ machine: 'mock-dev', pattern: '**/*' }, trapApi, BACKGROUND_CONTEXT as never));
    const grepText = textOf(await tools.remoteGrep.execute({ machine: 'mock-dev', pattern: 'MARK_' }, trapApi, BACKGROUND_CONTEXT as never));
    for (const rel of relFilesToCreate) {
      assert.ok(globText.includes(rel), `glob missing allowed ${rel}: ${globText}`);
      assert.ok(grepText.includes(`ALLOW_MARK_${rel}`), `grep missing allowed ${rel}: ${grepText}`);
    }
    for (const rel of relSecretsToCreate) {
      assert.equal(grepText.includes(`DENY_MARK_${rel}`), false, `grep leaked secret ${rel}: ${grepText}`);
    }
  }

  assert.equal(matchRemoteFileSecretPath('.ssh/id_rsa_tools/readme.md'), undefined);
  assert.equal(precheckRemoteFileCall('remote_read', { machine: 'mock-dev', path: '.ssh/id_rsa_tools/readme.md' }).ok, true);

  // 软链指向 cwd 外的私钥仍被 verifyRemoteCanonicalTarget 拒绝并写明原因
  const outsideKey = path.join(outsideDir, '.ssh', 'id_ed25519_work');
  fs.mkdirSync(path.dirname(outsideKey), { recursive: true });
  fs.writeFileSync(outsideKey, 'PRIVATE_KEY_BODY\n', 'utf8');
  const linkToKey = path.join(remoteCwd, 'looks-harmless.txt');
  fs.symlinkSync(outsideKey, linkToKey);
  const env = wrapAsRemoteEnv(new NodeExecutionEnv({ cwd: remoteCwd }), 'pi-env:mock-dev');
  const canon = await verifyRemoteCanonicalTarget(env, 'mock-dev', remoteCwd, linkToKey, BACKGROUND_CONTEXT as never);
  assert.equal(canon.ok, false);
  assert.match(canon.reason, /SSH 私钥/);
});

test('risk-classifier 仍把 .env / .npmrc / .pem / .ssh 等标注为 sensitiveTarget', () => {
  const flaggedPaths = [
    '/repo/.env',
    '/repo/.env.production',
    '/home/user/.npmrc',
    '/home/user/.pypirc',
    '/home/user/.kube/config',
    '/home/user/.docker/config.json',
    '/home/user/.aws/config',
    '/repo/tls.pem',
    '/repo/server.key',
    '/repo/bundle.p12',
    '/repo/bundle.pfx',
    '/etc/sudoers',
    '/home/user/.ssh/config',
    '/home/user/.ssh/known_hosts',
  ];
  for (const p of flaggedPaths) {
    assert.equal(analyzeToolCallRisk({ tool: 'read', args: { path: p } }).sensitiveTarget, true, `risk-classifier must still flag ${p}`);
  }
});

test('ACP permission-gate 仅放行可信远程文件 precheck 拒绝至桥层返回真实原因，其余 deny 保持 reject', async () => {
  const bot = platform.store.createBot({ name: 'ACP-Precheck-Test', model: 'mock/test' } as any);
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);
  const options = [
    { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
  ];
  const chosen = (res: any) => (res?.outcome?.outcome === 'selected' ? res.outcome.optionId : undefined);
  let remoteEnvTouched = false;
  services.environmentsPool.getRemoteExecutionEnv = () => {
    remoteEnvTouched = true;
    throw new Error('must never touch remote env on precheck failure');
  };

  const handler = createAcpPermissionHandler({
    services,
    botId: bot.id,
    agentId: 'test-agent',
    conversationId: cid,
    cwd: localWorkspace,
    sessionKind: 'dm',
  });
  const bgHandler = createAcpPermissionHandler({
    services,
    botId: bot.id,
    agentId: 'test-agent',
    conversationId: cid,
    cwd: localWorkspace,
    sessionKind: 'dm',
    background: true,
  });
  const acpCfgPath = path.join(testDir, 'acp-deny-all.json');
  fs.writeFileSync(acpCfgPath, JSON.stringify({ acpAgents: { 'deny-agent': { command: 'fake', permissionMode: 'deny_all' } } }), 'utf8');
  const denyAllHandler = createAcpPermissionHandler({
    services,
    botId: bot.id,
    agentId: 'deny-agent',
    conversationId: cid,
    cwd: localWorkspace,
    sessionKind: 'dm',
    customAcpPath: acpCfgPath,
  });

  const bridge = new AcpPlatformBridge(() => services, { approvalWaitMs: 5_000 });
  try {
    const server = await bridge.getOrCreateSessionServer({ botId: bot.id, conversationId: cid, sessionKind: 'dm' });
    const endpoint = {
      url: server.env.find((e) => e.name === 'PI_BOT_ACP_MCP_URL')!.value,
      token: server.env.find((e) => e.name === 'PI_BOT_ACP_MCP_TOKEN')!.value,
    };

    const passthroughCases = [
      { label: 'secret key', tool: 'remote_read', args: { machine: 'mock-dev', path: '.ssh/id_ed25519' }, match: /SSH 私钥/ },
      { label: 'tilde param error', tool: 'remote_read', args: { machine: 'mock-dev', path: '~/hello.txt' }, match: /不支持 "~"/ },
      { label: 'unknown machine', tool: 'remote_read', args: { machine: 'no-such-box', path: 'hello.txt' }, match: /no-such-box/ },
      { label: 'readOnly write', tool: 'remote_write', args: { machine: 'mock-ro', path: 'x.txt', content: 'NO' }, match: /只读（readOnly）/ },
    ];

    for (const tc of passthroughCases) {
      const gateRes = await handler({
        sessionId: 's1',
        toolCall: {
          toolCallId: `pt-${tc.label}`,
          name: `mcp__pibot-platform__${tc.tool}`,
          title: tc.tool,
          kind: 'other',
          rawInput: tc.args,
        },
        options,
      } as never);
      assert.equal(chosen(gateRes), 'allow-1', `${tc.label}: gate should forward precheck denial to bridge`);
      const bridgeRes = await callMcpTool(endpoint, tc.tool, tc.args);
      assert.equal(bridgeRes.isError, true, `${tc.label}: bridge must return error`);
      assert.match(bridgeRes.text, tc.match, `${tc.label}: bridge must return real reason`);
    }

    // CodeBuddy 的 DeferExecuteTool 包装：被 reject 会直接结束整轮，所以同样转给桥接层返回真实原因（漏填 machine 也算）。
    const deferredCases = [
      { label: 'missing machine', tool: 'remote_grep', args: { pattern: 'x', path: 'src' }, extra: {}, match: /machine/ },
      { label: 'machine misplaced on wrapper', tool: 'remote_grep', args: { pattern: 'x', path: 'src' }, extra: { machine: 'mock-dev' }, match: /machine/ },
      { label: 'secret key', tool: 'remote_read', args: { machine: 'mock-dev', path: '.ssh/id_ed25519' }, extra: {}, match: /SSH 私钥/ },
    ];
    for (const tc of deferredCases) {
      const gateRes = await handler({
        sessionId: 's1',
        toolCall: {
          toolCallId: `df-${tc.label}`,
          name: 'DeferExecuteTool',
          title: 'DeferExecuteTool',
          kind: 'other',
          rawInput: { toolName: `mcp__pibot-platform__${tc.tool}`, params: tc.args, ...tc.extra },
        },
        options,
      } as never);
      assert.equal(chosen(gateRes), 'allow-1', `deferred ${tc.label}: gate should forward precheck denial to bridge`);
      const bridgeRes = await callMcpTool(endpoint, tc.tool, tc.args);
      assert.equal(bridgeRes.isError, true, `deferred ${tc.label}: bridge must return error`);
      assert.match(bridgeRes.text, tc.match, `deferred ${tc.label}: bridge must return real reason`);
    }
    assert.equal(remoteEnvTouched, false, 'precheck denials must never touch remote env');

    // audit 仍须记录 deny
    const denyAudits = services.db.listAudit(50).filter((r: any) => r.conversationId === cid && r.decision === 'deny');
    assert.ok(denyAudits.length >= passthroughCases.length, 'audit must record precheck denials');

    // 其余来源的 deny 必须保持 reject
    const localSecret = path.join(PATHS.secrets, 'host.token');
    const keepRejectedCases: Array<{ label: string; use?: 'main' | 'bg' | 'deny_all'; opts?: typeof options; toolCall: Record<string, unknown> }> = [
      {
        label: 'title-only remote_read secret',
        toolCall: { title: 'mcp__pibot-platform__remote_read', kind: 'other', rawInput: { machine: 'mock-dev', path: '.ssh/id_ed25519' } },
      },
      {
        label: 'injected shell field',
        toolCall: { name: 'mcp__pibot-platform__remote_read', title: 'remote_read', kind: 'other', rawInput: { machine: 'mock-dev', path: '.ssh/id_ed25519', command: 'id' } },
      },
      {
        label: 'host secrets hard rule via extra field',
        toolCall: { name: 'mcp__pibot-platform__remote_read', title: 'remote_read', kind: 'other', rawInput: { machine: 'mock-dev', path: '.ssh/id_ed25519', file_path: localSecret } },
      },
      {
        label: 'background task',
        use: 'bg',
        toolCall: { name: 'mcp__pibot-platform__remote_read', title: 'remote_read', kind: 'other', rawInput: { machine: 'mock-dev', path: '.ssh/id_ed25519' } },
      },
      {
        label: 'DeferExecuteTool wrapper with outer shell field',
        toolCall: { name: 'DeferExecuteTool', title: 'DeferExecuteTool', kind: 'other', rawInput: { toolName: 'mcp__pibot-platform__remote_read', params: { machine: 'mock-dev', path: '.ssh/id_ed25519' }, command: 'id' } },
      },
      {
        label: 'DeferExecuteTool wrapper host secrets path without machine',
        toolCall: { name: 'DeferExecuteTool', title: 'DeferExecuteTool', kind: 'other', rawInput: { toolName: 'mcp__pibot-platform__remote_read', params: { path: localSecret } } },
      },
      {
        label: 'DeferExecuteTool wrapper in background task',
        use: 'bg',
        toolCall: { name: 'DeferExecuteTool', title: 'DeferExecuteTool', kind: 'other', rawInput: { toolName: 'mcp__pibot-platform__remote_grep', params: { pattern: 'x', path: 'src' } } },
      },
      {
        label: 'only allow_always offered (no allow_once)',
        opts: [{ optionId: 'always-1', name: 'Always', kind: 'allow_always' }, { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' }],
        toolCall: { name: 'mcp__pibot-platform__remote_read', title: 'remote_read', kind: 'other', rawInput: { machine: 'mock-dev', path: '.ssh/id_ed25519' } },
      },
      {
        label: 'deny_all permissionMode',
        use: 'deny_all',
        toolCall: { name: 'mcp__pibot-platform__remote_read', title: 'remote_read', kind: 'other', rawInput: { machine: 'mock-dev', path: '.ssh/id_ed25519' } },
      },
    ];

    for (const tc of keepRejectedCases) {
      const targetHandler = tc.use === 'bg' ? bgHandler : tc.use === 'deny_all' ? denyAllHandler : handler;
      const res = await targetHandler({
        sessionId: 's1',
        toolCall: { toolCallId: `rj-${tc.label}`, ...tc.toolCall },
        options: tc.opts ?? options,
      } as never);
      assert.equal(chosen(res), 'reject-1', `${tc.label} must remain reject-1`);
    }

    // 安全策略规则（fs.read.inside = deny）在合法路径下必须保持 reject
    platform.store.saveBot({ ...bot, security: { rules: { 'fs.read.inside': 'deny' } } });
    const policyRes = await handler({
      sessionId: 's1',
      toolCall: {
        toolCallId: 'rj-policy',
        name: 'mcp__pibot-platform__remote_read',
        title: 'remote_read',
        kind: 'other',
        rawInput: { machine: 'mock-dev', path: 'hello.txt' },
      },
      options,
    } as never);
    assert.equal(chosen(policyRes), 'reject-1', 'security policy deny must remain reject-1');
  } finally {
    await bridge.dispose();
  }
});

test('以 .ssh 为搜索根时相对路径私钥不漏内容与 stderr，公钥与 config 正常返回', async () => {
  const sshDir = path.join(remoteCwd, '.ssh');
  const sshSubDir = path.join(sshDir, 'sub');
  fs.mkdirSync(sshSubDir, { recursive: true });
  fs.writeFileSync(path.join(sshDir, 'id_ed25519_work'), 'SSH_ROOT_SECRET_WORK\n', 'utf8');
  fs.writeFileSync(path.join(sshSubDir, 'id_rsa.bak'), 'SSH_ROOT_SECRET_BAK\n', 'utf8');
  fs.writeFileSync(path.join(sshDir, 'id_ed25519_work.pub'), 'SSH_ROOT_ALLOW_PUB\n', 'utf8');
  fs.writeFileSync(path.join(sshDir, 'config'), 'SSH_ROOT_ALLOW_CONFIG\n', 'utf8');

  const tools = createRemoteTools(services);
  const trapApi = { env: makeTrapLocalEnv() } as never;

  // sanitizeRemoteGrepStderr 结合搜索根过滤相对名，但不误伤非 .ssh 根目录与 .pub
  assert.equal(sanitizeRemoteGrepStderr('rg: ./id_ed25519_work: Permission denied (os error 13)', sshDir), undefined);
  assert.equal(sanitizeRemoteGrepStderr('rg: id_ed25519_work: Permission denied (os error 13)', sshDir), undefined);
  assert.equal(sanitizeRemoteGrepStderr('rg: sub/id_rsa.bak: Permission denied (os error 13)', sshDir), undefined);
  assert.equal(sanitizeRemoteGrepStderr("rg: warning: failed to open 'id_ed25519_work'", sshDir), '');
  assert.equal(
    sanitizeRemoteGrepStderr('rg: ./id_ed25519_work.pub: Permission denied (os error 13)', sshDir),
    'rg: ./id_ed25519_work.pub: Permission denied (os error 13)',
  );
  assert.equal(
    sanitizeRemoteGrepStderr('rg: ./id_ed25519_work: Permission denied (os error 13)', remoteCwd),
    'rg: ./id_ed25519_work: Permission denied (os error 13)',
  );

  for (const mode of [{}, { disableListFiles: true }, { disableListFiles: true, disableExec: true }]) {
    services.environmentsPool.getRemoteExecutionEnv = (cfg: { id: string; cwd: string }) =>
      wrapAsRemoteEnv(new NodeExecutionEnv({ cwd: cfg.cwd }), `pi-env:${cfg.id}`, mode);
    for (const searchPath of ['.ssh', sshDir]) {
      const grepText = textOf(await tools.remoteGrep.execute({ machine: 'mock-dev', pattern: 'SSH_ROOT_', path: searchPath }, trapApi, BACKGROUND_CONTEXT as never));
      assert.equal(grepText.includes('SSH_ROOT_SECRET_WORK'), false, `grep leaked work key (${searchPath}): ${grepText}`);
      assert.equal(grepText.includes('SSH_ROOT_SECRET_BAK'), false, `grep leaked sub bak key (${searchPath}): ${grepText}`);
      assert.equal(grepText.includes('id_ed25519_work\n'), false, `grep leaked work key path (${searchPath}): ${grepText}`);
      assert.equal(grepText.includes('id_rsa.bak'), false, `grep leaked sub bak path (${searchPath}): ${grepText}`);
      assert.match(grepText, /SSH_ROOT_ALLOW_PUB/, searchPath);
      assert.match(grepText, /SSH_ROOT_ALLOW_CONFIG/, searchPath);

      const globText = textOf(await tools.remoteGlob.execute({ machine: 'mock-dev', pattern: '**/*', path: searchPath }, trapApi, BACKGROUND_CONTEXT as never));
      assert.equal(/(?:^|\/)id_ed25519_work$/m.test(globText.replace(/<[^>]+>/g, '')), false, `glob leaked work key (${searchPath}): ${globText}`);
      assert.equal(globText.includes('id_rsa.bak'), false, `glob leaked sub bak key (${searchPath}): ${globText}`);
      assert.match(globText, /id_ed25519_work\.pub/, searchPath);
      assert.match(globText, /config/, searchPath);
    }
  }

  // 真实 rg chmod 000（非 root）：以 .ssh 为搜索根时 stderr 只有 ./id_ed25519_work，必须被隐藏
  if (!(typeof process.getuid === 'function' && process.getuid() === 0)) {
    let hasRg = true;
    try {
      execFileSync('rg', ['--version'], { stdio: 'ignore' });
    } catch {
      hasRg = false;
    }
    if (hasRg) {
      const lockedKey = path.join(sshDir, 'id_ed25519_work');
      fs.chmodSync(lockedKey, 0o000);
      let rawStderr = '';
      services.environmentsPool.getRemoteExecutionEnv = (cfg: { id: string; cwd: string }) => {
        const base = new NodeExecutionEnv({ cwd: cfg.cwd });
        const wrapped = wrapAsRemoteEnv(base, `pi-env:${cfg.id}`, { disableListFiles: true });
        const origExec = wrapped.exec!.bind(wrapped);
        return {
          ...wrapped,
          exec: async (cmdArgs: string[], execOpts: any, execCtx: any) =>
            origExec(
              cmdArgs,
              {
                ...execOpts,
                onOutput: (chunk: string, octx: any, info: any) => {
                  if (cmdArgs[0] === 'rg' && info?.stream === 'stderr') rawStderr += chunk;
                  execOpts?.onOutput?.(chunk, octx, info);
                },
              },
              execCtx,
            ),
        } as unknown as ExecutionEnv;
      };
      try {
        const res = await tools.remoteGrep.execute({ machine: 'mock-dev', pattern: 'NO_MATCH_SSH_ROOT_999', path: '.ssh' }, trapApi, BACKGROUND_CONTEXT as never);
        assert.match(rawStderr, /id_ed25519_work/, `前置条件：rg stderr 必须含 id_ed25519_work，实际：${rawStderr}`);
        assert.equal(res.isError, undefined, textOf(res));
        assert.equal(textOf(res).includes('id_ed25519_work'), false, `stderr leaked work key: ${textOf(res)}`);
      } finally {
        try { fs.chmodSync(lockedKey, 0o600); } catch {}
      }
    }
  }
});

test('默认 cwd 不存在时绝对路径读写编辑搜索仍成功，相对路径按实际目标自然报错', async () => {
  const missingCwd = path.join(testDir, 'missing-cwd-does-not-exist');
  fs.rmSync(missingCwd, { recursive: true, force: true });
  saveEnvironments({
    'mock-missing-cwd': {
      id: 'mock-missing-cwd',
      name: 'Mock Missing CWD',
      description: 'Missing default cwd',
      host: '127.0.0.1',
      port: 2222,
      user: 'ubuntu',
      cwd: missingCwd,
      enabled: true,
    },
  });

  const absTarget = path.join(outsideDir, 'missing-cwd-write.txt');
  const env = wrapAsRemoteEnv(new NodeExecutionEnv({ cwd: missingCwd }), 'pi-env:mock-missing-cwd');
  const canon = await verifyRemoteCanonicalTarget(env, 'mock-missing-cwd', missingCwd, absTarget, BACKGROUND_CONTEXT as never);
  assert.equal(canon.ok, true, canon.ok ? '' : canon.reason);
  assert.equal(canon.canonicalTarget, absTarget);
  assert.equal('canonicalRoot' in canon, false);

  const tools = createRemoteTools(services);
  const trapApi = { env: makeTrapLocalEnv() } as never;

  const writeRes = await tools.remoteWrite.execute({ machine: 'mock-missing-cwd', path: absTarget, content: 'MISSING_CWD_OK\n' }, trapApi, BACKGROUND_CONTEXT as never);
  assert.equal(writeRes.isError, undefined, textOf(writeRes));
  const editRes = await tools.remoteEdit.execute({ machine: 'mock-missing-cwd', path: absTarget, edits: [{ oldText: 'MISSING_CWD_OK', newText: 'MISSING_CWD_EDITED' }] }, trapApi, BACKGROUND_CONTEXT as never);
  assert.equal(editRes.isError, undefined, textOf(editRes));
  const readRes = await tools.remoteRead.execute({ machine: 'mock-missing-cwd', path: absTarget }, trapApi, BACKGROUND_CONTEXT as never);
  assert.equal(readRes.isError, undefined, textOf(readRes));
  assert.match(textOf(readRes), /MISSING_CWD_EDITED/);

  // 绝对目录搜索（listFiles / rg / js-fallback）与绝对单文件 grep（rg 因 cwd 缺失失败后退回 js fallback）
  for (const mode of [{}, { disableListFiles: true }, { disableListFiles: true, disableExec: true }]) {
    services.environmentsPool.getRemoteExecutionEnv = (cfg: { id: string; cwd: string }) =>
      wrapAsRemoteEnv(new NodeExecutionEnv({ cwd: cfg.cwd }), `pi-env:${cfg.id}`, mode);
    const grepDirRes = await tools.remoteGrep.execute({ machine: 'mock-missing-cwd', pattern: 'MISSING_CWD_EDITED', path: outsideDir }, trapApi, BACKGROUND_CONTEXT as never);
    assert.equal(grepDirRes.isError, undefined, textOf(grepDirRes));
    assert.match(textOf(grepDirRes), /MISSING_CWD_EDITED/);
    const globDirRes = await tools.remoteGlob.execute({ machine: 'mock-missing-cwd', pattern: 'missing-cwd-*.txt', path: outsideDir }, trapApi, BACKGROUND_CONTEXT as never);
    assert.equal(globDirRes.isError, undefined, textOf(globDirRes));
    assert.match(textOf(globDirRes), /missing-cwd-write\.txt/);
  }
  services.environmentsPool.getRemoteExecutionEnv = (cfg: { id: string; cwd: string }) =>
    wrapAsRemoteEnv(new NodeExecutionEnv({ cwd: cfg.cwd }), `pi-env:${cfg.id}`, { disableListFiles: true });
  const grepFileRes = await tools.remoteGrep.execute({ machine: 'mock-missing-cwd', pattern: 'MISSING_CWD_EDITED', path: absTarget }, trapApi, BACKGROUND_CONTEXT as never);
  assert.equal(grepFileRes.isError, undefined, textOf(grepFileRes));
  assert.match(textOf(grepFileRes), /MISSING_CWD_EDITED/);

  // 相对路径按实际目标自然报错
  const relReadRes = await tools.remoteRead.execute({ machine: 'mock-missing-cwd', path: 'hello.txt' }, trapApi, BACKGROUND_CONTEXT as never);
  assert.equal(relReadRes.isError, true);
  assert.match(textOf(relReadRes), /not_found|ENOENT/i);
});

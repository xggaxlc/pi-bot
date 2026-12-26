import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-secrets-test-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { NodeExecutionEnv } = await import('@earendil-works/pi-durable/env/node');
const { PATHS, ensureLayout } = await import('../src/config.js');
const {
  BLOCKED_SECRET_NAMES,
  MAX_SECRET_VALUE_BYTES,
  REDACTED_MARKER,
  SecretValidationError,
  assertSafeBotId,
  botSecretsPath,
  buildRedactionNeedles,
  collectAllSecretValuesForRedaction,
  createStreamRedactor,
  deleteBotSecret,
  deleteBotSecrets,
  listBotSecrets,
  redactSecrets,
  resolveBotSecretsForExecution,
  setBotSecret,
  setBotSecretWithUndo,
  validateSecretName,
} = await import('../src/domain/secrets.js');
const { loadSecurityPolicy, saveSecurityPolicy } = await import('../src/domain/security.js');
const { resolveOutboundSource } = await import('../src/media/outbound-files.js');
const { codingTools } = await import('../src/plugins/coding.js');
const { createBotCommPlugin } = await import('../src/plugins/bot-comm.js');
const { createShellBashTool } = await import('../src/plugins/shell.js');
const { createApprovals } = await import('../src/runtime/approvals.js');
const { SecretRequests } = await import('../src/runtime/secret-requests.js');
const { app, platform } = await import('../src/server.js');
const { saveEnvironments } = await import('../src/domain/environments.js');

// 远程执行环境夹具：`dev-vps` 已启用、`dormant` 已停用。不会真的出网（解析 / 卡片目标只读这份 yaml）。
saveEnvironments({
  'dev-vps': {
    id: 'dev-vps',
    name: 'Dev VPS',
    description: '',
    host: 'dev.example.com',
    port: 22,
    user: 'ubuntu',
    cwd: '/srv/app',
  },
  dormant: {
    id: 'dormant',
    name: 'Dormant',
    description: '',
    host: 'off.example.com',
    port: 22,
    user: 'ubuntu',
    cwd: '/srv/app',
    enabled: false,
  },
} as never);

const noModel = { provider: 'nope', modelId: 'nope' };

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

function jsonReq(urlPath: string, method: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.request(`http://localhost${urlPath}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('secrets directory and vault files enforce strict 0700 / 0600 permissions and atomic storage', () => {
  ensureLayout();
  const dirMode = fs.statSync(PATHS.secrets).mode & 0o777;
  assert.equal(dirMode, 0o700);

  const bot = platform.store.createBot({ name: 'PermBot', model: noModel });
  const secretVal = 'SuperSecret_Perm_987654';
  const meta = setBotSecret({
    botId: bot.id,
    name: 'API_KEY_PERM',
    value: secretVal,
    label: 'Permission test key',
    now: 1_700_000_000_000,
  });

  assert.equal(meta.name, 'API_KEY_PERM');
  assert.equal(meta.label, 'Permission test key');
  assert.equal((meta as unknown as Record<string, unknown>).value, undefined);

  const filePath = botSecretsPath(bot.id);
  const fileMode = fs.statSync(filePath).mode & 0o777;
  assert.equal(fileMode, 0o600);

  // Leftover tmp files should not exist after atomic rename
  const entries = fs.readdirSync(PATHS.secrets);
  assert.ok(!entries.some((e) => e.includes('.tmp-')));

  // listBotSecrets returns metadata only, never values
  const listed = listBotSecrets(bot.id);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.name, 'API_KEY_PERM');
  assert.equal((listed[0] as unknown as Record<string, unknown>)?.value, undefined);

  assert.equal(deleteBotSecret(bot.id, 'API_KEY_PERM'), true);
  assert.equal(listBotSecrets(bot.id).length, 0);
});

test('key name validation, dangerous env var denylist, botId traversal, and symlink refusal', () => {
  assert.equal(validateSecretName('GITHUB_TOKEN').ok, true);
  assert.equal(validateSecretName('A1_B2').ok, true);

  for (const invalid of [
    '',
    'a',
    'A',
    'lowercase_key',
    '1_STARTS_WITH_DIGIT',
    'HAS-DASH',
    'HAS SPACE',
    'HAS=EQUALS',
    'A'.repeat(65),
  ]) {
    assert.equal(validateSecretName(invalid).ok, false, `expected ${invalid} to be rejected`);
  }

  for (const blocked of [
    ...BLOCKED_SECRET_NAMES,
    'PS4',
    'PROMPT_COMMAND',
    'ZDOTDIR',
    'TMPDIR',
    'JAVA_TOOL_OPTIONS',
    '_JAVA_OPTIONS',
    'OPENSSL_CONF',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'CURL_HOME',
    'WGETRC',
    'NETRC',
    'GIT_EXEC_PATH',
    'GIT_EXTERNAL_DIFF',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_ANY',
    'BASH_FUNC_MY_CMD',
    'PI_BOT_DATA',
    'PI_BOT_PORT',
    'PI_API_KEY',
    'LD_ANYTHING',
    'DYLD_ANYTHING',
  ]) {
    const check = validateSecretName(blocked);
    assert.equal(check.ok, false, `expected dangerous env ${blocked} to be rejected`);
  }

  // Min length (< 4) and max length (> 64 KiB) and label length (> 120) must be rejected
  assert.throws(
    () => setBotSecret({ botId: 'len-bot', name: 'SHORT_VAL', value: 'abc' }),
    SecretValidationError,
  );
  assert.throws(
    () => setBotSecret({ botId: 'len-bot', name: 'HUGE_VAL', value: 'x'.repeat(MAX_SECRET_VALUE_BYTES + 1) }),
    SecretValidationError,
  );
  assert.throws(
    () => setBotSecret({ botId: 'len-bot', name: 'LONG_LABEL', value: 'valid-secret-1234', label: 'a'.repeat(121) }),
    SecretValidationError,
  );

  assert.throws(() => assertSafeBotId('../escape'), SecretValidationError);
  assert.throws(() => assertSafeBotId('bot/slash'), SecretValidationError);
  assert.throws(() => assertSafeBotId(''), SecretValidationError);

  // Symlink inside secrets dir must be refused
  const victim = path.join(data, 'victim.json');
  fs.writeFileSync(victim, '{}', 'utf8');
  const linkPath = path.join(PATHS.secrets, 'symlink-bot.json');
  fs.symlinkSync(victim, linkPath);
  assert.throws(
    () => setBotSecret({ botId: 'symlink-bot', name: 'SAFE_TOKEN', value: 'secret-1234' }),
    /Refusing non-regular/,
  );
  fs.unlinkSync(linkPath);
});

test('cross-bot isolation prevents one bot from accessing or deleting another bot secrets', () => {
  const botA = platform.store.createBot({ name: 'IsoA', model: noModel });
  const botB = platform.store.createBot({ name: 'IsoB', model: noModel });

  setBotSecret({ botId: botA.id, name: 'TOKEN_A', value: 'SecretA_Alpha1234' });
  setBotSecret({ botId: botB.id, name: 'TOKEN_B', value: 'SecretB_Beta5678' });

  const resA = resolveBotSecretsForExecution(botA.id);
  const resB = resolveBotSecretsForExecution(botB.id);
  assert.deepEqual(resA.env, { TOKEN_A: 'SecretA_Alpha1234' });
  assert.deepEqual(resB.env, { TOKEN_B: 'SecretB_Beta5678' });

  deleteBotSecrets(botA.id);
  assert.deepEqual(resolveBotSecretsForExecution(botA.id).env, {});
  assert.deepEqual(resolveBotSecretsForExecution(botB.id).env, { TOKEN_B: 'SecretB_Beta5678' });
});

test('redaction handles exact, multiline, base64 (+newline), urlencoded, json-escaped, and split chunks', () => {
  const simple = 'Sec_Value_998877!';
  const multi = 'line1-SecretPart\nline2-SecretPart';
  const short = 'abc'; // < 4 chars exact should not over-redact arbitrary text
  const needles = buildRedactionNeedles([simple, multi, short]);

  const b64Plain = Buffer.from(simple, 'utf8').toString('base64');
  const b64EchoNewline = Buffer.from(`${simple}\n`, 'utf8').toString('base64');
  const urlEnc = encodeURIComponent(simple);
  const jsonMulti = JSON.stringify(multi).slice(1, -1);

  const sample = [
    `plain=${simple}`,
    `b64=${b64Plain}`,
    `b64nl=${b64EchoNewline}`,
    `url=${urlEnc}`,
    `multi=${multi}`,
    `json=${jsonMulti}`,
    `keep=${short}`,
  ].join(' | ');

  const cleaned = redactSecrets(sample, [simple, multi, short]);
  assert.ok(!cleaned.includes(simple));
  assert.ok(!cleaned.includes(b64Plain));
  assert.ok(!cleaned.includes(b64EchoNewline));
  assert.ok(!cleaned.includes(urlEnc));
  assert.ok(!cleaned.includes('line1-SecretPart'));
  assert.ok(!cleaned.includes(jsonMulti));
  assert.ok(cleaned.includes('keep=abc'));
  assert.ok(cleaned.includes(REDACTED_MARKER));

  // Wrapped base64 (76-col GNU & 64-col OpenSSL) for >= 58-byte secrets, and short multiline lines don't over-redact
  const longPat = 'ghp_LongPersonalAccessTokenExample_0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const wrap = (s: string, w: number) => {
    const out: string[] = [];
    for (let i = 0; i < s.length; i += w) out.push(s.slice(i, i + w));
    return out.join('\n');
  };
  const b64Wrap76 = wrap(Buffer.from(`${longPat}\n`, 'utf8').toString('base64'), 76);
  const b64Wrap64 = wrap(Buffer.from(`${longPat}\n`, 'utf8').toString('base64'), 64);
  const multiWithShort = 'true\nuser\nLongMultilineSecretPart_9988';
  const redactedLong = redactSecrets(
    `w76:\n${b64Wrap76}\nw64:\n${b64Wrap64}\nstatus=true user=alice secret=${multiWithShort}`,
    [longPat, multiWithShort],
  );
  assert.ok(!redactedLong.includes(b64Wrap76));
  assert.ok(!redactedLong.includes(b64Wrap64));
  assert.ok(!redactedLong.includes('LongMultilineSecretPart_9988'));
  assert.ok(redactedLong.includes('status=true user=alice'));

  // Streaming chunk boundary split in the middle of secret
  const pieces: string[] = [];
  const stream = createStreamRedactor(needles, (chunk) => pieces.push(chunk));
  const full = `prefix-${simple}-suffix`;
  for (let i = 0; i < full.length; i += 3) {
    stream.push(full.slice(i, i + 3));
  }
  stream.flush();
  const joined = pieces.join('');
  assert.ok(!joined.includes(simple));
  assert.equal(joined, `prefix-${REDACTED_MARKER}-suffix`);
});

test('redaction：保留在磁盘上的旧 secrets/_feishu/*.json 的 APP_SECRET 仍被收集脱敏（APP_ID 不是凭据）', () => {
  const dir = path.join(PATHS.secrets, '_feishu');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'legacy-bot.json');
  const appSecret = 'legacy-feishu-app-secret-0003';
  const appId = 'cli_legacy_app_id_not_secret';
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      secrets: {
        APP_ID: { value: appId, createdAt: 1, updatedAt: 1 },
        APP_SECRET: { value: appSecret, createdAt: 1, updatedAt: 1 },
      },
    }),
    { mode: 0o600 },
  );
  try {
    const values = collectAllSecretValuesForRedaction();
    assert.ok(values.includes(appSecret), '旧 _feishu 凭据文件的 APP_SECRET 必须在脱敏值里');
    assert.equal(values.includes(appId), false, 'APP_ID 不是凭据');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bash tool injects bot secrets for the conversation environment, updates lastUsedAt, and redacts stdout/base64/errors/spill', async () => {
  const bot = platform.store.createBot({ name: 'ShellSecretBot', model: noModel });
  const peer = platform.store.createBot({ name: 'ShellPeerBot', model: noModel });
  const dm = await platform.ensureDmThread(bot.id);
  const cidNum = Number(dm.id);

  const secretVal = 'TopSecret_Shell_123456';
  const peerSecret = 'OtherBot_Secret_654321';
  setBotSecret({ botId: bot.id, name: 'MY_DEPLOY_KEY', value: secretVal });
  setBotSecret({ botId: peer.id, name: 'PEER_KEY', value: peerSecret });

  const cwd = platform.store.resolveCwd(bot);
  fs.mkdirSync(cwd, { recursive: true });
  const localEnv = new NodeExecutionEnv({ cwd });

  const remoteBot = platform.store.createBot({ name: 'RemoteShellBot', model: noModel, defaultEnv: 'ssh:prod' });
  // 会话绑定已配置且启用的远程机器（environments.yaml 里的 dev-vps）。
  const vpsBot = platform.store.createBot({ name: 'VpsShellBot', model: noModel, defaultEnv: 'dev-vps' });
  const vpsSecret = 'VpsSecret_Remote_778899';
  setBotSecret({ botId: vpsBot.id, name: 'VPS_TOKEN', value: vpsSecret });

  const bashTool = createShellBashTool({
    botIdOf: (conversationId) =>
      conversationId === String(cidNum) ? bot.id : conversationId === '888888' ? vpsBot.id : remoteBot.id,
    store: platform.store,
  });

  const chunks: string[] = [];
  let spillPath: string | undefined;
  const fakeApi = {
    conversationId: cidNum,
    env: localEnv,
    outputWindow: undefined,
    output: (chunk: string) => chunks.push(chunk),
    retainedOutput: () => ({ text: chunks.join(''), truncated: false }),
    diagnostic: (diag: { code?: string; message?: string }) => {
      if (diag?.code === 'full_output' && typeof diag.message === 'string') {
        const match = /^Full output:\s*(.+)$/.exec(diag.message);
        if (match?.[1]) spillPath = match[1].trim();
      }
      return undefined;
    },
  } as never;

  const ctx = { abortSignal: new AbortController().signal } as never;

  // 1. Secret is available in bash env, echoed & base64-encoded outputs are redacted
  const res1 = await bashTool.execute(
    {
      command:
        'echo "RAW=$MY_DEPLOY_KEY"; echo "PEER=$PEER_KEY"; printf "%s" "$MY_DEPLOY_KEY" | base64; echo "$MY_DEPLOY_KEY" | base64',
    },
    fakeApi,
    ctx,
  );
  const text1 = JSON.stringify(res1) + chunks.join('');
  assert.ok(!text1.includes(secretVal), 'raw secret leaked in tool output');
  assert.ok(!text1.includes(Buffer.from(secretVal).toString('base64')), 'base64 secret leaked in tool output');
  assert.ok(!text1.includes(Buffer.from(`${secretVal}\n`).toString('base64')), 'echo|base64 leaked in tool output');
  assert.ok(text1.includes(REDACTED_MARKER));
  assert.ok(text1.includes('PEER=\n') || text1.includes('PEER='));

  // lastUsedAt should now be recorded
  const metaAfter = listBotSecrets(bot.id).find((s) => s.name === 'MY_DEPLOY_KEY');
  assert.ok(metaAfter?.lastUsedAt && metaAfter.lastUsedAt > 0);

  // 2. Non-zero exit / error output is also redacted
  chunks.length = 0;
  const resErr = await bashTool.execute(
    { command: 'echo "ERR_LEAK=$MY_DEPLOY_KEY" >&2; exit 2' },
    fakeApi,
    ctx,
  );
  const textErr = JSON.stringify(resErr) + chunks.join('');
  assert.ok(!textErr.includes(secretVal), 'secret leaked on error exit');

  // 3. Large output triggering spill log file (>2000 lines / >51200 bytes) redacts the spill file on disk too
  chunks.length = 0;
  spillPath = undefined;
  const resSpill = await bashTool.execute(
    {
      command:
        'node -e \'const s = process.env.MY_DEPLOY_KEY; for (let i=0;i<2400;i++) console.log(i + ":" + s);\'',
    },
    fakeApi,
    ctx,
  );
  const textSpill = JSON.stringify(resSpill) + chunks.join('');
  assert.ok(!textSpill.includes(secretVal), 'secret leaked in large output');
  const structuredSpillPath = (resSpill.structuredOutput as { fullOutputPath?: string } | undefined)?.fullOutputPath;
  const effectiveSpillPath = spillPath || structuredSpillPath;
  assert.ok(effectiveSpillPath && fs.existsSync(effectiveSpillPath), 'expected large output to create a spill file');
  const spillContent = fs.readFileSync(effectiveSpillPath, 'utf8');
  assert.ok(!spillContent.includes(secretVal), 'secret leaked in spill log file');
  assert.ok(spillContent.includes(REDACTED_MARKER), 'spill log file should contain redacted marker');
  fs.rmSync(effectiveSpillPath, { force: true });

  // 4. Remote conversation, non-local env.id, and AppThread snapshot error all fail closed (must NOT inject local secrets)
  const remoteApi = {
    conversationId: 999999,
    env: localEnv,
    outputWindow: undefined,
    output: (chunk: string) => chunks.push(chunk),
    retainedOutput: () => ({ text: chunks.join(''), truncated: false }),
    diagnostic: () => undefined,
  } as never;
  chunks.length = 0;
  const resRemote = await bashTool.execute(
    { command: 'echo "REMOTE_CHECK=${MY_DEPLOY_KEY:-MISSING}"' },
    remoteApi,
    ctx,
  );
  assert.ok(JSON.stringify(resRemote).includes('REMOTE_CHECK=MISSING'));

  const nonLocalEnvApi = {
    conversationId: cidNum,
    env: Object.assign(Object.create(Object.getPrototypeOf(localEnv)), localEnv, { id: 'ssh:prod' }),
    outputWindow: undefined,
    output: (chunk: string) => chunks.push(chunk),
    retainedOutput: () => ({ text: chunks.join(''), truncated: false }),
    diagnostic: () => undefined,
  } as never;
  const resNonLocalEnv = await bashTool.execute(
    { command: 'echo "NONLOCAL_ENV=${MY_DEPLOY_KEY:-MISSING}"' },
    nonLocalEnvApi,
    ctx,
  );
  assert.ok(JSON.stringify(resNonLocalEnv).includes('NONLOCAL_ENV=MISSING'));

  const brokenSnapshotApi = {
    conversationId: cidNum,
    env: localEnv,
    snapshot: async () => {
      throw new Error('snapshot unavailable');
    },
    outputWindow: undefined,
    output: (chunk: string) => chunks.push(chunk),
    retainedOutput: () => ({ text: chunks.join(''), truncated: false }),
    diagnostic: () => undefined,
  } as never;
  const resBrokenSnap = await bashTool.execute(
    { command: 'echo "SNAP_ERR=${MY_DEPLOY_KEY:-MISSING}"' },
    brokenSnapshotApi,
    ctx,
  );
  assert.ok(JSON.stringify(resBrokenSnap).includes('SNAP_ERR=MISSING'));

  // 5. 会话绑定已配置的远程机器：凭据随 exec 的 env 下发（inheritEnv 不显式关掉），不只为本机服务
  const vpsCalls: Array<{ command: string; options?: { env?: Record<string, string>; inheritEnv?: boolean } }> = [];
  const fakeRemoteEnv = (id: string) => ({
    id,
    cwd: '/srv/app',
    exec: async (command: string, options?: { env?: Record<string, string>; inheritEnv?: boolean }) => {
      vpsCalls.push({ command, options });
      return { ok: true, value: { exitCode: 0 } };
    },
  });
  const vpsApi = {
    conversationId: 888888,
    env: fakeRemoteEnv('pi-env:dev-vps'),
    outputWindow: undefined,
    output: (chunk: string) => chunks.push(chunk),
    retainedOutput: () => ({ text: chunks.join(''), truncated: false }),
    diagnostic: () => undefined,
  } as never;
  chunks.length = 0;
  await bashTool.execute({ command: 'echo "VPS=$VPS_TOKEN"' }, vpsApi, ctx);
  assert.equal(vpsCalls.length, 1, '远程会话的 bash 应该落在远程 env 上');
  assert.equal(vpsCalls[0]?.options?.env?.VPS_TOKEN, vpsSecret, '远程机器的 bash 必须收到该 Bot 的凭据');
  assert.notEqual(vpsCalls[0]?.options?.inheritEnv, false, 'inheritEnv 不能被显式关掉');

  // 6. 执行环境与会话绑定的机器不一致（不是 pi-env:<会话 env>）→ fail closed，一份凭据也不下发
  vpsCalls.length = 0;
  const mismatchedApi = {
    conversationId: 888888,
    env: fakeRemoteEnv('pi-env:other-machine'),
    outputWindow: undefined,
    output: (chunk: string) => chunks.push(chunk),
    retainedOutput: () => ({ text: chunks.join(''), truncated: false }),
    diagnostic: () => undefined,
  } as never;
  await bashTool.execute({ command: 'echo "NOOP=$VPS_TOKEN"' }, mismatchedApi, ctx);
  assert.equal(vpsCalls.length, 1);
  assert.deepEqual(vpsCalls[0]?.options?.env ?? {}, {}, 'env id 不匹配时不能注入凭据');

  // 7. 本机会话却跑在远程 env 上（反向不匹配）→ 同样不注入
  vpsCalls.length = 0;
  const localThreadRemoteEnvApi = {
    conversationId: cidNum,
    env: fakeRemoteEnv('pi-env:dev-vps'),
    outputWindow: undefined,
    output: (chunk: string) => chunks.push(chunk),
    retainedOutput: () => ({ text: chunks.join(''), truncated: false }),
    diagnostic: () => undefined,
  } as never;
  await bashTool.execute({ command: 'echo "NOOP=$MY_DEPLOY_KEY"' }, localThreadRemoteEnvApi, ctx);
  assert.equal(vpsCalls.length, 1);
  assert.deepEqual(vpsCalls[0]?.options?.env ?? {}, {}, '本机会话的执行环境不是 node:local 时也不能注入');
});

test('approvals and outbound-files block reading/writing/listing/sending PATHS.secrets even in open preset', async () => {
  const prevPolicy = loadSecurityPolicy();
  saveSecurityPolicy({ preset: 'open' });
  try {
    const bot = platform.store.createBot({ name: 'SecBlockBot', model: noModel });
    const cwd = platform.store.resolveCwd(bot);
    fs.mkdirSync(cwd, { recursive: true });
    setBotSecret({ botId: bot.id, name: 'BLOCKED_READ', value: 'Secret_Do_Not_Read' });
    const vaultFile = botSecretsPath(bot.id);

    const approvals = createApprovals({
      db: platform.db,
      events: platform.events,
      store: platform.store,
      whoIs: async () => ({ bot }),
    });

    const symlinkInWorkspace = path.join(cwd, 'sneaky-link.json');
    fs.symlinkSync(vaultFile, symlinkInWorkspace);

    // Dangling symlink pointing to a non-existent secrets file must also be blocked!
    const danglingVaultTarget = path.join(PATHS.secrets, 'nonexistent-peer-bot.json');
    const danglingLink = path.join(cwd, 'dangling-link.json');
    fs.symlinkSync(danglingVaultTarget, danglingLink);

    const targets = [
      { tool: 'read', path: vaultFile },
      { tool: 'read', path: `@${vaultFile}` },
      { tool: 'read', path: `\u00A0${vaultFile}` },
      { tool: 'read', path: pathToFileURL(vaultFile).href },
      { tool: 'read', path: `@${pathToFileURL(vaultFile).href}` },
      { tool: 'read', path: symlinkInWorkspace },
      { tool: 'read', path: danglingLink },
      { tool: 'write', path: danglingLink },
      { tool: 'list_dir', path: PATHS.secrets },
      { tool: 'grep', path: PATHS.secrets },
      { tool: 'grep', path: vaultFile },
      { tool: 'grep', path: symlinkInWorkspace },
      { tool: 'glob', path: PATHS.secrets },
      { tool: 'glob', path: symlinkInWorkspace },
      // 大小写变体只在大小写不敏感的文件系统上是同一个目录（darwin / win32）；Linux 上是另一个（不存在的）目录。
      ...(process.platform === 'darwin' || process.platform === 'win32'
        ? [
            { tool: 'list_dir', path: path.join(path.dirname(PATHS.secrets), 'SECRETS') },
            { tool: 'grep', path: path.join(path.dirname(PATHS.secrets), 'SECRETS') },
            { tool: 'glob', path: path.join(path.dirname(PATHS.secrets), 'SECRETS') },
          ]
        : []),
      { tool: 'write', path: vaultFile },
      { tool: 'write', path: `@${vaultFile}` },
      { tool: 'edit', path: vaultFile },
      { tool: 'send_file', path: vaultFile },
    ];

    for (const t of targets) {
      const decision = await approvals.evaluateCall({
        conversationId: '1',
        taskId: 'task-sec-1',
        tool: t.tool,
        args: { path: t.path },
      });
      assert.equal(decision.decision, 'deny', `expected ${t.tool}(${t.path}) to be denied under open preset`);
    }

    // Standard/strict preset: @/outside-file must classify as fs.read.outside (ask/deny), NOT fs.read.inside!
    saveSecurityPolicy({ preset: 'standard' });
    const outsideFile = path.join(data, 'outside-secret.txt');
    fs.writeFileSync(outsideFile, 'outside', 'utf8');
    const capDecision = await approvals.evaluateCall({
      conversationId: '1',
      taskId: 'task-sec-2',
      tool: 'read',
      args: { path: `@${outsideFile}` },
    });
    assert.equal(capDecision.capability, 'fs.read.outside');
    assert.equal(capDecision.decision, 'ask');

    saveSecurityPolicy({ preset: 'strict' });
    const strictCapDecision = await approvals.evaluateCall({
      conversationId: '1',
      taskId: 'task-sec-3',
      tool: 'write',
      args: { path: `@${outsideFile}`, content: 'x' },
    });
    assert.equal(strictCapDecision.capability, 'fs.write.outside');
    assert.equal(strictCapDecision.decision, 'deny');

    // list_dir / glob / grep on PATHS.data omit `secrets/` so <botId>.json filenames & secret values cannot be enumerated
    const listRes = await codingTools.listDir.execute(
      { path: data, depth: '2' },
      { env: new NodeExecutionEnv({ cwd }) } as never,
      { abortSignal: new AbortController().signal } as never,
    );
    const listText = JSON.stringify(listRes);
    assert.ok(!listText.includes('secrets/'));
    assert.ok(!listText.includes(`${bot.id}.json`));

    const globDataRes = await codingTools.globTool.execute(
      { pattern: '**/*.json', path: data },
      { env: new NodeExecutionEnv({ cwd }) } as never,
      { abortSignal: new AbortController().signal } as never,
    );
    const globDataText = JSON.stringify(globDataRes);
    assert.ok(!globDataText.includes('secrets/'));
    assert.ok(!globDataText.includes(`${bot.id}.json`));

    const grepDataRes = await codingTools.grepTool.execute(
      { pattern: 'Secret_Do_Not_Read', path: data },
      { env: new NodeExecutionEnv({ cwd }) } as never,
      { abortSignal: new AbortController().signal } as never,
    );
    const grepDataText = JSON.stringify(grepDataRes);
    assert.ok(!grepDataText.includes('Secret_Do_Not_Read'));
    assert.ok(!grepDataText.includes(`${bot.id}.json`));

    assert.throws(() => resolveOutboundSource(cwd, vaultFile), /隔离凭据目录|工作区内/);
  } finally {
    saveSecurityPolicy(prevPolicy);
  }
});

test('request_secret, HTTP vault & submit routes, replay 409, zero DB/SSE/export plaintext, and bot delete cleanup', async () => {
  const bot = platform.store.createBot({ name: 'ReqFlowBot', model: noModel });
  const dm = await platform.ensureDmThread(bot.id);
  const dmId = String(dm.id);

  // Write-guard check: missing JSON content-type -> 415; cross-origin -> 403
  const r415 = await app.request(`http://localhost/api/bots/${bot.id}/secrets/GOOD_KEY`, {
    method: 'PUT',
    body: JSON.stringify({ value: 'abc1234' }),
  });
  assert.equal(r415.status, 415);

  const r403 = await jsonReq(`/api/bots/${bot.id}/secrets/GOOD_KEY`, 'PUT', { value: 'abc1234' }, {
    Origin: 'https://evil.example',
  });
  assert.equal(r403.status, 403);

  // Blocked env name via HTTP -> 400
  const rBlocked = await jsonReq(`/api/bots/${bot.id}/secrets/PATH`, 'PUT', { value: '/evil' });
  assert.equal(rBlocked.status, 400);

  // Valid PUT + GET + DELETE via HTTP
  const directSecret = 'DirectVault_Secret_4321';
  const rPut = await jsonReq(`/api/bots/${bot.id}/secrets/DIRECT_TOKEN`, 'PUT', {
    value: directSecret,
    label: 'Direct Token',
  });
  assert.equal(rPut.status, 200);
  const putBody = (await rPut.json()) as { secret: Record<string, unknown> };
  assert.equal(putBody.secret.name, 'DIRECT_TOKEN');
  assert.equal(putBody.secret.value, undefined);

  const rGet = await app.request(`http://localhost/api/bots/${bot.id}/secrets`);
  assert.equal(rGet.status, 200);
  const getText = await rGet.text();
  assert.ok(getText.includes('DIRECT_TOKEN'));
  assert.ok(!getText.includes(directSecret), 'GET secrets must never return plaintext');

  const rDel = await app.request(`http://localhost/api/bots/${bot.id}/secrets/DIRECT_TOKEN`, { method: 'DELETE' });
  assert.equal(rDel.status, 200);

  // SecretRequests runtime flow
  const publishedEvents: Array<{ type: string; data: unknown }> = [];
  const off = platform.events.subscribe((ev) => publishedEvents.push(ev));
  try {
    const sr = new SecretRequests({
      db: platform.db,
      store: platform.store,
      events: platform.events,
      harness: () => platform.harnessInstance,
    });

    // 远程机器：未配置 / 已停用 → 弹卡前就拒；任务 / 分身 / 定时任务照旧拒
    const unknownEnvReject = await sr.requestSecret({
      botId: bot.id,
      conversationId: dmId,
      name: 'SSH_KEY_TEST',
      label: 'Test',
      reason: 'Need key',
      envId: 'no-such-machine',
    });
    assert.equal(unknownEnvReject.ok, false);
    assert.ok(!unknownEnvReject.ok && unknownEnvReject.error.includes('no-such-machine'));

    const disabledEnvReject = await sr.requestSecret({
      botId: bot.id,
      conversationId: dmId,
      name: 'SSH_KEY_TEST',
      label: 'Test',
      reason: 'Need key',
      envId: 'dormant',
    });
    assert.equal(disabledEnvReject.ok, false);
    assert.ok(!disabledEnvReject.ok && disabledEnvReject.error.includes('Dormant'));
    assert.ok(!disabledEnvReject.ok && disabledEnvReject.error.includes('已停用'));

    const schedReject = await sr.requestSecret({
      botId: bot.id,
      conversationId: dmId,
      name: 'SCHED_KEY_TEST',
      label: 'Test',
      reason: 'Need key',
      envId: 'local',
      taskId: 'sched:run-1',
    });
    assert.equal(schedReject.ok, false);

    // Rejects subagent and work-order task sessions (invisible card in DM)
    const subagentReject = await sr.requestSecret({
      botId: bot.id,
      conversationId: dmId,
      name: 'SUBAGENT_KEY_TEST',
      label: 'Test',
      reason: 'Need key',
      envId: 'local',
      threadKind: 'task',
      taskId: 'sa123456',
    });
    assert.equal(subagentReject.ok, false);

    const taskThreadReject = await sr.requestSecret({
      botId: bot.id,
      conversationId: dmId,
      name: 'TASK_KEY_TEST',
      label: 'Test',
      reason: 'Need key',
      envId: 'local',
      threadKind: 'task',
    });
    assert.equal(taskThreadReject.ok, false);

    // Vault undo helper rolls back newly created or overwritten secrets cleanly
    setBotSecret({ botId: bot.id, name: 'ROLLBACK_KEY', value: 'BeforeRollback_1111' });
    const appliedUndo = setBotSecretWithUndo({ botId: bot.id, name: 'ROLLBACK_KEY', value: 'AfterRollback_2222' });
    assert.equal(resolveBotSecretsForExecution(bot.id).env.ROLLBACK_KEY, 'AfterRollback_2222');
    appliedUndo.undo();
    assert.equal(resolveBotSecretsForExecution(bot.id).env.ROLLBACK_KEY, 'BeforeRollback_1111');
    deleteBotSecret(bot.id, 'ROLLBACK_KEY');

    // Valid secret request
    const reqRes = await sr.requestSecret({
      botId: bot.id,
      conversationId: dmId,
      name: 'STRIPE_API_KEY',
      label: 'Stripe 密钥',
      reason: '用于查询账单状态',
      envId: 'local',
    });
    assert.equal(reqRes.ok, true);
    if (!reqRes.ok) throw new Error('unreachable');
    const reqId = reqRes.id;

    // Thread GET returns projected secret-request card
    const threadRes1 = await app.request(`http://localhost/api/threads/${dmId}`);
    assert.equal(threadRes1.status, 200);
    const threadBody1 = (await threadRes1.json()) as { entries: Array<Record<string, unknown>> };
    const cardEntry = threadBody1.entries.find((e) => e.role === 'secret-request' && e.id === reqId);
    assert.ok(cardEntry, 'thread entries should include projected secret-request card');
    assert.equal((cardEntry.secretRequest as Record<string, unknown>).status, 'pending');
    // 本机卡片不带目标字段（缺省 = 本机）
    assert.equal((cardEntry.secretRequest as Record<string, unknown>).envId, undefined);

    // 远程机器上也能弹卡：卡片 data 带 envId/envName，thread GET 的 secretRequest 一并带目标
    const remoteReq = await sr.requestSecret({
      botId: bot.id,
      conversationId: dmId,
      name: 'REMOTE_DEPLOY_TOKEN',
      label: '远程部署令牌',
      reason: '那台机器上部署需要',
      envId: 'dev-vps',
    });
    assert.equal(remoteReq.ok, true);
    if (!remoteReq.ok) throw new Error('unreachable');
    const remoteThreadRes = await app.request(`http://localhost/api/threads/${dmId}`);
    const remoteThreadBody = (await remoteThreadRes.json()) as { entries: Array<Record<string, unknown>> };
    const remoteCard = remoteThreadBody.entries.find((e) => e.role === 'secret-request' && e.id === remoteReq.id);
    assert.ok(remoteCard, '远程机器的凭据卡也要落在 thread 里');
    const remoteView = remoteCard.secretRequest as Record<string, unknown>;
    assert.equal(remoteView.status, 'pending');
    assert.equal(remoteView.envId, 'dev-vps');
    assert.equal(remoteView.envName, 'Dev VPS');

    // Empty value -> 400
    const rEmpty = await jsonReq(`/api/secret-requests/${reqId}/submit`, 'POST', { value: '   ' });
    assert.equal(rEmpty.status, 400);

    // Valid submit -> 200
    const cardSecret = 'sk_live_VerySecret_991122';
    const rSubmit = await jsonReq(`/api/secret-requests/${reqId}/submit`, 'POST', { value: cardSecret });
    assert.equal(rSubmit.status, 200);
    const submitJson = (await rSubmit.json()) as { request: { status: string; value?: string } };
    assert.equal(submitJson.request.status, 'provided');
    assert.equal(submitJson.request.value, undefined);

    // Replay / second submit -> 409 conflict
    const rReplay = await jsonReq(`/api/secret-requests/${reqId}/submit`, 'POST', { value: 'other-secret' });
    assert.equal(rReplay.status, 409);

    // Replay as decline -> 409 conflict
    const rDeclineAfter = await jsonReq(`/api/secret-requests/${reqId}/submit`, 'POST', { decline: true });
    assert.equal(rDeclineAfter.status, 409);

    // Vault actually holds the secret
    assert.equal(resolveBotSecretsForExecution(bot.id).env.STRIPE_API_KEY, cardSecret);

    // Verify ZERO plaintext in bot.db, thread GET response, SSE events, and bot export zip!
    const dbRow = platform.db.getSecretRequest(reqId);
    assert.equal(dbRow?.status, 'provided');
    assert.ok(!JSON.stringify(dbRow).includes(cardSecret));

    const threadRes2 = await app.request(`http://localhost/api/threads/${dmId}`);
    const threadText2 = await threadRes2.text();
    assert.ok(!threadText2.includes(cardSecret), 'thread response must never contain secret plaintext');
    assert.ok(threadText2.includes('"status":"provided"'));

    const resolvedEvents = publishedEvents.filter((e) => e.type === 'secret_request_resolved');
    assert.equal(resolvedEvents.length, 1);
    assert.ok(!JSON.stringify(resolvedEvents).includes(cardSecret), 'SSE event must never contain plaintext');

    const exportRes = await app.request(`http://localhost/api/bots/${bot.id}/export`);
    assert.equal(exportRes.status, 200);
    const exportBuf = Buffer.from(await exportRes.arrayBuffer());
    assert.ok(!exportBuf.includes(cardSecret), 'bot export archive must never contain secret plaintext');

    // Decline flow on a second request
    const req2 = await sr.requestSecret({
      botId: bot.id,
      conversationId: dmId,
      name: 'PROD_PASSWORD',
      label: 'Prod Password',
      reason: 'Optional check',
      envId: 'local',
    });
    assert.equal(req2.ok, true);
    if (!req2.ok) throw new Error('unreachable');

    const rDecline = await jsonReq(`/api/secret-requests/${req2.id}/submit`, 'POST', { decline: true });
    assert.equal(rDecline.status, 200);
    const declineJson = (await rDecline.json()) as { request: { status: string } };
    assert.equal(declineJson.request.status, 'declined');
    assert.equal(resolveBotSecretsForExecution(bot.id).env.PROD_PASSWORD, undefined);

    const rReplay2 = await jsonReq(`/api/secret-requests/${req2.id}/submit`, 'POST', { value: 'too-late' });
    assert.equal(rReplay2.status, 409);

    // Delete bot with purgeConversations=1 cleans up vault file & secret_requests
    const vaultFile = botSecretsPath(bot.id);
    assert.equal(fs.existsSync(vaultFile), true);
    const rDeleteBot = await app.request(`http://localhost/api/bots/${bot.id}?purgeConversations=1`, {
      method: 'DELETE',
    });
    assert.equal(rDeleteBot.status, 200);
    assert.equal(fs.existsSync(vaultFile), false);
    assert.equal(platform.db.getSecretRequest(reqId), undefined);
  } finally {
    off();
  }
});

test('list_secrets tool returns metadata only scoped to whoIs(conversationId).bot.id and kernel/secrets gates on request_secret', async () => {
  const botA = platform.store.createBot({ name: 'SecretsToolBotA', model: noModel });
  const botB = platform.store.createBot({ name: 'SecretsToolBotB', model: noModel });
  const dmA = await platform.ensureDmThread(botA.id);
  const dmB = await platform.ensureDmThread(botB.id);

  const ext = createBotCommPlugin({
    whoIs: async (cid: string) => {
      if (cid === String(dmA.id)) return { bot: botA };
      if (cid === String(dmB.id)) return { bot: botB };
      throw new Error(`unknown conversation ${cid}`);
    },
  } as never);
  const listTool = ext.tools?.find((t) => t.name === 'list_secrets');
  assert.ok(listTool, 'bot-comm must register list_secrets');
  assert.equal((listTool as { deferred?: boolean }).deferred, true, 'list_secrets should be deferred');

  // Empty vault
  const emptyRes = await listTool.execute(
    {},
    { conversationId: Number(dmA.id) } as never,
    { abortSignal: new AbortController().signal } as never,
  );
  assert.equal(emptyRes.isError, undefined);
  assert.deepEqual(emptyRes.details, { secrets: [] });

  const secretA = 'SecretValue_BotA_Alpha987';
  const secretB = 'SecretValue_BotB_Beta654';
  setBotSecret({ botId: botA.id, name: 'BOT_A_TOKEN', value: secretA, label: 'Bot A Token', now: 1700000001000 });
  setBotSecret({ botId: botB.id, name: 'BOT_B_TOKEN', value: secretB, label: 'Bot B Token', now: 1700000002000 });

  const resA = await listTool.execute(
    {},
    { conversationId: Number(dmA.id) } as never,
    { abortSignal: new AbortController().signal } as never,
  );
  const serializedA = JSON.stringify(resA);
  assert.ok(serializedA.includes('BOT_A_TOKEN'));
  assert.ok(serializedA.includes('Bot A Token'));
  assert.ok(!serializedA.includes(secretA), 'list_secrets must never expose secret values');
  assert.ok(!serializedA.includes('BOT_B_TOKEN'), 'list_secrets must never expose another bot secrets');
  assert.ok(!serializedA.includes(secretB), 'list_secrets must never expose another bot secret values');
  assert.deepEqual(resA.details, {
    secrets: [{ name: 'BOT_A_TOKEN', label: 'Bot A Token', updatedAt: 1700000001000 }],
  });

  // Verify kernel/secrets is injected when request_secret is registered, and omitted when bot-comm is removed
  const withSecretsInstructions = String(
    platform.threadService.agentChangeFor(platform.store.getBot(botA.id)!, {
      kind: 'dm',
      title: botA.name,
      depth: 0,
    }).instructions,
  );
  assert.ok(withSecretsInstructions.includes('## 凭据与密钥'));
  assert.ok(withSecretsInstructions.includes('request_secret'));

  const noCommBot = platform.store.saveBot({
    ...botB,
    plugins: { remove: ['bot-comm'] },
  });
  const withoutSecretsInstructions = String(
    platform.threadService.agentChangeFor(noCommBot, {
      kind: 'dm',
      title: noCommBot.name,
      depth: 0,
    }).instructions,
  );
  assert.equal(withoutSecretsInstructions.includes('## 凭据与密钥'), false);

  deleteBotSecrets(botA.id);
  deleteBotSecrets(botB.id);
});

test('createStreamRedactor emits short non-secret chunks immediately before flush while holding split secret prefixes', () => {
  const secretVal = 'sk-very-long-api-token-0123456789ABCDEF';
  const needles = buildRedactionNeedles([secretVal]);
  const emitted: string[] = [];
  const stream = createStreamRedactor(needles, (chunk) => emitted.push(chunk));

  // Short output that is NOT a secret prefix must not be held back by maxNeedleLen - 1.
  stream.push('READY_LINE\n');
  assert.equal(emitted.join(''), 'READY_LINE\n');

  // Chunk ending with a real secret prefix holds only that prefix, emitting safe prefix right away.
  stream.push('before sk-very-');
  assert.equal(emitted.join(''), 'READY_LINE\nbefore ');

  // Completing the secret across chunk boundary redacts it immediately.
  stream.push('long-api-token-0123456789ABCDEF after\n');
  assert.equal(emitted.join(''), `READY_LINE\nbefore ${REDACTED_MARKER} after\n`);
  stream.flush();
});

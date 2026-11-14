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
  REDACTED_MARKER,
  SecretValidationError,
  assertSafeBotId,
  botSecretsPath,
  buildRedactionNeedles,
  createStreamRedactor,
  deleteBotSecret,
  deleteBotSecrets,
  listBotSecrets,
  redactSecrets,
  resolveBotSecretsForExecution,
  setBotSecret,
  validateSecretName,
} = await import('../src/domain/secrets.js');
const { loadSecurityPolicy, saveSecurityPolicy } = await import('../src/domain/security.js');
const { resolveOutboundSource } = await import('../src/outbound-files.js');
const { createShellBashTool } = await import('../src/plugins/shell.js');
const { createApprovals } = await import('../src/runtime/approvals.js');
const { SecretRequests } = await import('../src/runtime/secret-requests.js');
const { app, platform } = await import('../src/server.js');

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
    'PI_BOT_DATA',
    'PI_BOT_PORT',
    'PI_API_KEY',
    'LD_ANYTHING',
    'DYLD_ANYTHING',
  ]) {
    const check = validateSecretName(blocked);
    assert.equal(check.ok, false, `expected dangerous env ${blocked} to be rejected`);
  }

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

test('bash tool injects bot secrets only for local envs, updates lastUsedAt, and redacts stdout/base64/errors/spill', async () => {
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

  const bashTool = createShellBashTool({
    botIdOf: (conversationId) => (conversationId === String(cidNum) ? bot.id : remoteBot.id),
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
    diagnostic: (kind: string, detail?: unknown) => {
      if (kind === 'full_output' && detail && typeof detail === 'object' && 'path' in detail) {
        spillPath = String((detail as { path: unknown }).path);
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

  // 3. Large output triggering spill log file redacts the spill file on disk too
  chunks.length = 0;
  spillPath = undefined;
  const resSpill = await bashTool.execute(
    {
      command:
        'node -e \'const s = process.env.MY_DEPLOY_KEY; for (let i=0;i<600;i++) console.log(i + ":" + s);\'',
    },
    fakeApi,
    ctx,
  );
  const textSpill = JSON.stringify(resSpill) + chunks.join('');
  assert.ok(!textSpill.includes(secretVal), 'secret leaked in large output');
  if (spillPath && fs.existsSync(spillPath)) {
    const spillContent = fs.readFileSync(spillPath, 'utf8');
    assert.ok(!spillContent.includes(secretVal), 'secret leaked in spill log file');
  }

  // 4. Remote conversation (isLocalConversation === false) must NOT inject local secrets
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

    const targets = [
      { tool: 'read', path: vaultFile },
      { tool: 'read', path: pathToFileURL(vaultFile).href },
      { tool: 'read', path: symlinkInWorkspace },
      { tool: 'list_dir', path: PATHS.secrets },
      { tool: 'write', path: vaultFile },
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

    // Rejects remote SSH env and scheduled task
    const remoteReject = await sr.requestSecret({
      botId: bot.id,
      conversationId: dmId,
      name: 'SSH_KEY_TEST',
      label: 'Test',
      reason: 'Need key',
      envId: 'ssh:prod',
    });
    assert.equal(remoteReject.ok, false);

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

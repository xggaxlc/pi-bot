import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-acp-secrets-'));
const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_TEST = '1';

const { BotDb } = await import('../src/db.js');
const { DomainStore } = await import('../src/domain/store.js');
const { setBotSecret, deleteBotSecrets } = await import('../src/domain/secrets.js');
const { SecretRequests } = await import('../src/runtime/secret-requests.js');
const { OneShotApprovalStore } = await import('../src/runtime/acp-platform-bridge/approval-ticket.js');
const { dispatchBridgeTool } = await import('../src/runtime/acp-platform-bridge/tool-dispatch/index.js');
const { allowedToolsForKind } = await import('../src/runtime/acp-platform-bridge/formatting.js');
const { createAcpPermissionHandler } = await import('../src/runtime/acp/permission-gate.js');
const { extractTrustedPlatformToolName, isOneShotApprovalPlatformTool } = await import('../src/runtime/acp/tool-mapping.js');

const TEST_TOKEN = 'ghp_superSecretAcpValue_987654321';
const OTHER_BOT_TOKEN = 'sk_otherBotIsolatedSecret_123456';

function createFakeConversation(id = '1') {
  const entries: Array<{ kind: string; data: Record<string, unknown>; requestId?: string }> = [];
  const byRequestId = new Map<string, { entry: number }>();
  let nextSeq = 1;
  return {
    id,
    entries,
    async commit<T>(fn: (tx: { submissionByRequest: (cid: unknown, rid: string) => unknown }) => Promise<T>) {
      return await fn({
        submissionByRequest: (_cid, rid) => byRequestId.get(rid),
      });
    },
    async submit(draft: { type: string; requestId?: string; entry?: { kind: string; data: Record<string, unknown> } }) {
      const seq = nextSeq++;
      if (draft.entry) {
        entries.push({ ...draft.entry, requestId: draft.requestId });
      }
      if (draft.requestId) {
        byRequestId.set(draft.requestId, { entry: seq });
      }
      return {
        id: seq,
        wait: async () => ({ status: 'done', entry: seq }),
      };
    },
  };
}

function makeHarness(botId: string, opts?: { acpAgentId?: string; securityPreset?: 'strict' | 'standard' | 'open'; rules?: Record<string, 'allow' | 'ask' | 'deny'> }) {
  const db = new BotDb(path.join(dataDir, `bot-${botId}-${Math.random().toString(36).slice(2)}.db`));
  const store = new DomainStore();
  const bot = store.createBot({
    id: botId,
    name: `Bot ${botId}`,
    ...(opts?.acpAgentId ? { acpAgentId: opts.acpAgentId } : {}),
  });
  const ws = store.resolveCwd(bot);
  fs.mkdirSync(ws, { recursive: true });
  const events: Array<{ type: string; data: unknown }> = [];
  const published = {
    publish: (ev: { type: string; data: unknown }) => events.push(ev),
  };
  const approvals: Array<{ id: string; tool: string; capability: string; reason: string }> = [];
  const oneShot = new OneShotApprovalStore();
  const audits: Array<Record<string, unknown>> = [];

  const conv = createFakeConversation(`conv-${botId}`);
  const secretRequests = new SecretRequests({
    db,
    store,
    events: published as never,
    harness: () => ({ conversation: async () => conv }) as never,
    deliverAcpSecretAnswer: () => {},
  });

  const decisionFor = (capability: string) => {
    if (opts?.rules?.[capability]) return opts.rules[capability];
    if (opts?.securityPreset === 'open') return 'allow';
    if (opts?.securityPreset === 'strict') return 'ask';
    return 'allow';
  };

  const services = {
    store,
    db: Object.assign(db, {
      audit: (entry: Record<string, unknown>) => audits.push(entry),
    }),
    events: published,
    whoIs: async () => ({ bot, thread: { botId: bot.id, kind: 'dm', taskId: '' } }),
    requestSecret: (input: Parameters<SecretRequests['requestSecret']>[0]) => secretRequests.requestSecret(input),
    evaluateCall: async (input: { tool: string; args: Record<string, unknown> }) => {
      const capability = input.tool === 'secret_bash' ? 'shell' : 'none';
      const decision = capability === 'none' ? 'allow' : decisionFor(capability);
      return {
        decision,
        capability,
        reason: `test:${input.tool}`,
      };
    },
    deferApproval: async (req: { conversationId: string; tool: string; capability: string; args: Record<string, unknown>; reason: string }) => {
      const id = `ap-${approvals.length + 1}`;
      approvals.push({ id, tool: req.tool, capability: req.capability, reason: req.reason });
      const row = db.createApproval({
        id,
        botId: bot.id,
        conversationId: req.conversationId,
        taskId: '',
        tool: req.tool,
        capability: req.capability,
        args: req.args,
        reason: req.reason,
        status: 'pending',
        createdAt: Date.now(),
      } as never);
      return { status: 'deferred' as const, approval: row };
    },
    releaseApprovals: (cid: string) => {
      db.releasePendingApprovalsForConversation(cid);
    },
  };

  return {
    db,
    store,
    bot,
    ws,
    conv,
    events,
    approvals,
    audits,
    oneShot,
    services,
    secretRequests,
  };
}

test('1. allowedToolsForKind 权限矩阵：request_secret 仅 dm，list_secrets/secret_bash 全会话', () => {
  for (const kind of ['dm', 'assignment', 'subagent', 'routine', 'swarm', 'swarm_coordinator'] as const) {
    const allowed = allowedToolsForKind(kind);
    assert.equal(allowed.has('list_secrets'), true, `${kind} 应包含 list_secrets`);
    assert.equal(allowed.has('secret_bash'), true, `${kind} 应包含 secret_bash`);
    assert.equal(allowed.has('request_secret'), kind === 'dm', `${kind} request_secret 应为 ${kind === 'dm'}`);
  }
});

test('2. request_secret / list_secrets + submitSecretRequest ACP 幂等唤醒', async () => {
  const h = makeHarness('acp-sec-1', { acpAgentId: 'claude-remote' });
  const wakes: Array<{ modelPrompt: string; displayText: string; deferredEntry?: { kind: string; requestId?: string; data: unknown } }> = [];
  let failOnce = true;
  const sr = new SecretRequests({
    db: h.db,
    store: h.store,
    events: h.services.events as never,
    harness: () => ({ conversation: async () => h.conv }) as never,
    deliverAcpSecretAnswer: (input) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('transient enqueue failure');
      }
      wakes.push({
        modelPrompt: input.modelPrompt,
        displayText: input.displayText,
        deferredEntry: input.deferredEntry,
      });
    },
  });
  h.services.requestSecret = (input) => sr.requestSecret(input);

  const deps = {
    getServices: () => h.services as never,
    options: { approvalWaitMs: 200 },
    remoteBash: {} as never,
  };

  // 非 dm 拒绝 request_secret
  const subRes = await dispatchBridgeTool(
    deps,
    { botId: h.bot.id, conversationId: h.conv.id, sessionKind: 'subagent' },
    'request_secret',
    { name: 'MY_TOKEN', label: 'My Token', reason: 'test' },
  );
  assert.equal(subRes.isError, true);
  assert.match(subRes.text, /隔离凭据库/);

  const reqRes = await dispatchBridgeTool(
    deps,
    { botId: h.bot.id, conversationId: h.conv.id, sessionKind: 'dm' },
    'request_secret',
    { name: 'MY_API_KEY', label: 'API Key', reason: '上传图片需要' },
  );
  assert.equal(reqRes.isError, undefined, reqRes.text);
  assert.equal(h.conv.entries.length, 1);
  assert.equal(h.conv.entries[0]!.kind, 'app.secret-request');

  const requestId = h.conv.entries[0]!.requestId ?? '1';
  // 直接从 DB 查插入的 id
  const dbReq = h.db.getSecretRequest('1');
  assert.ok(dbReq, `expected secret request row, got requestId=${requestId}`);

  // 首次投递抛错 → 回滚 DB 与凭据库且不向转录写入虚假回执（幂等不被污染）
  const firstAttempt = await sr.submitSecretRequest({ id: '1', value: TEST_TOKEN, now: 500 });
  assert.equal(firstAttempt.status, 500);
  assert.equal(wakes.length, 0);
  assert.equal(h.db.getSecretRequest('1')?.status, 'pending');
  assert.equal(h.conv.entries.filter((e) => e.kind === 'app.secret-answer').length, 0, '入队失败不得留虚假 app.secret-answer');

  // 重试提交凭据 → 落库 + 唤醒 ACP 并携带 deferredEntry（app.secret-answer）提示用 secret_bash
  const submitRes = await sr.submitSecretRequest({ id: '1', value: TEST_TOKEN, now: 1_000 });
  assert.equal(submitRes.status, 200);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0]!.deferredEntry?.kind, 'app.secret-answer');
  assert.equal(wakes[0]!.deferredEntry?.requestId, 'secret-req:1');
  assert.match(wakes[0]!.modelPrompt, /secret_bash/);
  assert.match(wakes[0]!.modelPrompt, /\$MY_API_KEY/);
  assert.equal(wakes[0]!.modelPrompt.includes(TEST_TOKEN), false, '回执不得包含明文');

  // 重复提交应 409，不会二次唤醒
  const dupRes = await sr.submitSecretRequest({ id: '1', value: TEST_TOKEN, now: 2_000 });
  assert.equal(dupRes.status, 409);
  assert.equal(wakes.length, 1);

  // list_secrets 仅返回元数据，不含明文
  const listRes = await dispatchBridgeTool(
    deps,
    { botId: h.bot.id, conversationId: h.conv.id, sessionKind: 'dm' },
    'list_secrets',
    {},
  );
  assert.equal(listRes.isError, undefined);
  assert.match(listRes.text, /MY_API_KEY/);
  assert.match(listRes.text, /secret_bash/);
  assert.equal(listRes.text.includes(TEST_TOKEN), false);

  // 拒绝分支也走 ACP 唤醒
  const req2 = await sr.requestSecret({
    botId: h.bot.id,
    conversationId: h.conv.id,
    name: 'OPT_TOKEN',
    label: 'Opt',
    reason: 'optional',
    envId: 'local',
    now: 3_000,
  });
  assert.equal(req2.ok, true);
  if (req2.ok) {
    const decRes = await sr.submitSecretRequest({ id: req2.id, decline: true, now: 4_000 });
    assert.equal(decRes.status, 200);
    assert.equal(wakes.length, 2);
    assert.match(wakes[1]!.modelPrompt, /已拒绝/);
  }

  deleteBotSecrets(h.bot.id);
  h.db.close();
});

test('3. secret_bash：隔离注入 + 原文/base64/URL/交错流 脱敏 + 不跨 Bot + 审计脱敏', async () => {
  const h1 = makeHarness('acp-sec-a', { acpAgentId: 'claude-remote', securityPreset: 'open' });
  const h2 = makeHarness('acp-sec-b', { acpAgentId: 'claude-remote', securityPreset: 'open' });
  setBotSecret({ botId: h1.bot.id, name: 'TOKEN_A', value: TEST_TOKEN });
  setBotSecret({ botId: h2.bot.id, name: 'TOKEN_B', value: OTHER_BOT_TOKEN });

  const prevAdmin = process.env.PI_BOT_PASSWORD;
  process.env.PI_BOT_PASSWORD = 'adminPasswordForRedactionTest';
  try {
    const deps = {
      getServices: () => h1.services as never,
      options: { approvalWaitMs: 200 },
      remoteBash: {} as never,
    };
    const res = await dispatchBridgeTool(
      deps,
      { botId: h1.bot.id, conversationId: h1.conv.id, sessionKind: 'dm' },
      'secret_bash',
      {
        command: [
          'test -n "$TOKEN_A" && echo "HAS_A=yes" || echo "HAS_A=no"',
          'test -z "$TOKEN_B" && echo "HAS_B=no" || echo "HAS_B=yes"',
          'test -z "$PI_BOT_PASSWORD" && echo "HAS_PW=no" || echo "HAS_PW=yes"',
          'echo "RAW=$TOKEN_A"',
          'printf "%s" "$TOKEN_A" | base64',
          'node -e "console.log(encodeURIComponent(process.env.TOKEN_A))"',
        ].join('; '),
      },
    );
    assert.equal(res.isError, undefined, res.text);
    assert.match(res.text, /HAS_A=yes/);
    assert.match(res.text, /HAS_B=no/);
    assert.match(res.text, /HAS_PW=no/);
    assert.equal(res.text.includes(TEST_TOKEN), false, '原文应被脱敏');
    assert.equal(res.text.includes(Buffer.from(TEST_TOKEN).toString('base64')), false, 'base64 应被脱敏');
    assert.equal(res.text.includes(encodeURIComponent(TEST_TOKEN)), false, 'URL 编码应被脱敏');
    assert.match(res.text, /\[REDACTED\]/);
    assert.equal(h1.audits.length, 1);
    assert.equal(String(h1.audits[0]!.detail).includes(TEST_TOKEN), false);

    // 交错 stdout / stderr 流边界脱敏：stderr 干扰不得让 stdout 暂扣的密钥前缀漏出
    const splitA = TEST_TOKEN.slice(0, 12);
    const splitB = TEST_TOKEN.slice(12);
    const streamRes = await dispatchBridgeTool(
      deps,
      { botId: h1.bot.id, conversationId: h1.conv.id, sessionKind: 'dm' },
      'secret_bash',
      {
        command: `node -e 'process.stdout.write(${JSON.stringify(splitA)}); process.stderr.write("ERR_NOISE\\n"); setTimeout(() => process.stdout.write(${JSON.stringify(splitB)} + "\\n"), 20)'`,
      },
    );
    assert.equal(streamRes.isError, undefined, streamRes.text);
    assert.equal(streamRes.text.includes(TEST_TOKEN), false, '交错 stdout/stderr 下密钥必须脱敏');
    assert.equal(streamRes.text.includes(splitA), false, '密钥前半段不得泄露');
    assert.match(streamRes.text, /\[REDACTED\]/);
  } finally {
    if (prevAdmin === undefined) delete process.env.PI_BOT_PASSWORD;
    else process.env.PI_BOT_PASSWORD = prevAdmin;
    deleteBotSecrets(h1.bot.id);
    deleteBotSecrets(h2.bot.id);
    h1.db.close();
    h2.db.close();
  }
});

test('5. secret_bash：过滤平台私有 env（isPlatformOnlyEnvKey）且脱敏 PI_BOT_DESKTOP_PASSWORD', async () => {
  const h = makeHarness('acp-sec-env', { acpAgentId: 'claude-remote', securityPreset: 'open' });
  const envKeys = [
    'PI_BOT_PASSWORD',
    'PI_BOT_DESKTOP_PASSWORD',
    'PI_BOT_DATA',
    'PI_BOT_CUSTOM_TOKEN',
    'PI_MODELS_PATH',
    'PI_ACP_CONFIG_PATH',
    'PI_MCP_CONFIG_PATH',
    'PI_BOT_ENV_TEST_KEEP',
    'SAFE_USER_TEST_ENV',
  ] as const;
  const saved = new Map<string, string | undefined>();
  for (const k of envKeys) saved.set(k, process.env[k]);

  const rawVncPw = '  vncDesktopPwSecret99  ';
  const vncPw = rawVncPw.trim();
  const vncPw8 = vncPw.slice(0, 8);
  const customDataPath = '/tmp/secret-pi-bot-data-dir';
  process.env.PI_BOT_PASSWORD = 'adminPwSecretValue88';
  process.env.PI_BOT_DESKTOP_PASSWORD = rawVncPw;
  process.env.PI_BOT_DATA = customDataPath;
  process.env.PI_BOT_CUSTOM_TOKEN = 'internal-platform-tok-77';
  process.env.PI_MODELS_PATH = '/tmp/private-models.json';
  process.env.PI_ACP_CONFIG_PATH = '/tmp/private-acp.json';
  process.env.PI_MCP_CONFIG_PATH = '/tmp/private-mcp.json';
  process.env.PI_BOT_ENV_TEST_KEEP = 'should-not-leak';
  process.env.SAFE_USER_TEST_ENV = 'keep-ordinary-env';

  try {
    const deps = {
      getServices: () => h.services as never,
      options: { approvalWaitMs: 200 },
      remoteBash: {} as never,
    };
    const envRes = await dispatchBridgeTool(
      deps,
      { botId: h.bot.id, conversationId: h.conv.id, sessionKind: 'dm' },
      'secret_bash',
      { command: 'env' },
    );
    assert.equal(envRes.isError, undefined, envRes.text);
    for (const privateKey of [
      'PI_BOT_PASSWORD',
      'PI_BOT_DESKTOP_PASSWORD',
      'PI_BOT_DATA',
      'PI_BOT_CUSTOM_TOKEN',
      'PI_MODELS_PATH',
      'PI_ACP_CONFIG_PATH',
      'PI_MCP_CONFIG_PATH',
      'PI_BOT_ENV_TEST_KEEP',
    ]) {
      assert.equal(
        new RegExp(`^${privateKey}=`, 'm').test(envRes.text),
        false,
        `secret_bash env 不得泄露 ${privateKey}`,
      );
    }
    assert.equal(envRes.text.includes(vncPw), false, 'VNC 密码不得出现在 env 输出中');
    assert.equal(envRes.text.includes(vncPw8), false, '截断后的 8 位 VNC 密码不得出现在 env 输出中');
    assert.equal(envRes.text.includes(customDataPath), false, 'PI_BOT_DATA 路径不得出现在 env 输出中');
    assert.match(envRes.text, /^SAFE_USER_TEST_ENV=keep-ordinary-env$/m, '普通 env 应保留');

    const vncPwB64 = Buffer.from(vncPw).toString('base64');
    const vncPw8B64 = Buffer.from(vncPw8).toString('base64');

    // Even if stdout prints the full or DES-truncated 8-char VNC password, redaction needles must scrub both.
    const stdoutRes = await dispatchBridgeTool(
      deps,
      { botId: h.bot.id, conversationId: h.conv.id, sessionKind: 'dm' },
      'secret_bash',
      {
        command: `node -e "console.log('VNC_FULL=' + Buffer.from('${vncPwB64}', 'base64').toString()); console.log('VNC8=' + Buffer.from('${vncPw8B64}', 'base64').toString())"`,
      },
    );
    assert.equal(stdoutRes.isError, undefined, stdoutRes.text);
    assert.equal(stdoutRes.text.includes(vncPw), false, 'stdout 中的 PI_BOT_DESKTOP_PASSWORD 原文必须被脱敏');
    assert.equal(stdoutRes.text.includes(vncPw8), false, 'stdout 中的截断 8 位 VNC 密码必须被脱敏');
    assert.match(stdoutRes.text, /VNC_FULL=\[REDACTED\]/);
    assert.match(stdoutRes.text, /VNC8=\[REDACTED\]/);

    // stderr must also scrub both the full and truncated 8-char VNC password.
    const stderrRes = await dispatchBridgeTool(
      deps,
      { botId: h.bot.id, conversationId: h.conv.id, sessionKind: 'dm' },
      'secret_bash',
      {
        command: `node -e "console.error('ERR_FULL=' + Buffer.from('${vncPwB64}', 'base64').toString()); console.error('ERR8=' + Buffer.from('${vncPw8B64}', 'base64').toString())"`,
      },
    );
    assert.equal(stderrRes.isError, undefined, stderrRes.text);
    assert.equal(stderrRes.text.includes(vncPw), false, 'stderr 中的 PI_BOT_DESKTOP_PASSWORD 原文必须被脱敏');
    assert.equal(stderrRes.text.includes(vncPw8), false, 'stderr 中的截断 8 位 VNC 密码必须被脱敏');
    assert.match(stderrRes.text, /ERR_FULL=\[REDACTED\]/);
    assert.match(stderrRes.text, /ERR8=\[REDACTED\]/);

    // Error exit path must also scrub both the full and truncated 8-char VNC password.
    const errExitRes = await dispatchBridgeTool(
      deps,
      { botId: h.bot.id, conversationId: h.conv.id, sessionKind: 'dm' },
      'secret_bash',
      {
        command: `node -e "console.error('FAIL_FULL=' + Buffer.from('${vncPwB64}', 'base64').toString()); console.error('FAIL8=' + Buffer.from('${vncPw8B64}', 'base64').toString()); process.exit(1)"`,
      },
    );
    assert.equal(errExitRes.isError, true, errExitRes.text);
    assert.equal(errExitRes.text.includes(vncPw), false, '报错路径中的 PI_BOT_DESKTOP_PASSWORD 原文必须被脱敏');
    assert.equal(errExitRes.text.includes(vncPw8), false, '报错路径中的截断 8 位 VNC 密码必须被脱敏');
    assert.match(errExitRes.text, /FAIL_FULL=\[REDACTED\]/);
    assert.match(errExitRes.text, /FAIL8=\[REDACTED\]/);
    assert.match(errExitRes.text, /Command exited with code 1/);
  } finally {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    h.db.close();
  }
});

test('4. secret_bash：审批门禁 + OneShot 防双弹窗 + permission-gate 识别', async () => {
  assert.equal(extractTrustedPlatformToolName('mcp__pibot-platform__secret_bash'), 'secret_bash');
  assert.equal(isOneShotApprovalPlatformTool('secret_bash'), true);

  const h = makeHarness('acp-sec-gate', {
    acpAgentId: 'claude-remote',
    rules: { shell: 'ask' },
  });
  setBotSecret({ botId: h.bot.id, name: 'GATE_KEY', value: TEST_TOKEN });
  const deps = {
    getServices: () => h.services as never,
    options: { approvalWaitMs: 300 },
    remoteBash: {} as never,
    consumeOneShotApproval: (scope: { conversationId: string; botId: string; agentId: string }, tool: string, args: Record<string, unknown>) =>
      h.oneShot.consume(scope, tool, args),
  };

  // 先走 permission-gate 模拟客户端发 session/request_permission，并批准
  const handler = createAcpPermissionHandler({
    services: h.services as never,
    botId: h.bot.id,
    agentId: 'claude-remote',
    conversationId: h.conv.id,
    cwd: h.ws,
    sessionKind: 'dm',
    approvalWaitMs: 500,
    onPlatformToolApproved: (tool, args, meta) => {
      h.oneShot.record(
        { conversationId: h.conv.id, botId: h.bot.id, agentId: 'claude-remote', approvalId: meta?.approvalId },
        tool,
        args,
      );
    },
  });
  const permPromise = handler({
    sessionId: 's1',
    toolCall: {
      toolCallId: 'tc1',
      name: 'mcp__pibot-platform__secret_bash',
      rawInput: { command: 'echo ok' },
    },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
  } as never);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.approvals.length, 1);
  h.db.decideApproval(h.approvals[0]!.id, 'allowed', 'user');
  const permRes = await permPromise;
  assert.equal((permRes.outcome as { outcome: string; optionId?: string }).optionId, 'allow');

  // 随后 MCP 桥执行同一命令：命中 OneShot，不再二次弹审批卡！
  const execRes = await dispatchBridgeTool(
    deps,
    { botId: h.bot.id, conversationId: h.conv.id, sessionKind: 'dm', agentId: 'claude-remote' },
    'secret_bash',
    { command: 'echo ok' },
  );
  assert.equal(execRes.isError, undefined, execRes.text);
  assert.match(execRes.text, /ok/);
  assert.equal(h.approvals.length, 1, '命中 OneShot 不得二次弹审批卡');

  // 参数被篡改 / 二次调用：超短 TTL 无票据时重新弹卡，超时拒绝
  const deniedRes = await dispatchBridgeTool(
    deps,
    { botId: h.bot.id, conversationId: h.conv.id, sessionKind: 'dm', agentId: 'claude-remote' },
    'secret_bash',
    { command: 'echo ok' },
  );
  assert.equal(deniedRes.isError, true);
  assert.equal(h.approvals.length, 2, '二次调用应重新弹卡');

  deleteBotSecrets(h.bot.id);
  h.db.close();
});

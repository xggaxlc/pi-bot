import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { BUILTIN_EXTERNAL_MCP_TOOL_NAMES, externalMcpSourceIdForClient } from '../src/contracts/external-mcp.js';
import { Context } from 'cordis';
import { KernelExternalMcpService } from '../src/kernel/services/external-mcp-registry.js';
import { PluginKernel } from '../src/kernel/index.js';
import { createGuardedPluginContext } from '../src/kernel/host/lifecycle-guard.js';
import { runKernelDryRunMount } from '../src/kernel/host/loader-utils.js';
import { registerAuth, formatSessionCookie, createSessionToken, verifySessionToken } from '../src/routes/auth.js';
import { registerExternalMcp } from '../src/routes/external-mcp.js';
import { hostGuard } from '../src/routes/host-guard.js';
import { parseAllowedOrigins, writeGuard } from '../src/routes/write-guard.js';
import { BrowserSessions } from '../src/runtime/browser-ext/sessions.js';
import { ExternalMcpOAuthStore } from '../src/runtime/external-mcp/oauth.js';
import { ExternalMcpService, type ExternalMcpPlatform } from '../src/runtime/external-mcp/service.js';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writePlugin(root: string, id: string, manifestExtra: Record<string, unknown>, code: string): string {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify(
      {
        id,
        name: id,
        version: '1.0.0',
        description: `test plugin ${id}`,
        entry: 'index.mjs',
        ...manifestExtra,
      },
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'index.mjs'), code, 'utf8');
  return dir;
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

function createStubPlatform(opts?: {
  externalMcp?: KernelExternalMcpService;
  audits?: Array<Record<string, unknown>>;
}): ExternalMcpPlatform {
  return {
    store: {
      listBots: () => [{ id: 'dev', name: '开发', title: '研发' }] as never,
      getBot: (id: string) => (id === 'dev' ? ({ id: 'dev', name: '开发', title: '研发' } as never) : undefined),
    },
    db: {
      getTask: () => undefined,
      audit: (entry: Record<string, unknown>) => {
        opts?.audits?.push(entry);
      },
    } as unknown as ExternalMcpPlatform['db'],
    ...(opts?.externalMcp ? { kernel: { externalMcp: opts.externalMcp } } : {}),
    events: {
      subscribe: () => () => {},
    },
    sendExternalBotMessage: async () => ({ ok: true, message: 'ok' }),
    assignExternalTask: async () => ({ ok: false, message: 'unused' }),
    messageTask: async () => ({ ok: false, message: 'unused' }),
    cancelTask: async () => ({ ok: true, message: 'ok' }),
  };
}

test('defaultEnabled manifest flag: honored only for built-in plugins and persists user toggle', async (t) => {
  const tmp = makeTmpDir('pi-bot-ext-mcp-default-enabled-');
  const builtinDir = path.join(tmp, 'builtin');
  const pluginsDir = path.join(tmp, 'plugins');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(builtinDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });

  writePlugin(
    builtinDir,
    'bi-off',
    { defaultEnabled: false, inject: ['externalMcp'] },
    `export default { inject: ['externalMcp'], apply(ctx) { ctx.effect(() => ctx.externalMcp.registerTool({ pluginId: 'bi-off', name: 'bi_off_tool', description: 'off', inputSchema: { type: 'object', properties: {} }, risk: 'read', execute: async () => ({ text: 'ok' }) })); } };`,
  );
  writePlugin(
    builtinDir,
    'bi-on-default',
    {},
    `export default { apply() {} };`,
  );
  writePlugin(
    builtinDir,
    'bi-on-explicit',
    { defaultEnabled: true },
    `export default { apply() {} };`,
  );
  writePlugin(
    pluginsDir,
    'third-party-want-on',
    { defaultEnabled: true },
    `export default { apply() {} };`,
  );

  const kernel = new PluginKernel({
    builtinPluginsDir: builtinDir,
    pluginsDir,
    dataDir,
    dbFile: path.join(tmp, 'kernel.db'),
    safeMode: false,
  });
  await kernel.start();
  t.after(async () => {
    await kernel.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const biOff = kernel.getPlugin('bi-off');
  const biOnDefault = kernel.getPlugin('bi-on-default');
  const biOnExplicit = kernel.getPlugin('bi-on-explicit');
  const thirdParty = kernel.getPlugin('third-party-want-on');

  assert.equal(biOff?.builtin, true);
  assert.equal(biOff?.enabled, false);
  assert.equal(biOff?.status, 'disabled');
  assert.equal(kernel.externalMcp.hasTool('bi_off_tool'), false);

  assert.equal(biOnDefault?.enabled, true);
  assert.equal(biOnDefault?.status, 'active');

  assert.equal(biOnExplicit?.enabled, true);
  assert.equal(biOnExplicit?.status, 'active');

  assert.equal(thirdParty?.builtin, undefined);
  assert.equal(thirdParty?.enabled, false);
  assert.equal(thirdParty?.status, 'disabled');

  // Enable bi-off and verify state persists across reload
  await kernel.updatePluginState('bi-off', { enabled: true });
  assert.equal(kernel.getPlugin('bi-off')?.enabled, true);
  assert.equal(kernel.getPlugin('bi-off')?.status, 'active');
  assert.equal(kernel.externalMcp.hasTool('bi_off_tool'), true);
  assert.deepEqual(kernel.getPlugin('bi-off')?.registeredTools, [
    { name: 'bi_off_tool', risk: 'read', native: false, acp: false, externalMcp: true },
  ]);

  await kernel.reload();
  assert.equal(kernel.getPlugin('bi-off')?.enabled, true);
  assert.equal(kernel.getPlugin('bi-off')?.status, 'active');
  assert.equal(kernel.externalMcp.hasTool('bi_off_tool'), true);
});

test('KernelExternalMcpService: reserved names, duplicates, fail-closed risk, visibility, annotations, removePlugin', async () => {
  const registry = new KernelExternalMcpService();
  const callCtx = { clientId: 'client-a', sourceId: externalMcpSourceIdForClient('client-a') };

  // All 8 built-in names are reserved
  for (const reserved of BUILTIN_EXTERNAL_MCP_TOOL_NAMES) {
    assert.throws(
      () =>
        registry.registerTool({
          pluginId: 'alpha',
          name: reserved,
          description: 'should fail',
          inputSchema: { type: 'object' },
          execute: async () => ({ text: 'nope' }),
        }),
      /reserved/i,
    );
  }

  let showDynamic = true;
  const annotations = { title: 'Echo', readOnlyHint: true, openWorldHint: false };
  const disposeA = registry.registerTool({
    pluginId: 'alpha',
    name: 'alpha_echo',
    description: 'echo',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    annotations,
    isVisible: () => showDynamic,
    execute: async (args) => ({ text: String(args.text ?? '') }),
  });
  // Mutating original annotations object must not leak into stored copy
  annotations.title = 'MUTATED';

  // Duplicate across plugins rejected
  assert.throws(
    () =>
      registry.registerTool({
        pluginId: 'beta',
        name: 'alpha_echo',
        description: 'dup',
        inputSchema: { type: 'object' },
        execute: async () => ({ text: 'dup' }),
      }),
    /already registered/i,
  );

  // Risk defaults to 'write' (fail-closed)
  assert.deepEqual(registry.toolsOf('alpha'), [{ name: 'alpha_echo', risk: 'write' }]);

  const listed = registry.listToolDefinitions(callCtx);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.annotations?.title, 'Echo');
  assert.equal(listed[0]?.annotations?.readOnlyHint, true);

  // Visibility toggle hides from both list and call
  showDynamic = false;
  assert.equal(registry.listToolDefinitions(callCtx).length, 0);
  const hiddenOutcome = await registry.callTool('alpha_echo', { text: 'hi' }, callCtx);
  assert.equal(hiddenOutcome.found, false);

  // Throwing isVisible fails closed (hidden)
  registry.registerTool({
    pluginId: 'alpha',
    name: 'alpha_boom_vis',
    description: 'boom vis',
    inputSchema: { type: 'object' },
    risk: 'read',
    isVisible: () => {
      throw new Error('predicate failed');
    },
    execute: async () => ({ text: 'should not run' }),
  });
  assert.equal(registry.listToolDefinitions(callCtx).length, 0);
  assert.equal((await registry.callTool('alpha_boom_vis', {}, callCtx)).found, false);

  // Throwing execute returns isError result instead of rejecting
  registry.registerTool({
    pluginId: 'alpha',
    name: 'alpha_throw',
    description: 'throw',
    inputSchema: { type: 'object' },
    risk: 'read',
    execute: async () => {
      throw new Error('tool boom');
    },
  });
  const thrown = await registry.callTool('alpha_throw', {}, callCtx);
  assert.equal(thrown.found, true);
  if (thrown.found) {
    assert.equal(thrown.result.isError, true);
    assert.match(thrown.result.text ?? '', /tool boom/);
  }

  // Disposer & removePlugin cleanup
  disposeA();
  assert.equal(registry.hasTool('alpha_echo'), false);
  assert.equal(registry.hasTool('alpha_throw'), true);
  registry.removePlugin('alpha');
  assert.deepEqual(registry.toolsOf('alpha'), []);
});

test('lifecycle-guard fences externalMcp cross-pluginId, host-only removePlugin, and post-unload calls', async () => {
  const registry = new KernelExternalMcpService();
  const root = new Context();
  root.provide('externalMcp', registry);
  let active = true;
  const blocked: string[] = [];
  const guarded = createGuardedPluginContext({
    pluginId: 'plugin-a',
    pluginCtx: root,
    isActive: () => active,
    trackDisposer: (fn) => () => {
      void fn();
    },
    onBlocked: (op) => blocked.push(op),
  });
  const wrapped = guarded.externalMcp;
  const callCtx = { clientId: 'c1', sourceId: externalMcpSourceIdForClient('c1') };

  assert.throws(() => wrapped.removePlugin('plugin-a'), /host-only/i);
  assert.throws(
    () =>
      wrapped.registerTool({
        pluginId: 'plugin-b',
        name: 'bad_cross_plugin',
        description: 'bad',
        inputSchema: { type: 'object' },
        execute: async () => ({ text: 'bad' }),
      }),
    /another plugin id/i,
  );

  let executed = 0;
  wrapped.registerTool({
    pluginId: 'plugin-a',
    name: 'guarded_tool',
    description: 'guarded',
    inputSchema: { type: 'object' },
    risk: 'read',
    isVisible: () => true,
    execute: async () => {
      executed += 1;
      return { text: 'ran' };
    },
  });

  assert.equal(registry.listToolDefinitions(callCtx).length, 1);
  const okRes = await registry.callTool('guarded_tool', {}, callCtx);
  assert.equal(okRes.found, true);
  assert.equal(executed, 1);

  // Invalidate guard (simulating unload or timeout): even before registry removal, tool is hidden and execution fenced
  active = false;
  assert.equal(registry.listToolDefinitions(callCtx).length, 0);
  const postUnload = await registry.callTool('guarded_tool', {}, callCtx);
  assert.equal(postUnload.found, false);
  assert.equal(executed, 1);

  // Late registration is ignored and returns noop
  const lateDispose = wrapped.registerTool({
    pluginId: 'plugin-a',
    name: 'late_tool',
    description: 'late',
    inputSchema: { type: 'object' },
    execute: async () => ({ text: 'late' }),
  });
  assert.equal(registry.hasTool('late_tool'), false);
  assert.ok(blocked.includes('externalMcp.registerTool'));
  lateDispose();
});

test('ExternalMcpService merges built-in + visible plugin tools, supports image blocks, and writes db.audit', async () => {
  const registry = new KernelExternalMcpService();
  const audits: Array<Record<string, unknown>> = [];
  let allowSecretTool = true;

  registry.registerTool({
    pluginId: 'demo',
    name: 'demo_image',
    description: 'returns image',
    inputSchema: { type: 'object', properties: { tag: { type: 'string' } } },
    risk: 'read',
    annotations: { readOnlyHint: true, title: 'Demo Image' },
    isVisible: () => allowSecretTool,
    execute: async (args) => ({
      content: [
        { type: 'text', text: `img:${String(args.tag ?? '')}` },
        { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
      ],
    }),
  });
  registry.registerTool({
    pluginId: 'demo',
    name: 'demo_fail',
    description: 'denied by policy',
    inputSchema: { type: 'object', properties: {} },
    risk: 'write',
    execute: async () => ({
      text: 'denied by policy',
      isError: true,
      auditDecision: 'deny',
      auditDetail: 'path=/blocked/file reason=policy API_TOKEN=secret123',
    }),
  });
  registry.registerTool({
    pluginId: 'demo',
    name: 'demo_runtime_err',
    description: 'runtime error after execution',
    inputSchema: { type: 'object', properties: {} },
    risk: 'write',
    execute: async () => ({
      text: 'exit code 1',
      isError: true,
      auditDetail: 'cmd="API_KEY=topsecret999 false"',
    }),
  });
  registry.registerTool({
    pluginId: 'demo',
    name: 'demo_throw',
    description: 'throws after execution',
    inputSchema: { type: 'object', properties: {} },
    risk: 'read',
    execute: async () => {
      throw new Error('boom runtime');
    },
  });

  const service = new ExternalMcpService(createStubPlatform({ externalMcp: registry, audits }), {
    rateLimitBurst: 0,
  });
  const reqCtx = { clientId: 'client-xyz' };

  const listRes = await service.handlePayload(
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    undefined,
    reqCtx,
  );
  assert.equal(listRes.status, 200);
  const tools = ((listRes.body as { result: { tools: Array<{ name: string; annotations?: Record<string, unknown> }> } }).result
    .tools);
  assert.equal(tools.length, BUILTIN_EXTERNAL_MCP_TOOL_NAMES.length + 4);
  const demoImg = tools.find((item) => item.name === 'demo_image');
  assert.deepEqual(demoImg?.annotations, { readOnlyHint: true, title: 'Demo Image' });

  const imgCall = await service.handlePayload(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'demo_image', arguments: { tag: 'secret-arg-not-in-audit' } },
    },
    undefined,
    reqCtx,
  );
  assert.equal(imgCall.status, 200);
  const imgResult = (imgCall.body as { result: { isError: boolean; content: Array<Record<string, unknown>> } }).result;
  assert.equal(imgResult.isError, false);
  assert.deepEqual(imgResult.content, [
    { type: 'text', text: 'img:secret-arg-not-in-audit' },
    { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
  ]);

  const failCall = await service.handlePayload(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'demo_fail', arguments: {} } },
    undefined,
    reqCtx,
  );
  const failResult = (failCall.body as { result: Record<string, unknown> }).result;
  assert.equal(failResult.isError, true);
  assert.equal('auditDecision' in failResult, false, 'auditDecision must not leak onto MCP wire');
  assert.equal('auditDetail' in failResult, false, 'auditDetail must not leak onto MCP wire');

  const runtimeErrCall = await service.handlePayload(
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'demo_runtime_err', arguments: {} } },
    undefined,
    reqCtx,
  );
  const runtimeErrResult = (runtimeErrCall.body as { result: Record<string, unknown> }).result;
  assert.equal(runtimeErrResult.isError, true);
  assert.equal('auditDetail' in runtimeErrResult, false);

  const throwCall = await service.handlePayload(
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'demo_throw', arguments: {} } },
    undefined,
    reqCtx,
  );
  assert.equal((throwCall.body as { result: { isError: boolean } }).result.isError, true);

  assert.equal(audits.length, 4);
  assert.equal(audits[0]?.tool, 'demo_image');
  assert.equal(audits[0]?.capability, 'extension.tool.read');
  assert.equal(audits[0]?.decision, 'allow');
  assert.match(String(audits[0]?.detail), /outcome=ok/);
  assert.ok(!JSON.stringify(audits[0]).includes('secret-arg-not-in-audit'));

  assert.equal(audits[1]?.tool, 'demo_fail');
  assert.equal(audits[1]?.capability, 'extension.tool.write');
  assert.equal(audits[1]?.decision, 'deny');
  assert.match(String(audits[1]?.detail), /outcome=denied/);
  assert.match(String(audits[1]?.detail), /path=\/blocked\/file/);
  assert.ok(!String(audits[1]?.detail).includes('secret123'));

  assert.equal(audits[2]?.tool, 'demo_runtime_err');
  assert.equal(audits[2]?.decision, 'allow');
  assert.match(String(audits[2]?.detail), /outcome=error/);
  assert.ok(!String(audits[2]?.detail).includes('topsecret999'));
  assert.match(String(audits[2]?.detail), /\[已脱敏\]/);

  assert.equal(audits[3]?.tool, 'demo_throw');
  assert.equal(audits[3]?.decision, 'allow');
  assert.match(String(audits[3]?.detail), /outcome=error/);

  // When hidden, tools/list omits it and tools/call returns unknown tool text error
  allowSecretTool = false;
  const hiddenList = await service.handlePayload(
    { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} },
    undefined,
    reqCtx,
  );
  const hiddenNames = (
    (hiddenList.body as { result: { tools: Array<{ name: string }> } }).result.tools
  ).map((t) => t.name);
  assert.equal(hiddenNames.includes('demo_image'), false);

  const hiddenCall = await service.handlePayload(
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'demo_image', arguments: {} } },
    undefined,
    reqCtx,
  );
  const hiddenResult = (hiddenCall.body as { result: { isError: boolean; content: Array<{ text: string }> } }).result;
  assert.equal(hiddenResult.isError, true);
  assert.match(hiddenResult.content[0]?.text ?? '', /未知工具/);
});

test('OAuth /oauth/authorize defaults omitted resource to ${origin}/mcp and rejects explicit mismatch', async (t) => {
  const tmp = makeTmpDir('pi-bot-ext-mcp-oauth-res-');
  const sessions = new BrowserSessions(path.join(tmp, 'sessions.db'));
  const nowMs = 1_750_000_000_000;
  const password = 'test-password-123';
  const secret = 'test-secret-oauth-res';
  const oauth = new ExternalMcpOAuthStore(path.join(tmp, 'oauth.json'), { now: () => nowMs });
  t.after(() => {
    sessions.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const app = new Hono();
  app.use('*', async (c, next) => {
    (c as { env: unknown }).env = { incoming: { socket: { remoteAddress: '127.0.0.1' } } };
    await next();
  });
  app.use('*', hostGuard({ defaults: ['localhost'], allowedHosts: ['bot.example.com'] }));
  app.use('*', writeGuard({ allowedOrigins: parseAllowedOrigins(undefined, 'https://bot.example.com') }));
  const authOptions = { password, secret, sessions, now: () => nowMs };
  registerAuth(app, authOptions);
  registerExternalMcp(app, createStubPlatform() as never, {
    oauth,
    now: () => nowMs,
    publicOrigin: 'https://bot.example.com',
    auth: authOptions,
  });

  const token = createSessionToken({ password, secret, nowMs, maxAgeSec: 3600 });
  const verified = verifySessionToken(token, { password, secret, nowMs });
  sessions.register(verified.sessionId!, verified.expiresAtSec!, Math.floor(nowMs / 1000));
  const cookie = formatSessionCookie(token, { maxAgeSec: 3600, nowMs, secure: true }).split(';')[0]!;

  // Register a DCR client
  const regRes = await app.request('http://localhost/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: 'bot.example.com' },
    body: JSON.stringify({
      client_name: 'Gemini App',
      redirect_uris: ['https://gemini.example/callback'],
    }),
  });
  assert.equal(regRes.status, 201);
  const { client_id: clientId } = (await regRes.json()) as { client_id: string };
  const { verifier, challenge } = pkcePair();

  // Explicit mismatched resource still redirects with invalid_target
  const badUrl = new URL('http://localhost/oauth/authorize');
  badUrl.searchParams.set('response_type', 'code');
  badUrl.searchParams.set('client_id', clientId);
  badUrl.searchParams.set('redirect_uri', 'https://gemini.example/callback');
  badUrl.searchParams.set('state', 's-bad');
  badUrl.searchParams.set('code_challenge', challenge);
  badUrl.searchParams.set('code_challenge_method', 'S256');
  badUrl.searchParams.set('resource', 'https://evil.example/mcp');
  const badRes = await app.request(badUrl.toString(), {
    headers: { host: 'bot.example.com', cookie },
  });
  assert.equal(badRes.status, 302);
  const badLoc = new URL(badRes.headers.get('location')!);
  assert.equal(badLoc.searchParams.get('error'), 'invalid_target');

  // Omitted resource renders consent page and completes full code -> token -> POST /mcp flow
  const okUrl = new URL('http://localhost/oauth/authorize');
  okUrl.searchParams.set('response_type', 'code');
  okUrl.searchParams.set('client_id', clientId);
  okUrl.searchParams.set('redirect_uri', 'https://gemini.example/callback');
  okUrl.searchParams.set('state', 's-ok');
  okUrl.searchParams.set('code_challenge', challenge);
  okUrl.searchParams.set('code_challenge_method', 'S256');
  const consentRes = await app.request(okUrl.toString(), {
    headers: { host: 'bot.example.com', cookie },
  });
  assert.equal(consentRes.status, 200);

  const approveRes = await app.request('http://localhost/oauth/authorize', {
    method: 'POST',
    headers: {
      host: 'bot.example.com',
      origin: 'https://bot.example.com',
      'content-type': 'application/json',
      cookie,
    },
    body: JSON.stringify({
      responseMode: 'json',
      decision: 'allow',
      client_id: clientId,
      redirect_uri: 'https://gemini.example/callback',
      response_type: 'code',
      state: 's-ok',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }),
  });
  assert.equal(approveRes.status, 200);
  const { redirectTo } = (await approveRes.json()) as { redirectTo: string };
  const code = new URL(redirectTo).searchParams.get('code');
  assert.ok(code);

  const tokenForm = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: 'https://gemini.example/callback',
    client_id: clientId,
    code_verifier: verifier,
  });
  const tokenRes = await app.request('http://localhost/oauth/token', {
    method: 'POST',
    headers: { host: 'bot.example.com', 'content-type': 'application/x-www-form-urlencoded' },
    body: tokenForm.toString(),
  });
  assert.equal(tokenRes.status, 200);
  const { access_token: accessToken } = (await tokenRes.json()) as { access_token: string };
  assert.ok(accessToken);

  const mcpRes = await app.request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      host: 'bot.example.com',
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(mcpRes.status, 200);
  const body = (await mcpRes.json()) as { result: { tools: Array<{ name: string }> } };
  assert.equal(body.result.tools.length, BUILTIN_EXTERNAL_MCP_TOOL_NAMES.length);
});

test('pi-bot/kernel hides internal host tools and exposes them via ctx.externalMcp.hostTools', async (t) => {
  const hostToolNames = [
    'callPlatformMcpTool',
    'executeRemoteBash',
    'expandToolPath',
    'formatEnvListText',
    'getBrowserExtToolDefinitions',
    'getCodingToolDefinitions',
    'isPathInside',
    'isProtectedSecretsTarget',
    'listPlatformMcpTools',
    'listSkillsForExternalMcp',
    'readSkillForExternalMcp',
    'realpathIfExists',
    'resolveCanonicalPath',
    'resolveCanonicalPathChecked',
    'resolveCanonicalToolPath',
    'runBrowserExtTool',
    'runCodingTool',
    'runLocalBash',
    'samePath',
    'scanShellPathCandidates',
  ] as const;

  const kernelPublic = (await import('../src/kernel/public.js')) as Record<string, unknown>;
  for (const name of hostToolNames) {
    assert.equal(name in kernelPublic, false, `pi-bot/kernel must not export internal host tool '${name}'`);
  }

  // Unbound registry fails closed on method access, while staying safe for promise assimilation and symbol probes.
  const unbound = new KernelExternalMcpService();
  assert.equal((unbound.hostTools as unknown as { then?: unknown }).then, undefined);
  assert.equal(await Promise.resolve(unbound.hostTools), unbound.hostTools);
  assert.equal((unbound.hostTools as unknown as Record<symbol, unknown>)[Symbol.toStringTag], undefined);
  assert.throws(() => unbound.hostTools.getCodingToolDefinitions(), /not bound/i);

  // PluginKernel wires the full typed hostTools bundle onto externalMcp.
  const tmp = makeTmpDir('pi-bot-ext-mcp-host-tools-');
  const kernel = new PluginKernel({
    pluginsDir: path.join(tmp, 'plugins'),
    dataDir: path.join(tmp, 'data'),
    dbFile: path.join(tmp, 'kernel.db'),
    safeMode: true,
  });
  t.after(async () => {
    await kernel.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  for (const name of hostToolNames) {
    assert.equal(
      typeof kernel.externalMcp.hostTools[name],
      'function',
      `kernel.externalMcp.hostTools.${name} must be a function`,
    );
  }

  // hostTools singleton must be frozen so in-process plugins cannot overwrite guard functions.
  assert.equal(Object.isFrozen(kernel.externalMcp.hostTools), true);
  assert.throws(() => {
    (kernel.externalMcp.hostTools as Record<string, unknown>).isProtectedSecretsTarget = () => false;
  }, TypeError);

  // Dry-run mount stub exposes frozen hostTools with working read-only helpers and unavailable side-effecting stubs.
  const dryResult: {
    ok: boolean;
    id: string;
    errors: string[];
    warnings: string[];
    manifest: { id: string; name: string; version: string; entry: string };
    dryRunStatus?: 'mounted' | 'pending' | 'failed';
  } = {
    ok: true,
    id: 'dry-ext-mcp-host-tools',
    errors: [],
    warnings: [],
    manifest: { id: 'dry-ext-mcp-host-tools', name: 'dry', version: '0.0.1', entry: 'index.ts' },
  };
  let sawFrozen = false;
  let codingToolKeys: string[] = [];
  let secretsGuardOk = false;
  let skillsList: unknown[] | undefined;
  const rejectedOps: string[] = [];
  await runKernelDryRunMount({
    id: 'dry-ext-mcp-host-tools',
    manifest: dryResult.manifest,
    inject: ['externalMcp'],
    result: dryResult,
    component: async (ctx: any) => {
      const ht = ctx.externalMcp.hostTools;
      sawFrozen = Object.isFrozen(ht);
      codingToolKeys = Object.keys(ht.getCodingToolDefinitions()).sort();
      secretsGuardOk = ht.isPathInside('/tmp/root', '/tmp/root/a.txt') === true;
      skillsList = ht.listSkillsForExternalMcp();
      for (const [label, fn] of [
        ['runLocalBash', () => ht.runLocalBash({ cwd: '/tmp', command: 'echo hi' })],
        ['runCodingTool', () => ht.runCodingTool({ toolName: 'read', cwd: '/tmp', args: { path: '/tmp/x' } })],
        ['executeRemoteBash', () => ht.executeRemoteBash({ machine: 'm', command: 'echo hi' })],
        ['callPlatformMcpTool', () => ht.callPlatformMcpTool({ server: 's', tool: 't' })],
        ['runBrowserExtTool', () => ht.runBrowserExtTool({ browserExt: {} as never, toolName: 'browser_read', args: {}, scope: 's' })],
        ['listPlatformMcpTools', () => ht.listPlatformMcpTools({})],
      ] as const) {
        try {
          await fn();
        } catch (err) {
          if (err instanceof Error && /unavailable during dry-run/.test(err.message)) {
            rejectedOps.push(label);
          }
        }
      }
      for (const [label, fn] of [
        ['formatEnvListText', () => ht.formatEnvListText()],
        ['readSkillForExternalMcp', () => ht.readSkillForExternalMcp('demo')],
      ] as const) {
        try {
          fn();
        } catch (err) {
          if (err instanceof Error && /unavailable during dry-run/.test(err.message)) {
            rejectedOps.push(label);
          }
        }
      }
    },
  });
  assert.equal(dryResult.dryRunStatus, 'mounted', dryResult.errors.join('; '));
  assert.equal(sawFrozen, true);
  assert.deepEqual(codingToolKeys, ['edit', 'glob', 'grep', 'list_dir', 'read', 'write']);
  assert.equal(secretsGuardOk, true);
  assert.deepEqual(skillsList, []);
  assert.deepEqual(
    rejectedOps.sort(),
    [
      'callPlatformMcpTool',
      'executeRemoteBash',
      'formatEnvListText',
      'listPlatformMcpTools',
      'readSkillForExternalMcp',
      'runBrowserExtTool',
      'runCodingTool',
      'runLocalBash',
    ],
  );
});

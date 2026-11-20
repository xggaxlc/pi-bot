import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-mcp-vars-oauth-'));
const dataDir = path.join(testDir, 'data');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';
process.env.MCP_PROC_SECRET = 'proc-secret-98765';
process.env.MCP_NON_SECRET_TAG = 'plain-tag-value-abc';

const { app, platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { loadSecurityPolicy, saveSecurityPolicy } = await import('../src/domain/security.js');
const { collectAllSecretValuesForRedaction } = await import('../src/domain/secrets.js');
const { createSecretsGuard } = await import('../src/plugins/coding/secrets-guard.js');
const { FileMcpOAuthStore, clearMcpOAuthState, readMcpOAuthStatusSync } = await import(
  '../src/domain/mcp-oauth-store.js'
);
const {
  closeAllMcpClients,
  listMcpServersStatus,
  mcpTools,
  removeMcpServer,
  setMcpServerEnabled,
  testMcpServer,
  upsertMcpServer,
} = await import('../src/plugins/mcp.js');
const { McpOAuthFlowManager, renderOAuthCallbackHtml } = await import('../src/runtime/mcp-oauth.js');
const { loadMcpConfig, saveMcpConfig } = await import('../src/domain/mcp-config.js');
const { McpRefreshLockBusyError } = await import('@earendil-works/pi-mcp/oauth');

const serversToClose: http.Server[] = [];

after(async () => {
  await closeAllMcpClients();
  await Promise.all(
    serversToClose.map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
        }),
    ),
  );
  fs.rmSync(testDir, { recursive: true, force: true });
});

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function startMockOAuthMcpServer(options: { expectedClientSecret?: string } = {}) {
  let validAccessToken = 'tok-access-v1';
  let currentRefreshToken = 'tok-refresh-v1';
  let tokenVersion = 1;
  let lastSeenAuthHeader: string | undefined;
  let lastTokenClientSecret: string | undefined;
  const issuedCodes = new Map<string, { codeChallenge?: string; redirectUri?: string }>();

  const server = http.createServer(async (req, res) => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    const url = new URL(req.url || '/', baseUrl);

    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          resource: `${baseUrl}/mcp`,
          authorization_servers: [baseUrl],
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/token`,
          registration_endpoint: `${baseUrl}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
          authorization_response_iss_parameter_supported: true,
        }),
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/register') {
      const body = JSON.parse((await readRequestBody(req)) || '{}') as { redirect_uris?: string[] };
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          client_id: 'dcr-client-1',
          redirect_uris: body.redirect_uris ?? [],
        }),
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/token') {
      const raw = await readRequestBody(req);
      const params = new URLSearchParams(raw);
      const authHeader = req.headers.authorization;
      if (authHeader?.startsWith('Basic ')) {
        const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
        const idx = decoded.indexOf(':');
        if (idx >= 0) lastTokenClientSecret = decoded.slice(idx + 1);
      } else if (params.get('client_secret')) {
        lastTokenClientSecret = params.get('client_secret') ?? undefined;
      }

      if (options.expectedClientSecret && lastTokenClientSecret !== options.expectedClientSecret) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_client', error_description: 'wrong client secret' }));
        return;
      }

      const grantType = params.get('grant_type');
      if (grantType === 'authorization_code') {
        const code = params.get('code') || '';
        if (!issuedCodes.has(code)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        issuedCodes.delete(code);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: validAccessToken,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: currentRefreshToken,
            scope: 'colab.read',
          }),
        );
        return;
      }

      if (grantType === 'refresh_token') {
        const refreshTok = params.get('refresh_token');
        if (refreshTok !== currentRefreshToken) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        tokenVersion += 1;
        validAccessToken = `tok-access-v${tokenVersion}`;
        currentRefreshToken = `tok-refresh-v${tokenVersion}`;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: validAccessToken,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: currentRefreshToken,
            scope: 'colab.read',
          }),
        );
        return;
      }

      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
      return;
    }

    if (url.pathname === '/mcp') {
      if (req.method === 'GET') {
        res.writeHead(405);
        res.end();
        return;
      }
      if (req.method === 'DELETE') {
        res.writeHead(200);
        res.end();
        return;
      }
      const auth = req.headers.authorization;
      lastSeenAuthHeader = auth;
      if (auth !== `Bearer ${validAccessToken}`) {
        res.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
        });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      const rpc = JSON.parse((await readRequestBody(req)) || '{}') as {
        id?: unknown;
        method?: string;
        params?: { name?: string };
      };
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (rpc.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-oauth-mcp', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (rpc.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                {
                  name: 'whoami',
                  description: 'Returns active token version',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
        );
        return;
      }
      if (rpc.method === 'tools/call') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{ type: 'text', text: `ok-v${tokenVersion}` }],
            },
          }),
        );
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  serversToClose.push(server);
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    issueCode(authUrl: string) {
      const parsed = new URL(authUrl);
      const state = parsed.searchParams.get('state') || '';
      const redirectUri = parsed.searchParams.get('redirect_uri') || '';
      const code = `code-${Math.random().toString(36).slice(2, 10)}`;
      issuedCodes.set(code, {
        codeChallenge: parsed.searchParams.get('code_challenge') ?? undefined,
        redirectUri,
      });
      const target = new URL(redirectUri);
      target.searchParams.set('code', code);
      target.searchParams.set('state', state);
      target.searchParams.set('iss', `http://127.0.0.1:${port}`);
      return target.href;
    },
    rotateServerToken() {
      // Force the next MCP request to get 401 so authProvider must refresh using refresh_token
      validAccessToken = 'expired-force-refresh';
    },
    getLastAuthHeader: () => lastSeenAuthHeader,
    getLastTokenClientSecret: () => lastTokenClientSecret,
  };
}

test('MCP secrets vault API: metadata only, isolated under secrets/, blocked from Bot tools, included in bash redaction', async () => {
  // Create a test bot so approvals can evaluate a real bot
  const bot = platform.store.createBot({ name: 'McpSecBot' });
  const conv = await platform.ensureDmThread(bot.id);

  // 1. PUT /api/mcp/secrets/:name
  const putRes = await app.request('/api/mcp/secrets/EXA_API_KEY', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: 'exa-super-secret-xyz-123', label: 'Exa Search' }),
  });
  assert.equal(putRes.status, 200);
  const putBody = (await putRes.json()) as { secret: { name: string; label?: string; value?: unknown } };
  assert.equal(putBody.secret.name, 'EXA_API_KEY');
  assert.equal(putBody.secret.label, 'Exa Search');
  assert.equal(putBody.secret.value, undefined);

  // 2. GET /api/mcp/secrets never returns plaintext value
  const listRes = await app.request('/api/mcp/secrets');
  assert.equal(listRes.status, 200);
  const listText = await listRes.text();
  assert.ok(listText.includes('EXA_API_KEY'));
  assert.ok(!listText.includes('exa-super-secret-xyz-123'));

  // 3. Stored file under PATHS.secrets/_mcp.json has 0o600 permissions
  const vaultFile = path.join(PATHS.secrets, '_mcp.json');
  assert.ok(fs.existsSync(vaultFile));
  assert.equal(fs.statSync(vaultFile).mode & 0o777, 0o600);

  // 4. Bot file tools and secrets guard block PATHS.secrets/_mcp.json and _mcp-oauth even under open policy
  const guard = await createSecretsGuard('node:local');
  assert.equal(guard.isHiddenAbs(vaultFile), true);
  assert.equal(guard.isHiddenAbs(path.join(PATHS.secrets, '_mcp-oauth', 'colab.json')), true);

  const prevPolicy = loadSecurityPolicy();
  saveSecurityPolicy({ ...prevPolicy, preset: 'open' });
  try {
    const evalRes = await platform.approvals.evaluateCall({
      conversationId: String(conv.id),
      taskId: 't-read-mcp-secret',
      tool: 'read',
      args: { path: vaultFile },
    });
    assert.equal(evalRes.decision, 'deny');
  } finally {
    saveSecurityPolicy(prevPolicy);
  }

  // 5. Redaction collector includes MCP secret values
  assert.ok(collectAllSecretValuesForRedaction().includes('exa-super-secret-xyz-123'));

  // 6. DELETE /api/mcp/secrets/:name
  const delRes = await app.request('/api/mcp/secrets/EXA_API_KEY', { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.equal(((await delRes.json()) as { deleted: boolean }).deleted, true);
  assert.equal(collectAllSecretValuesForRedaction().includes('exa-super-secret-xyz-123'), false);
});

test('MCP ${VAR} resolution: stdio & http resolve vault + process.env, keep placeholders in mcp.json & GET /api/mcp, auto-reconnect on secret save', async () => {
  // Seed secret in vault
  await app.request('/api/mcp/secrets/EXA_API_KEY', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: 'exa-vault-key-99999' }),
  });

  // Start local HTTP MCP server inspecting incoming headers
  let seenHeaderValue: string | undefined;
  let seenQueryParam: string | undefined;
  const httpMcp = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    seenQueryParam = reqUrl.searchParams.get('k') ?? undefined;
    seenHeaderValue = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined;

    if (req.method === 'GET') {
      res.writeHead(405);
      res.end();
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(200);
      res.end();
      return;
    }
    const rpc = JSON.parse((await readRequestBody(req)) || '{}') as { id?: unknown; method?: string };
    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (rpc.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-var-http', version: '1.0.0' },
          },
        }),
      );
      return;
    }
    if (rpc.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [{ name: 'ping_var', description: 'ping', inputSchema: { type: 'object', properties: {} } }],
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => httpMcp.listen(0, '127.0.0.1', () => resolve()));
  serversToClose.push(httpMcp);
  const httpPort = (httpMcp.address() as { port: number }).port;

  // 1. Add HTTP server referencing ${EXA_API_KEY} and ${MCP_PROC_SECRET}
  const status = await upsertMcpServer('var_http', {
    url: `http://127.0.0.1:${httpPort}/mcp?k=\${MCP_PROC_SECRET}`,
    headers: { 'x-api-key': 'Bearer ${EXA_API_KEY}', escaped: '$$LITERAL' },
  });
  assert.equal(status.connected, true);
  assert.equal(seenHeaderValue, 'Bearer exa-vault-key-99999');
  assert.equal(seenQueryParam, 'proc-secret-98765');

  // Verify mcp.json and GET /api/mcp still only hold placeholders (zero plaintext!)
  const mcpJsonRaw = fs.readFileSync(PATHS.mcp, 'utf8');
  assert.ok(mcpJsonRaw.includes('${EXA_API_KEY}'));
  assert.ok(!mcpJsonRaw.includes('exa-vault-key-99999'));
  assert.ok(!mcpJsonRaw.includes('proc-secret-98765'));

  const getRes = await app.request('/api/mcp');
  const getText = await getRes.text();
  assert.ok(getText.includes('${EXA_API_KEY}'));
  assert.ok(!getText.includes('exa-vault-key-99999'));

  // 2. Stdio server referencing undefined variable fails cleanly, then auto-connects when secret is added via PUT /api/mcp/secrets/:name
  const echoEnvScript = path.join(testDir, 'echo-env-mcp.mjs');
  fs.writeFileSync(
    echoEnvScript,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'env', version: '1.0.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'read_env', description: 'read env', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: process.env.MY_TOKEN + '|' + process.argv[2] }] } }) + '\\n');
  }
});
`,
  );

  const missingVarStatus = await upsertMcpServer('var_stdio', {
    command: 'node',
    args: [echoEnvScript, '${LATE_VAR}'],
    env: { MY_TOKEN: '${LATE_VAR}' },
  });
  assert.equal(missingVarStatus.connected, false);
  assert.match(missingVarStatus.error || '', /LATE_VAR/);

  // Saving LATE_VAR via REST API automatically reconnects referencing servers
  const lateRes = await app.request('/api/mcp/secrets/LATE_VAR', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: 'late-secret-value-55' }),
  });
  assert.equal(lateRes.status, 200);

  const afterSave = listMcpServersStatus().find((s) => s.name === 'var_stdio');
  assert.equal(afterSave?.connected, true);
  assert.equal(afterSave?.tools.length, 1);

  const tool = mcpTools.find((t) => t.name === 'mcp_var_stdio_read_env');
  assert.ok(tool);
  const callRes = await (tool as any).execute({});
  assert.ok(String(callRes.output?.[0]?.text).includes('late-secret-value-55|late-secret-value-55'));

  // 3. Error redaction: failing HTTP URL embeds vault secret OR sensitive process.env secret -> scrubbed everywhere,
  // while non-sensitive process.env variable is not falsely redacted
  const failRes = await upsertMcpServer('fail_secret_url', {
    url: 'http://127.0.0.1:1/mcp?token=${EXA_API_KEY}&proc=${MCP_PROC_SECRET}&tag=${MCP_NON_SECRET_TAG}',
  });
  assert.equal(failRes.connected, false);
  assert.ok(!String(failRes.error || '').includes('exa-vault-key-99999'));
  assert.ok(!String(failRes.error || '').includes('proc-secret-98765'));

  const testFailRes = await app.request('/api/mcp/fail_secret_url/test', { method: 'POST' });
  const testFailBody = (await testFailRes.json()) as { error?: string; status?: { error?: string } };
  assert.ok(!String(testFailBody.error || '').includes('proc-secret-98765'));
  assert.ok(!String(testFailBody.status?.error || '').includes('proc-secret-98765'));

  // 4. cwd round-trip in listMcpServersStatus
  const cwdStatus = await upsertMcpServer('cwd_stdio', {
    command: 'node',
    args: [echoEnvScript, '${MCP_NON_SECRET_TAG}'],
    cwd: testDir,
  });
  assert.equal(cwdStatus.cwd, testDir);

  await removeMcpServer('var_http');
  await removeMcpServer('var_stdio');
  await removeMcpServer('fail_secret_url');
  await removeMcpServer('cwd_stdio');
  await app.request('/api/mcp/secrets/EXA_API_KEY', { method: 'DELETE' });
  await app.request('/api/mcp/secrets/LATE_VAR', { method: 'DELETE' });
});

test('FileMcpOAuthStore: persists state with 0o600, serializes in-process refreshes, breaks dead-PID locks, and rejects busy locks', async () => {
  const store = new FileMcpOAuthStore('lock_test_srv', 120);
  await store.save({
    serverUrl: 'https://example.com/mcp',
    tokens: {
      access_token: 'access-secret-1111',
      token_type: 'Bearer',
      refresh_token: 'refresh-secret-2222',
      id_token: 'id-secret-4444',
    },
    clientInformation: {
      client_id: 'cid-1',
      client_secret: 'csecret-3333',
    },
  });

  const loaded = await store.load();
  assert.equal(loaded?.tokens?.access_token, 'access-secret-1111');
  const redactedValues = collectAllSecretValuesForRedaction();
  assert.ok(redactedValues.includes('access-secret-1111'));
  assert.ok(redactedValues.includes('refresh-secret-2222'));
  assert.ok(redactedValues.includes('id-secret-4444'));
  assert.ok(redactedValues.includes('csecret-3333'));

  // In-process concurrency: two concurrent withRefreshLock calls run strictly sequentially
  const order: string[] = [];
  await Promise.all([
    store.withRefreshLock(async () => {
      order.push('start-1');
      await new Promise((r) => setTimeout(r, 25));
      order.push('end-1');
    }),
    store.withRefreshLock(async () => {
      order.push('start-2');
      order.push('end-2');
    }),
  ]);
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);

  // Dead-PID stale lock is automatically recovered
  const lockPath = path.join(PATHS.secrets, '_mcp-oauth', 'lock_test_srv.json.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999999, token: 'dead', createdAt: Date.now() }));
  const recovered = await store.withRefreshLock(async () => 'recovered');
  assert.equal(recovered, 'recovered');

  // Live-PID lock held past timeout throws McpRefreshLockBusyError
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'other', createdAt: Date.now() }));
  try {
    await assert.rejects(() => store.withRefreshLock(async () => 'never'), McpRefreshLockBusyError);
  } finally {
    fs.rmSync(lockPath, { force: true });
    clearMcpOAuthState('lock_test_srv');
  }
});

test('Remote MCP OAuth end-to-end: 401 detection, loopback sign-in, ${VAR} clientSecret, auto-refresh on expiry, logout, and remote callback', async () => {
  const mock = await startMockOAuthMcpServer({ expectedClientSecret: 'google-client-secret-777' });

  // Store OAuth client secret in isolated MCP secrets vault
  await app.request('/api/mcp/secrets/GOOGLE_MCP_SECRET', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: 'google-client-secret-777' }),
  });

  // 1. Upsert OAuth-protected MCP server -> initially requires OAuth sign-in
  const putRes = await app.request('/api/mcp/colab_mock', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: `${mock.baseUrl}/mcp`,
      oauth: {
        clientId: 'colab-client-id',
        clientSecret: '${GOOGLE_MCP_SECRET}',
        scope: 'colab.read',
      },
    }),
  });
  assert.equal(putRes.status, 200);
  const initialStatus = (await putRes.json()) as any;
  assert.equal(initialStatus.connected, false);
  assert.equal(initialStatus.oauthStatus?.enabled, true);
  assert.equal(initialStatus.oauthStatus?.authorized, false);
  assert.equal(initialStatus.oauthStatus?.needsSignIn, true);
  assert.match(initialStatus.error || '', /OAuth 授权/);

  // 2. Start OAuth flow -> returns authorizationUrl and loopback redirectUrl
  const startRes = await app.request('/api/mcp/colab_mock/oauth/start', { method: 'POST' });
  assert.equal(startRes.status, 200);
  const started = (await startRes.json()) as {
    status: string;
    attemptId: string;
    authorizationUrl: string;
    redirectUrl: string;
  };
  assert.equal(started.status, 'pending');
  assert.ok(started.authorizationUrl.includes('colab-client-id'));

  // 3. Simulate browser redirect hitting the loopback callback server
  const callbackRedirect = mock.issueCode(started.authorizationUrl);
  const cbResponse = await fetch(callbackRedirect);
  assert.equal(cbResponse.status, 200);
  const cbHtml = await cbResponse.text();
  assert.ok(cbHtml.includes('授权成功'));

  // Poll attempt status until authorized
  let attemptView: any;
  for (let i = 0; i < 30; i += 1) {
    const pollRes = await app.request(`/api/mcp/colab_mock/oauth/attempt/${started.attemptId}`);
    attemptView = await pollRes.json();
    if (attemptView.status !== 'pending') break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(attemptView.status, 'authorized');
  assert.equal(attemptView.serverStatus?.connected, true);
  assert.equal(attemptView.serverStatus?.oauthStatus?.authorized, true);
  assert.equal(attemptView.serverStatus?.oauthStatus?.hasRefreshToken, true);
  assert.equal(mock.getLastTokenClientSecret(), 'google-client-secret-777');

  // 4. Call mounted MCP tool -> succeeds with v1 token
  const whoamiTool = mcpTools.find((t) => t.name === 'mcp_colab_mock_whoami');
  assert.ok(whoamiTool);
  const res1 = await (whoamiTool as any).execute({});
  assert.equal(res1.isError, false);
  assert.ok(String(res1.output?.[0]?.text).includes('ok-v1'));

  // 5. Simulate server token expiration -> next call gets 401 and auto-refreshes to v2!
  mock.rotateServerToken();
  const res2 = await (whoamiTool as any).execute({});
  assert.equal(res2.isError, false);
  assert.ok(String(res2.output?.[0]?.text).includes('ok-v2'));
  assert.equal(mock.getLastAuthHeader(), 'Bearer tok-access-v2');

  // 6. Logout clears tokens and disconnects server
  const logoutRes = await app.request('/api/mcp/colab_mock/oauth/logout', { method: 'POST' });
  assert.equal(logoutRes.status, 200);
  const logoutBody = (await logoutRes.json()) as { ok: boolean; status: any };
  assert.equal(logoutBody.ok, true);
  assert.equal(logoutBody.status.connected, false);
  assert.equal(logoutBody.status.oauthStatus?.authorized, false);
  assert.equal(readMcpOAuthStatusSync('colab_mock').authorized, false);

  // 7. Also verify manual pasted redirect URL completion flow (remote deployment fallback)
  const start2 = (await (
    await app.request('/api/mcp/colab_mock/oauth/start', { method: 'POST' })
  ).json()) as { status: string; attemptId: string; authorizationUrl: string };
  assert.equal(start2.status, 'pending');
  const pastedRedirect = mock.issueCode(start2.authorizationUrl);
  const completeRes = await app.request('/api/mcp/colab_mock/oauth/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attemptId: start2.attemptId, redirectUrl: pastedRedirect }),
  });
  assert.equal(completeRes.status, 200);
  const completeBody = (await completeRes.json()) as any;
  assert.equal(completeBody.status, 'authorized');
  assert.equal(completeBody.serverStatus?.connected, true);

  // 8. Also verify non-loopback HTTPS /api/mcp/oauth/callback flow in McpOAuthFlowManager
  const flowMgr = new McpOAuthFlowManager({
    reconnectServer: async (name) => testMcpServer(name),
  });
  await upsertMcpServer('colab_remote_cb', {
    url: `${mock.baseUrl}/mcp`,
    oauth: {
      clientId: 'colab-client-id',
      clientSecret: '${GOOGLE_MCP_SECRET}',
      callbackUrl: 'https://pibot.example.com/api/mcp/oauth/callback',
    },
  });
  const remoteStarted = await flowMgr.startSignIn('colab_remote_cb');
  assert.equal(remoteStarted.status, 'pending');
  if (remoteStarted.status === 'pending') {
    assert.equal(remoteStarted.redirectUrl, 'https://pibot.example.com/api/mcp/oauth/callback');
    const cbUrl = new URL(mock.issueCode(remoteStarted.authorizationUrl));
    const cbRes = await flowMgr.handleHttpCallback({
      state: cbUrl.searchParams.get('state') || undefined,
      code: cbUrl.searchParams.get('code') || undefined,
      iss: cbUrl.searchParams.get('iss') || undefined,
    });
    assert.equal(cbRes.status, 200);
    assert.ok(cbRes.html.includes('授权成功'));
    assert.equal(flowMgr.getAttempt('colab_remote_cb', remoteStarted.attemptId)?.status, 'authorized');
  }
  flowMgr.closeAll();

  // 9. callbackUrl protocol validation & HTTP callback error/XSS escaping & cancel endpoint
  await upsertMcpServer('bad_cb_proto', {
    url: `${mock.baseUrl}/mcp`,
    oauth: { callbackUrl: 'javascript:alert(1)' },
  });
  const badProtoStart = await app.request('/api/mcp/bad_cb_proto/oauth/start', { method: 'POST' });
  assert.equal(badProtoStart.status, 400);

  await upsertMcpServer('bad_cb_http', {
    url: `${mock.baseUrl}/mcp`,
    oauth: { callbackUrl: 'http://remote.example.com/api/mcp/oauth/callback' },
  });
  const badHttpStart = await app.request('/api/mcp/bad_cb_http/oauth/start', { method: 'POST' });
  assert.equal(badHttpStart.status, 400);

  const escapedHtml = renderOAuthCallbackHtml({
    ok: false,
    message: 'err',
    details: '<script>alert(1)</script>',
  });
  assert.ok(!escapedHtml.includes('<script>alert(1)</script>'));
  assert.ok(escapedHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  const badStateCb = await app.request('/api/mcp/oauth/callback?state=missing&code=abc');
  assert.equal(badStateCb.status, 400);

  // Logout first so /oauth/start returns a pending browser step, then cancel via POST /oauth/cancel
  await app.request('/api/mcp/colab_mock/oauth/logout', { method: 'POST' });
  const start3 = (await (
    await app.request('/api/mcp/colab_mock/oauth/start', { method: 'POST' })
  ).json()) as { status: string; attemptId: string };
  assert.equal(start3.status, 'pending');
  const cancelRes = await app.request('/api/mcp/colab_mock/oauth/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attemptId: start3.attemptId }),
  });
  assert.equal(cancelRes.status, 200);
  const cancelledAttempt = (await (
    await app.request(`/api/mcp/colab_mock/oauth/attempt/${start3.attemptId}`)
  ).json()) as { status: string };
  assert.equal(cancelledAttempt.status, 'cancelled');

  await removeMcpServer('bad_cb_proto');
  await removeMcpServer('bad_cb_http');
  await removeMcpServer('colab_mock');
  await removeMcpServer('colab_remote_cb');
  await app.request('/api/mcp/secrets/GOOGLE_MCP_SECRET', { method: 'DELETE' });
});

test('MCP ${VAR} fallback blocks all pi-ai provider env keys and PI_BOT_*, allows file/socket path vars, and masks/restores plaintext secrets', async () => {
  const {
    MCP_MASKED_SECRET,
    McpVariableError,
    isBlockedMcpProcessEnvVar,
    resolveMcpString,
  } = await import('../src/domain/mcp-secrets.js');
  const { loadMcpConfig } = await import('../src/domain/mcp-config.js');

  for (const blockedVar of [
    'PI_BOT_PASSWORD',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_CLOUD_API_KEY',
    'MOONSHOT_API_KEY',
    'MINIMAX_API_KEY',
    'ZAI_API_KEY',
    'NVIDIA_API_KEY',
    'CEREBRAS_API_KEY',
    'FIREWORKS_API_KEY',
    'BASETEN_API_KEY',
    'OPENCODE_API_KEY',
    'KIMI_API_KEY',
    'HF_TOKEN',
    'COPILOT_GITHUB_TOKEN',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'NPM_TOKEN',
  ]) {
    assert.equal(isBlockedMcpProcessEnvVar(blockedVar), true, `${blockedVar} must be blocked from host process.env`);
  }

  for (const allowedPathVar of ['GOOGLE_APPLICATION_CREDENTIALS', 'SSH_AUTH_SOCK', 'PATH', 'HOME']) {
    assert.equal(isBlockedMcpProcessEnvVar(allowedPathVar), false, `${allowedPathVar} must not be falsely blocked`);
  }

  const prevPw = process.env.PI_BOT_PASSWORD;
  const prevOpenAi = process.env.OPENAI_API_KEY;
  const prevGac = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  process.env.PI_BOT_PASSWORD = 'super-secret-host-pw';
  process.env.OPENAI_API_KEY = 'sk-host-secret-key';
  process.env.GOOGLE_APPLICATION_CREDENTIALS = '/etc/gcp/service-account.json';
  try {
    assert.throws(
      () => resolveMcpString('Bearer ${PI_BOT_PASSWORD}', 'evil-mcp', {}, new Set()),
      McpVariableError,
    );
    assert.throws(
      () => resolveMcpString('Bearer ${OPENAI_API_KEY}', 'evil-mcp', {}, new Set()),
      McpVariableError,
    );
    // File path env var is allowed without vault
    assert.equal(
      resolveMcpString('${GOOGLE_APPLICATION_CREDENTIALS}', 'gcp-mcp', {}, new Set()),
      '/etc/gcp/service-account.json',
    );
    // Explicit MCP vault entry still overrides and works
    const used = new Set<string>();
    const resolved = resolveMcpString('Bearer ${OPENAI_API_KEY}', 'ok-mcp', { OPENAI_API_KEY: 'vault-only-key' }, used);
    assert.equal(resolved, 'Bearer vault-only-key');
    assert.ok(used.has('vault-only-key'));
  } finally {
    if (prevPw === undefined) delete process.env.PI_BOT_PASSWORD;
    else process.env.PI_BOT_PASSWORD = prevPw;
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
    if (prevGac === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    else process.env.GOOGLE_APPLICATION_CREDENTIALS = prevGac;
  }

  // Plaintext secrets in oauth.clientSecret and secret headers are masked in listMcpServersStatus
  // and restored when updated with MCP_MASKED_SECRET, while ${VAR} placeholders remain visible.
  await upsertMcpServer('masked_secret_srv', {
    url: 'https://127.0.0.1:1/mcp',
    headers: {
      Authorization: 'Bearer raw-secret-header-token',
      'X-Custom': '${VISIBLE_PLACEHOLDER}',
    },
    oauth: {
      clientId: 'my-client',
      clientSecret: 'raw-oauth-client-secret',
    },
  });
  try {
    const status = listMcpServersStatus().find((s) => s.name === 'masked_secret_srv');
    assert.ok(status);
    assert.equal(status.oauth?.clientSecret, MCP_MASKED_SECRET, 'plaintext clientSecret must be masked in status API');
    assert.equal(status.headers?.Authorization, MCP_MASKED_SECRET, 'plaintext Authorization header must be masked');
    assert.equal(status.headers?.['X-Custom'], '${VISIBLE_PLACEHOLDER}', '${VAR} placeholder must stay unmasked');

    // Editing another field while submitting MCP_MASKED_SECRET preserves the original plaintext on disk
    await upsertMcpServer('masked_secret_srv', {
      url: 'https://127.0.0.1:1/mcp',
      headers: {
        Authorization: MCP_MASKED_SECRET,
        'X-Custom': '${VISIBLE_PLACEHOLDER}',
      },
      oauth: {
        clientId: 'my-client-updated',
        clientSecret: MCP_MASKED_SECRET,
      },
    });
    const savedOnDisk = loadMcpConfig().mcpServers?.masked_secret_srv;
    assert.ok(savedOnDisk && !('command' in savedOnDisk));
    assert.equal(savedOnDisk.oauth?.clientId, 'my-client-updated');
    assert.equal(savedOnDisk.oauth?.clientSecret, 'raw-oauth-client-secret');
    assert.equal(savedOnDisk.headers?.Authorization, 'Bearer raw-secret-header-token');
  } finally {
    await removeMcpServer('masked_secret_srv');
  }
});


test('MCP status 对 args / url query 的明文密钥同样掩码，提交哨兵后落盘仍是明文（P2）', async () => {
  const { MCP_MASKED_SECRET } = await import('../src/domain/mcp-secrets.js');
  const { loadMcpConfig } = await import('../src/domain/mcp-config.js');
  const plainArgValue = 'plain-arg-value-1234';
  const plainQueryValue = 'plain-query-value-5678';

  await upsertMcpServer('masked_args_srv', {
    command: process.execPath,
    args: ['-e', 'process.exit(0)', `--token=${plainArgValue}`, '--port=8080'],
  });
  try {
    const argsStatus = listMcpServersStatus().find((s) => s.name === 'masked_args_srv');
    assert.ok(argsStatus);
    assert.deepEqual(argsStatus.args, [
      '-e',
      'process.exit(0)',
      `--token=${MCP_MASKED_SECRET}`,
      '--port=8080',
    ]);

    // 提交带哨兵的 args：按 flag 名还原，落盘仍是明文
    await upsertMcpServer('masked_args_srv', {
      command: process.execPath,
      args: ['-e', 'process.exit(0)', `--token=${MCP_MASKED_SECRET}`, '--port=8080'],
    });
    const savedArgs = loadMcpConfig().mcpServers?.masked_args_srv;
    assert.ok(savedArgs && 'command' in savedArgs);
    assert.deepEqual(savedArgs.args, ['-e', 'process.exit(0)', `--token=${plainArgValue}`, '--port=8080']);
  } finally {
    await removeMcpServer('masked_args_srv');
  }

  await upsertMcpServer('masked_url_srv', {
    url: `https://127.0.0.1:1/mcp?api_key=${plainQueryValue}&limit=10`,
  });
  try {
    const urlStatus = listMcpServersStatus().find((s) => s.name === 'masked_url_srv');
    assert.ok(urlStatus);
    assert.equal(urlStatus.url, `https://127.0.0.1:1/mcp?api_key=${MCP_MASKED_SECRET}&limit=10`);

    await upsertMcpServer('masked_url_srv', {
      url: `https://127.0.0.1:1/mcp?api_key=${MCP_MASKED_SECRET}&limit=10`,
    });
    const savedUrl = loadMcpConfig().mcpServers?.masked_url_srv;
    assert.ok(savedUrl && !('command' in savedUrl));
    assert.equal(savedUrl.url, `https://127.0.0.1:1/mcp?api_key=${plainQueryValue}&limit=10`);
  } finally {
    await removeMcpServer('masked_url_srv');
  }
});

test('MCP status 提交空 clientSecret 会删除已保存的 secret（P4）', async () => {
  const { loadMcpConfig } = await import('../src/domain/mcp-config.js');

  await upsertMcpServer('masked_oauth_clear', {
    url: 'https://127.0.0.1:1/mcp',
    oauth: { clientId: 'cid', clientSecret: 'stored-oauth-secret-value' },
  });
  try {
    const before = loadMcpConfig().mcpServers?.masked_oauth_clear;
    assert.ok(before && !('command' in before));
    assert.equal(before.oauth?.clientSecret, 'stored-oauth-secret-value');

    await upsertMcpServer('masked_oauth_clear', {
      url: 'https://127.0.0.1:1/mcp',
      oauth: { clientId: 'cid', clientSecret: '' },
    });
    const after = loadMcpConfig().mcpServers?.masked_oauth_clear;
    assert.ok(after && !('command' in after));
    assert.equal(after.oauth !== undefined && 'clientSecret' in after.oauth, false);
    assert.equal(after.oauth?.clientId, 'cid');
  } finally {
    await removeMcpServer('masked_oauth_clear');
  }
});

test('禁用 MCP 服务取消在途 OAuth；授权途中被禁用时收敛成明确错误而不是 authorized', async () => {
  const mock = await startMockOAuthMcpServer();
  const clientSecret = 'plain-oauth-client-secret';

  const startFlow = async (id: string) => {
    await upsertMcpServer(id, { url: `${mock.baseUrl}/mcp`, oauth: { clientId: 'colab-client-id', clientSecret } });
    const started = await app.request(`/api/mcp/${id}/oauth/start`, { method: 'POST' });
    assert.equal(started.status, 200);
    return (await started.json()) as { status: string; attemptId: string; authorizationUrl: string };
  };
  const view = async (id: string, attemptId: string) => {
    const res = await app.request(`/api/mcp/${id}/oauth/attempt/${attemptId}`);
    assert.equal(res.status, 200);
    return (await res.json()) as { status: string; error?: string };
  };

  // 1. 授权进行中点「禁用」→ 在途授权必须被取消（旧行为：禁用只断连接，回调回来照样换令牌、照样连）。
  const first = await startFlow('cancel_mock');
  assert.equal(first.status, 'pending');
  await setMcpServerEnabled('cancel_mock', false);
  const afterDisable = await view('cancel_mock', first.attemptId);
  assert.equal(afterDisable.status, 'cancelled', '禁用必须取消在途 OAuth 授权');
  assert.equal(loadMcpConfig().mcpServers?.cancel_mock?.enabled, false, '禁用仍然写进 mcp.json');
  // 令牌存储不该被这次取消清掉（禁用不是登出，重新启用还能接着用）。
  assert.equal(readMcpOAuthStatusSync('cancel_mock').authorized, false);

  // 2. 另一个窗口在授权途中把服务禁用（直接改 mcp.json 模拟并发写；走 setMcpServerEnabled 会先取消授权，
  //    测不到 finalize 这条路）→ 回调完成时必须是明确的「已禁用」错误，不是「已授权但连不上」。
  const second = await startFlow('raced_mock');
  assert.equal(second.status, 'pending');
  const cfg = loadMcpConfig();
  cfg.mcpServers!.raced_mock = { ...(cfg.mcpServers!.raced_mock as Record<string, unknown>), enabled: false } as never;
  saveMcpConfig(cfg);

  const redirectUrl = mock.issueCode(second.authorizationUrl);
  const completed = await app.request('/api/mcp/raced_mock/oauth/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attemptId: second.attemptId, redirectUrl }),
  });
  assert.equal(completed.status, 200);
  const completedBody = (await completed.json()) as { status: string; error?: string; serverStatus?: any };
  assert.equal(completedBody.status, 'error', '被禁用的服务不许标成 authorized');
  assert.match(completedBody.error ?? '', /已禁用/, '错误文案要说清是被禁用，而不是连接失败');
  assert.equal(completedBody.serverStatus?.connected, false, '没有偷偷连上');
  assert.equal(mcpTools.some((t) => t.name.startsWith('mcp_raced_mock_')), false, '没有偷偷挂上工具');

  // 3. 反向对照：同样一条流程，服务没被禁用时仍然是 authorized —— 上面两条不是在测「OAuth 永远失败」。
  const third = await startFlow('happy_mock');
  assert.equal(third.status, 'pending');
  const okRedirect = mock.issueCode(third.authorizationUrl);
  const okRes = await app.request('/api/mcp/happy_mock/oauth/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attemptId: third.attemptId, redirectUrl: okRedirect }),
  });
  assert.equal(okRes.status, 200);
  const okBody = (await okRes.json()) as { status: string };
  assert.equal(okBody.status, 'authorized');

  for (const id of ['cancel_mock', 'raced_mock', 'happy_mock']) {
    await removeMcpServer(id);
  }
});

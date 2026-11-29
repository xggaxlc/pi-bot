import './hermetic-models.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-mcp-vars-oauth-'));
export const dataDir = path.join(testDir, 'data');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';
process.env.MCP_PROC_SECRET = 'proc-secret-98765';
process.env.MCP_NON_SECRET_TAG = 'plain-tag-value-abc';

export const { app, platform } = await import('../../src/server.js');
export const { PATHS } = await import('../../src/config.js');
export const { loadSecurityPolicy, saveSecurityPolicy } = await import('../../src/domain/security.js');
export const { collectAllSecretValuesForRedaction } = await import('../../src/domain/secrets.js');
export const { createSecretsGuard } = await import('../../src/plugins/coding/secrets-guard.js');
export const { FileMcpOAuthStore, clearMcpOAuthState, readMcpOAuthStatusSync } = await import(
  '../../src/domain/mcp-oauth-store.js'
);
export const {
  closeAllMcpClients,
  listMcpServersStatus,
  mcpTools,
  removeMcpServer,
  setMcpServerEnabled,
  testMcpServer,
  upsertMcpServer,
} = await import('../../src/plugins/mcp.js');
export const { McpOAuthFlowManager, renderOAuthCallbackHtml } = await import('../../src/runtime/mcp-oauth.js');
export const { loadMcpConfig, saveMcpConfig } = await import('../../src/domain/mcp-config.js');
export const { McpRefreshLockBusyError } = await import('@earendil-works/pi-mcp/oauth');

export const serversToClose: http.Server[] = [];

export function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function startMockOAuthMcpServer(options: { expectedClientSecret?: string } = {}) {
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

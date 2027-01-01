// MCP 服务路由（D129 Step 3）：原 src/server.ts 的 `// ---- mcp` 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import { arr, bool, lit, map, num, obj, opt, str, union } from '@earendil-works/pi-schema';
import {
  SecretValidationError,
  assertValidSecretName,
} from '../domain/secrets.js';
import type { McpServerProtocol } from '../contracts/mcp.js';
import { normalizeMcpCallTimeoutMs, normalizeMcpProtocol } from '../domain/mcp-config.js';
import {
  deleteMcpSecret,
  listMcpSecrets,
  setMcpSecret,
} from '../domain/mcp-secrets.js';
import {
  listMcpServersStatus,
  reconnectMcpServersReferencingVar,
  removeMcpServer,
  setMcpServerEnabled,
  testMcpServer,
  upsertMcpServer,
} from '../runtime/mcp-manager.js';
import { globalMcpElicitationManager } from '../runtime/mcp-elicitation.js';
import { McpOAuthHttpError, globalMcpOAuthFlow } from '../runtime/mcp-oauth.js';
import { createLogger } from '../log.js';
import type { EventBus } from '../runtime/events.js';
import { parseJsonBody } from './http.js';

export interface McpRouteDeps {
  readonly events: EventBus;
}

const log = createLogger('mcp-route');

const mcpOAuthSchema = obj(
  {
    clientId: opt(str()),
    clientSecret: opt(str()),
    callbackPort: opt(num()),
    callbackUrl: opt(str()),
    scope: opt(str()),
    clientName: opt(str()),
    clientRegistration: opt(union([lit('auto'), lit('dcr'), lit('cimd')])),
    authServerMetadataUrl: opt(str()),
  },
  { open: true },
);

const mcpServerSchema = obj(
  {
    command: opt(str()),
    args: opt(arr(str())),
    env: opt(map(str())),
    cwd: opt(str()),
    url: opt(str()),
    headers: opt(map(str())),
    oauth: opt(mcpOAuthSchema),
    enabled: opt(bool()),
    callTimeoutMs: opt(num()),
    protocol: opt(str()),
  },
  { open: true },
);

const toggleMcpEnabledSchema = obj({
  enabled: bool(),
});

const putMcpSecretSchema = obj({
  value: str(),
  label: opt(str()),
});

const completeMcpOAuthSchema = obj({
  attemptId: str(),
  redirectUrl: str(),
});

const cancelMcpOAuthSchema = obj({
  attemptId: opt(str()),
});

function decodeParam(raw: string | undefined): string | undefined {
  if (!raw) return '';
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    return undefined;
  }
}

const mcpElicitationContentValueSchema = union([str(), bool(), num(), arr(union([str(), bool(), num()]))]);

const mcpElicitationDecisionSchema = obj(
  {
    action: union([lit('accept'), lit('decline'), lit('cancel')]),
    content: opt(map(mcpElicitationContentValueSchema)),
  },
  { open: true },
);

export function registerMcp(app: Hono, platform: McpRouteDeps): void {
  globalMcpElicitationManager.setEventBus(platform.events);
  app.get('/api/mcp', (c) => {
    return c.json(listMcpServersStatus());
  });

  app.get('/api/mcp/secrets', (c) => {
    return c.json({ secrets: listMcpSecrets() });
  });

  app.put('/api/mcp/secrets/:name', async (c) => {
    const name = decodeParam(c.req.param('name'));
    if (name === undefined) return c.json({ error: '变量名编码不合法' }, 400);
    const body = await parseJsonBody(c, putMcpSecretSchema);
    try {
      const secret = setMcpSecret({
        name,
        value: body.value,
        label: body.label,
      });
      await reconnectMcpServersReferencingVar(secret.name);
      return c.json({ secret });
    } catch (error) {
      if (error instanceof SecretValidationError) {
        return c.json({ error: error.message }, 400);
      }
      throw error;
    }
  });

  app.delete('/api/mcp/secrets/:name', async (c) => {
    const name = decodeParam(c.req.param('name'));
    if (name === undefined) return c.json({ error: '变量名编码不合法' }, 400);
    try {
      assertValidSecretName(name);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : '变量名不合法' }, 400);
    }
    const deleted = deleteMcpSecret(name);
    if (deleted) {
      await reconnectMcpServersReferencingVar(name);
    }
    return c.json({ ok: true, deleted });
  });

  app.get('/api/mcp/oauth/callback', async (c) => {
    c.header('Cache-Control', 'no-store');
    const result = await globalMcpOAuthFlow.handleHttpCallback({
      state: c.req.query('state'),
      code: c.req.query('code'),
      error: c.req.query('error'),
      error_description: c.req.query('error_description'),
      iss: c.req.query('iss'),
    });
    return c.html(result.html, result.status as 200);
  });

  app.post('/api/mcp/:id/oauth/start', async (c) => {
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ error: '服务 ID 不能为空' }, 400);
    try {
      const res = await globalMcpOAuthFlow.startSignIn(id);
      return c.json(res);
    } catch (error) {
      if (error instanceof McpOAuthHttpError) {
        return c.json({ error: error.message }, error.statusCode as 400);
      }
      log.error(`MCP OAuth start failed for ${id}`, error);
      return c.json({ error: '启动 MCP OAuth 授权失败，请稍后重试' }, 500);
    }
  });

  app.get('/api/mcp/:id/oauth/attempt/:attemptId', (c) => {
    const id = decodeParam(c.req.param('id'));
    const attemptId = decodeParam(c.req.param('attemptId'));
    if (!id || !attemptId) {
      return c.json({ error: 'OAuth 授权会话不存在或已失效' }, 404);
    }
    const attempt = globalMcpOAuthFlow.getAttempt(id, attemptId);
    if (!attempt) {
      return c.json({ error: 'OAuth 授权会话不存在或已失效' }, 404);
    }
    return c.json(attempt);
  });

  app.post('/api/mcp/:id/oauth/complete', async (c) => {
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ error: '服务 ID 不能为空' }, 400);
    const body = await parseJsonBody(c, completeMcpOAuthSchema);
    try {
      const attempt = await globalMcpOAuthFlow.completeWithRedirectUrl(id, body.attemptId, body.redirectUrl);
      return c.json(attempt);
    } catch (error) {
      if (error instanceof McpOAuthHttpError) {
        return c.json({ error: error.message }, error.statusCode as 400);
      }
      log.error(`MCP OAuth complete failed for ${id}`, error);
      return c.json({ error: '完成 MCP OAuth 授权失败，请稍后重试' }, 500);
    }
  });

  app.post('/api/mcp/:id/oauth/cancel', async (c) => {
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ ok: true, cancelled: false });
    const body = await parseJsonBody(c, cancelMcpOAuthSchema, { fallback: {} });
    const cancelled = globalMcpOAuthFlow.cancelAttempt(id, body.attemptId);
    return c.json({ ok: true, cancelled });
  });

  app.post('/api/mcp/:id/oauth/logout', async (c) => {
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ error: '服务 ID 不能为空' }, 400);
    try {
      const status = await globalMcpOAuthFlow.logout(id);
      return c.json({ ok: true, status });
    } catch (error) {
      if (error instanceof McpOAuthHttpError) {
        return c.json({ error: error.message }, error.statusCode as 400);
      }
      log.error(`MCP OAuth logout failed for ${id}`, error);
      return c.json({ error: '退出 MCP OAuth 授权失败，请稍后重试' }, 500);
    }
  });

  app.put('/api/mcp/:id', async (c) => {
    const id = decodeParam(c.req.param('id'));
    if (!id || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
      return c.json({ error: '无效的 MCP 服务 ID，只允许英文字母、数字、下划线与连字符' }, 400);
    }

    const body = await parseJsonBody(c, mcpServerSchema);

    const isStdio = typeof body.command === 'string' && body.command.trim().length > 0;
    const isSse = typeof body.url === 'string' && body.url.trim().length > 0;
    if (!isStdio && !isSse) {
      return c.json({ error: 'MCP 服务配置必须提供有效的 command 命令行或 url 端点' }, 400);
    }

    let callTimeoutMs: number | undefined;
    let protocol: McpServerProtocol;
    try {
      callTimeoutMs = normalizeMcpCallTimeoutMs(body.callTimeoutMs);
      protocol = normalizeMcpProtocol(body.protocol);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }

    const nextInput = { ...body };
    if (callTimeoutMs !== undefined) {
      nextInput.callTimeoutMs = callTimeoutMs;
    } else {
      delete nextInput.callTimeoutMs;
    }
    if (protocol === '2026-07-28') {
      nextInput.protocol = protocol;
    } else {
      delete nextInput.protocol;
    }

    try {
      const status = await upsertMcpServer(id, nextInput as Parameters<typeof upsertMcpServer>[1]);
      return c.json(status);
    } catch (error) {
      log.error(`Failed to save MCP server ${id}`, error);
      return c.json({ error: '保存 MCP 服务失败，请稍后重试' }, 500);
    }
  });

  app.patch('/api/mcp/:id/enabled', async (c) => {
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ error: '服务 ID 不能为空' }, 400);

    const body = await parseJsonBody(c, toggleMcpEnabledSchema);
    try {
      const status = await setMcpServerEnabled(id, body.enabled);
      if (!status) {
        return c.json({ error: `MCP 服务 "${id}" 不存在` }, 404);
      }
      return c.json(status);
    } catch (error) {
      log.error(`Failed to toggle MCP server ${id}`, error);
      return c.json({ error: '更新 MCP 服务状态失败，请稍后重试' }, 500);
    }
  });

  app.delete('/api/mcp/:id', async (c) => {
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ error: '服务 ID 不能为空' }, 400);

    try {
      const removed = await removeMcpServer(id);
      if (!removed) {
        return c.json({ error: `MCP 服务 "${id}" 不存在` }, 404);
      }
      return c.json({ ok: true, id });
    } catch (error) {
      log.error(`Failed to remove MCP server ${id}`, error);
      return c.json({ error: '删除 MCP 服务失败，请稍后重试' }, 500);
    }
  });

  app.post('/api/mcp/:id/test', async (c) => {
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ ok: false, error: '服务 ID 不能为空' }, 400);

    try {
      const result = await testMcpServer(id);
      return c.json(result);
    } catch (error) {
      log.error(`Failed to test MCP server ${id}`, error);
      return c.json({ ok: false, error: '测试 MCP 服务失败，请稍后重试' }, 500);
    }
  });

  app.get('/api/mcp/elicitations', (c) => {
    return c.json(globalMcpElicitationManager.listPending());
  });

  app.post('/api/mcp/elicitations/:id/decide', async (c) => {
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ error: 'Elicitation ID is required' }, 400);

    const parsed = await parseJsonBody(c, mcpElicitationDecisionSchema);
    const result = globalMcpElicitationManager.decide(id, parsed);
    if (!result.ok) {
      return c.json({ error: result.error }, 404);
    }
    return c.json({ ok: true, id, action: result.action });
  });
}

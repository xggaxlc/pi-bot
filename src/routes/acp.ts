import type { Hono } from 'hono';
import { arr, bool, map, num, obj, opt, str } from '@earendil-works/pi-schema';
import {
  AcpConfigValidationError,
  findBotsBoundToAcpAgent,
  formatBoundAcpBotsError,
  isValidAcpAgentId,
} from '../domain/acp-config.js';
import type { AcpAgentInput } from '../contracts/acp.js';
import { AcpAuthHttpError, globalAcpAuthFlow } from '../runtime/acp-auth.js';
import {
  AcpClientError,
  fetchAcpAgentUsage,
  listAcpAgentsStatus,
  logoutAcpAgent,
  probeAcpAgent,
  removeAcpAgent,
  setAcpAgentEnabled,
  upsertAcpAgent,
} from '../runtime/acp-manager.js';
import type { DomainStore } from '../domain/store.js';
import type { GlobalChange } from '../domain/types.js';
import { parseJsonBody } from './http.js';

export interface AcpRouteDeps {
  readonly store: Pick<DomainStore, 'listBots'>;
  markGlobal(what: GlobalChange): void;
}

const acpAgentSchema = obj(
  {
    name: opt(str()),
    description: opt(str()),
    command: str(),
    args: opt(arr(str())),
    env: opt(map(str())),
    unsetEnvKeys: opt(arr(str())),
    cwd: opt(str()),
    defaultModel: opt(str()),
    defaultThinkingLevel: opt(str()),
    permissionMode: opt(str()),
    timeoutSec: opt(num()),
    enabled: opt(bool()),
  },
  { open: true },
);

const toggleAcpEnabledSchema = obj({
  enabled: bool(),
});

const startAcpAuthSchema = obj({
  methodId: opt(str()),
});

const submitAcpAuthCodeSchema = obj({
  attemptId: str(),
  code: str(),
});

const cancelAcpAuthSchema = obj({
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

export function registerAcp(app: Hono, platform: AcpRouteDeps): void {
  app.get('/api/acp', (c) => {
    return c.json(listAcpAgentsStatus());
  });

  app.put('/api/acp/:id', async (c) => {
    const id = decodeParam(c.req.param('id'));
    if (!id || !isValidAcpAgentId(id)) {
      return c.json(
        { error: '无效的 ACP 智能体 ID，只允许英文字母、数字、点、下划线与连字符（最多 64 位）' },
        400,
      );
    }
    const body = await parseJsonBody(c, acpAgentSchema);
    try {
      const agent = upsertAcpAgent(id, body as AcpAgentInput);
      platform.markGlobal('settings');
      return c.json({ ok: true, agent });
    } catch (error) {
      if (error instanceof AcpConfigValidationError) {
        return c.json({ error: error.message }, 400);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.patch('/api/acp/:id', async (c) => {
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ error: '智能体 ID 不能为空' }, 400);
    const body = await parseJsonBody(c, toggleAcpEnabledSchema);
    try {
      const agent = await setAcpAgentEnabled(id, body.enabled);
      if (!agent) {
        return c.json({ error: `ACP 智能体 "${id}" 不存在` }, 404);
      }
      platform.markGlobal('settings');
      return c.json({ ok: true, agent });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.delete('/api/acp/:id', async (c) => {
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ error: '智能体 ID 不能为空' }, 400);
    // Deleting an agent that a bot still drives directly would leave that bot pointing at nothing: every message to it
    // would fail with "未找到 ACP 智能体". Refuse and name the bots instead of cascading silently.
    const boundBots = findBotsBoundToAcpAgent(platform.store.listBots(), id);
    if (boundBots.length > 0) {
      return c.json(
        {
          error: formatBoundAcpBotsError(id, boundBots),
          bots: boundBots,
        },
        409,
      );
    }
    try {
      const deleted = await removeAcpAgent(id);
      if (!deleted) {
        return c.json({ error: `ACP 智能体 "${id}" 不存在` }, 404);
      }
      platform.markGlobal('settings');
      return c.json({ ok: true, deleted: true });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.post('/api/acp/:id/test', async (c) => {
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ ok: false, error: '智能体 ID 不能为空' }, 400);
    try {
      const status = await probeAcpAgent(id);
      const ok = status.connected && !status.needsAuth;
      platform.markGlobal('settings');
      return c.json({
        ok,
        status,
        ...(!ok && status.error ? { error: status.error } : {}),
      });
    } catch (error) {
      if (error instanceof AcpClientError && error.code === 'not_found') {
        return c.json({ ok: false, error: error.message }, 404);
      }
      return c.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.post('/api/acp/:id/usage', async (c) => {
    c.header('Cache-Control', 'no-store');
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ ok: false, error: '智能体 ID 不能为空' }, 400);
    try {
      const usage = await fetchAcpAgentUsage(id);
      return c.json({ ok: true, usage });
    } catch (error) {
      if (error instanceof AcpClientError) {
        if (error.code === 'not_found') {
          return c.json({ ok: false, error: error.message, code: error.code }, 404);
        }
        if (error.code === 'disabled') {
          return c.json({ ok: false, error: error.message, code: error.code }, 400);
        }
        return c.json({ ok: false, error: error.message, code: error.code });
      }
      return c.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.post('/api/acp/:id/auth/start', async (c) => {
    c.header('Cache-Control', 'no-store');
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ error: '智能体 ID 不能为空' }, 400);
    const body = await parseJsonBody(c, startAcpAuthSchema, { fallback: {} });
    try {
      const attempt = await globalAcpAuthFlow.startAuth(id, body.methodId);
      return c.json(attempt);
    } catch (error) {
      if (error instanceof AcpAuthHttpError) {
        return c.json({ error: error.message }, error.statusCode as 400);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.get('/api/acp/:id/auth/attempt/:attemptId', (c) => {
    c.header('Cache-Control', 'no-store');
    const id = decodeParam(c.req.param('id'));
    const attemptId = decodeParam(c.req.param('attemptId'));
    if (!id || !attemptId) {
      return c.json({ error: 'ACP 授权会话不存在或已过期' }, 404);
    }
    const attempt = globalAcpAuthFlow.getAttempt(id, attemptId);
    if (!attempt) {
      return c.json({ error: 'ACP 授权会话不存在或已过期' }, 404);
    }
    return c.json(attempt);
  });

  app.post('/api/acp/:id/auth/submit', async (c) => {
    c.header('Cache-Control', 'no-store');
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ error: '智能体 ID 不能为空' }, 400);
    const body = await parseJsonBody(c, submitAcpAuthCodeSchema);
    try {
      const attempt = globalAcpAuthFlow.submitCode(id, body.attemptId, body.code);
      return c.json(attempt);
    } catch (error) {
      if (error instanceof AcpAuthHttpError) {
        return c.json({ error: error.message }, error.statusCode as 400);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.post('/api/acp/:id/auth/cancel', async (c) => {
    c.header('Cache-Control', 'no-store');
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ ok: true, cancelled: false });
    const body = await parseJsonBody(c, cancelAcpAuthSchema, { fallback: {} });
    const cancelled = globalAcpAuthFlow.cancelAttempt(id, body.attemptId);
    return c.json({ ok: true, cancelled });
  });

  app.post('/api/acp/:id/auth/logout', async (c) => {
    c.header('Cache-Control', 'no-store');
    const id = decodeParam(c.req.param('id'));
    if (!id) return c.json({ error: '智能体 ID 不能为空' }, 400);
    globalAcpAuthFlow.cancelAttempt(id);
    try {
      const status = await logoutAcpAgent(id);
      platform.markGlobal('settings');
      return c.json({ ok: true, status });
    } catch (error) {
      if (error instanceof AcpClientError && error.code === 'not_found') {
        return c.json({ error: error.message }, 404);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });
}

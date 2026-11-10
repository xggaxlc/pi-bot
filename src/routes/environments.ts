// 远程运行环境（SSH / pi-env）路由（D129 Step 2）：原 src/server.ts 的 environments 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import { HostKeyChangedError, HostKeyUnknownError, SshError } from '@earendil-works/pi-env';
import {
  deleteEnvironment,
  detectDefaultIdentityFile,
  getEnvironment,
  listEnvironments,
  parseLocalSshConfig,
  sanitizeSshError,
  upsertEnvironment,
  validateEnvironmentConfig,
  type RemoteEnvironmentConfig,
} from '../domain/environments.js';
import type { Platform } from '../runtime/platform.js';
import { parseJsonBody } from './http.js';

export function registerEnvironments(app: Hono, platform: Platform): void {
  function maskEnvironment(env: RemoteEnvironmentConfig) {
    return {
      id: env.id,
      name: env.name,
      description: env.description,
      host: env.host,
      port: env.port,
      user: env.user,
      cwd: env.cwd,
      hasIdentityFile: Boolean(env.identityFile),
      enabled: env.enabled !== false,
    };
  }

  app.get('/api/environments', (c) => {
    return c.json(listEnvironments().map(maskEnvironment));
  });

  app.get('/api/environments/ssh-config', (c) => {
    const hosts = parseLocalSshConfig();
    const defaultIdentityFile = detectDefaultIdentityFile();
    return c.json({ hosts, defaultIdentityFile });
  });

  app.put('/api/environments/:id', async (c) => {
    const id = c.req.param('id');
    const body = ((await parseJsonBody(c, {})) || {}) as Partial<RemoteEnvironmentConfig>;
    const existing = getEnvironment(id);
    const candidate = {
      ...(existing?.identityFile ? { identityFile: existing.identityFile } : {}),
      ...body,
      id,
    };
    try {
      validateEnvironmentConfig(candidate);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    platform.closeEnvironmentConnection(id);
    const saved = upsertEnvironment(candidate);
    return c.json(maskEnvironment(saved));
  });

  app.delete('/api/environments/:id', (c) => {
    const id = c.req.param('id');
    const existing = getEnvironment(id);
    if (!existing) {
      return c.json({ error: '运行环境不存在' }, 404);
    }
    platform.closeEnvironmentConnection(id);
    deleteEnvironment(id);
    return c.json({ ok: true });
  });

  app.post('/api/environments/:id/scan', async (c) => {
    const id = c.req.param('id');
    if (!getEnvironment(id)) return c.json({ error: '运行环境不存在' }, 404);
    try {
      const result = await platform.scanEnvironmentHostKey(id);
      return c.json(result);
    } catch (err) {
      if (err instanceof HostKeyChangedError) {
        return c.json({ error: '主机密钥已变动，可能存在风险，请清除已知密钥后再重新扫描', code: 'host_key_changed' }, 409);
      }
      const sanitized = sanitizeSshError(err);
      if (err instanceof SshError) {
        return c.json({ error: sanitized.message, code: 'ssh_error', ...(sanitized.stderr ? { stderr: sanitized.stderr } : {}) }, 400);
      }
      return c.json({ error: sanitized.message, code: 'scan_failed' }, 400);
    }
  });

  app.post('/api/environments/:id/accept', async (c) => {
    const id = c.req.param('id');
    if (!getEnvironment(id)) return c.json({ error: '运行环境不存在' }, 404);
    const body = ((await parseJsonBody(c, {})) || {}) as { lines?: string[] };
    if (!Array.isArray(body.lines) || body.lines.length === 0) {
      return c.json({ error: '缺少主机密钥行 (lines)', code: 'invalid_lines' }, 400);
    }
    try {
      await platform.acceptEnvironmentHostKey(id, body.lines);
      return c.json({ ok: true });
    } catch (err) {
      if (err instanceof HostKeyChangedError) {
        return c.json({ error: '主机密钥与现有记录冲突，请先清除已知密钥', code: 'host_key_changed' }, 409);
      }
      return c.json({ error: err instanceof Error ? err.message : String(err), code: 'accept_failed' }, 400);
    }
  });

  app.post('/api/environments/:id/forget', async (c) => {
    const id = c.req.param('id');
    if (!getEnvironment(id)) return c.json({ error: '运行环境不存在' }, 404);
    try {
      await platform.forgetEnvironmentHostKey(id);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err), code: 'forget_failed' }, 400);
    }
  });

  app.post('/api/environments/:id/probe', async (c) => {
    const id = c.req.param('id');
    const existing = getEnvironment(id);
    if (!existing) return c.json({ error: '运行环境不存在' }, 404);
    if (existing.enabled === false) {
      return c.json({ error: '远程机器已停用', code: 'environment_disabled' }, 400);
    }
    const body = ((await parseJsonBody(c, {})) || {}) as { autoAccept?: boolean };
    try {
      const result = await platform.probeEnvironment(id, {
        autoAccept: body.autoAccept !== false,
      });
      return c.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof HostKeyUnknownError) {
        return c.json({ error: '主机密钥未受信任，请先扫描并接受主机指纹', code: 'host_key_unknown' }, 409);
      }
      if (err instanceof HostKeyChangedError) {
        return c.json({ error: '主机密钥已变动，可能存在风险，请清除已知密钥后再重新扫描', code: 'host_key_changed' }, 409);
      }
      const sanitized = sanitizeSshError(err);
      if (err instanceof SshError) {
        return c.json({ error: sanitized.message, code: 'ssh_error', ...(sanitized.stderr ? { stderr: sanitized.stderr } : {}) }, 400);
      }
      return c.json({ error: sanitized.message, code: 'probe_failed' }, 400);
    }
  });
}

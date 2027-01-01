// 远程运行环境（SSH / pi-env）路由（D129 Step 2）：原 src/server.ts 的 environments 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import { arr, bool, obj, opt, str } from '@earendil-works/pi-schema';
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
import { HostKeyConfirmationRequiredError, HostKeyMismatchError } from '../runtime/environments-pool.js';
import type { probeEnvironment, scanEnvironmentHostKey } from '../runtime/platform-facets.js';
import { parseJsonBody } from './http.js';

export interface EnvironmentsRouteDeps {
  closeEnvironmentConnection(id: string): void;
  scanEnvironmentHostKey(id: string): ReturnType<typeof scanEnvironmentHostKey>;
  acceptEnvironmentHostKey(id: string, lines: string[]): Promise<unknown>;
  forgetEnvironmentHostKey(id: string): Promise<unknown>;
  probeEnvironment(id: string): ReturnType<typeof probeEnvironment>;
}

const upsertEnvironmentSchema = obj({}, { open: true });

const acceptHostKeySchema = obj(
  {
    lines: opt(arr(str())),
  },
  { open: true },
);

// `autoAccept` 只为给旧调用方一个明确的拒绝而保留在 schema 里（D231）：传 true 回 400，不再自动信任。
const probeEnvironmentSchema = obj(
  {
    autoAccept: opt(bool()),
  },
  { open: true },
);

export function registerEnvironments(app: Hono, platform: EnvironmentsRouteDeps): void {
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
      ...(env.readOnly === true ? { readOnly: true } : {}),
      ...(env.protectedPaths?.length ? { protectedPaths: env.protectedPaths } : {}),
      // 人工核对过的指纹记录（D139）：只用于展示“已核对”与接受时间，可靠性仍以 known_hosts 为准。
      ...(env.hostKey ? { hostKey: env.hostKey } : {}),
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
    const body = (await parseJsonBody(c, upsertEnvironmentSchema, { fallback: {} })) as Partial<RemoteEnvironmentConfig>;
    const existing = getEnvironment(id);
    const hasField = (key: string) => {
      const value = (body as Record<string, unknown>)[key];
      return Object.hasOwn(body, key) && value !== undefined && value !== null;
    };
    const hasReadOnly = hasField('readOnly');
    const hasProtectedPaths = hasField('protectedPaths');
    // Silently drop legacy `allowFileWrite` from old clients so it is ignored and never persisted again.
    const { allowFileWrite: _aw, readOnly: _ro, protectedPaths: _pp, ...restBody } = body as Record<string, unknown>;
    const candidate = {
      ...(existing?.identityFile ? { identityFile: existing.identityFile } : {}),
      ...restBody,
      ...(hasReadOnly
        ? { readOnly: body.readOnly }
        : existing?.readOnly === true
          ? { readOnly: true }
          : {}),
      ...(hasProtectedPaths
        ? { protectedPaths: body.protectedPaths }
        : existing?.protectedPaths?.length
          ? { protectedPaths: existing.protectedPaths }
          : {}),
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
    const body = await parseJsonBody(c, acceptHostKeySchema, {
      fallback: {},
      code: 'invalid_lines',
      message: '缺少主机密钥行 (lines)',
    });
    if (!Array.isArray(body.lines) || body.lines.length === 0) {
      return c.json({ error: '缺少主机密钥行 (lines)', code: 'invalid_lines' }, 400);
    }
    try {
      await platform.acceptEnvironmentHostKey(id, body.lines);
      const hostKey = getEnvironment(id)?.hostKey;
      return c.json({ ok: true, ...(hostKey ? { hostKey } : {}) });
    } catch (err) {
      if (err instanceof HostKeyChangedError) {
        return c.json({ error: '主机密钥与现有记录冲突，请先清除已知密钥', code: 'host_key_changed' }, 409);
      }
      if (err instanceof HostKeyMismatchError) {
        return c.json({ error: err.message, code: 'host_key_mismatch' }, 409);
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
    const body = await parseJsonBody(c, probeEnvironmentSchema, { fallback: {} });
    if (body.autoAccept === true) {
      // D231：探测接口不再提供自动信任。新主机的密钥只能人工核对指纹后走 /accept（D139），
      // 显式拒绝而不是静默忽略，免得旧调用方以为已经信任了。
      return c.json(
        {
          error: '探测接口不再支持自动信任主机密钥：请先探测拿到指纹，人工核对后再调用 /accept',
          code: 'auto_accept_unsupported',
        },
        400,
      );
    }
    try {
      // 未知主机密钥永不自动信任（D139 / D231）：回 409 host_key_unknown + 指纹，等人工核对。
      const result = await platform.probeEnvironment(id);
      return c.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof HostKeyConfirmationRequiredError) {
        const scanError = err.scanError ? sanitizeSshError(new Error(err.scanError)).message : undefined;
        return c.json(
          {
            error: err.scanError
              ? `主机密钥未受信任，且读取主机指纹失败：${scanError ?? err.scanError}。请先在服务器上确认 ssh 服务正常后重试`
              : '主机密钥尚未确认：请核对下方指纹，确认与服务器上的公钥一致后再信任',
            code: 'host_key_unknown',
            hostKey: { fingerprints: err.fingerprints, lines: err.lines },
          },
          409,
        );
      }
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

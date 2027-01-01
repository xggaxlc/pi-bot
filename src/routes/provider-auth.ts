import type { Context, Hono } from 'hono';
import { obj, str } from '@earendil-works/pi-schema';
import type { ModelManager } from '../runtime/models.js';
import { AuthSessionService } from '../runtime/auth-session.js';
import { defaultBrowserSessions, type BrowserSessions } from '../runtime/browser-ext/sessions.js';
import { browserSessionOwner } from './auth.js';
import { parseJsonBody } from './http.js';

const startBody = obj({ providerId: str(), type: str() });
const answerBody = obj({ stepId: str(), value: str() });

/** The sole HTTP capability mapping. Neither request bodies nor headers can supply an owner.
 * Keeps at most one ephemeral attempt; no runtime or credential is retained here.
 */
export function registerProviderAuth(app: Hono, manager: ModelManager, options: {
  sessions?: BrowserSessions;
  timeoutMs?: number;
  /** 可控时钟与定时器（仅测试注入）：生产走真实时间，注入后仍保留同一套「续期→重算剩余寿命」逻辑。 */
  now?: () => number;
  timeoutSignal?: (ms: number) => AbortSignal;
} = {}): void {
  const service = new AuthSessionService(manager, options.timeoutMs);
  const now = options.now ?? Date.now;
  const timeoutSignal = options.timeoutSignal ?? ((ms: number) => AbortSignal.timeout(ms));
  let current: { owner: string; capability: object; id: string; cleanup(): void } | undefined;
  const store = () => options.sessions ?? defaultBrowserSessions();
  const liveOwner = (c: Context) => {
    // Any `Authorization: bearer` header, even a bare one without a token, means the caller is not
    // a browser session: never let it fall back to the Cookie owner.
    if (/^\s*bearer\b/i.test(c.req.header('authorization') ?? '')) return undefined;
    const owner = browserSessionOwner(c);
    return owner && (store().expires(owner) ?? 0) * 1000 > now() ? owner : undefined;
  };
  const denied = (c: Context) => c.json({ code: 'browser_session_required', error: '需要已登录的独立浏览器会话' }, 403);
  const missing = (c: Context) => c.json({ code: 'authorization_not_found', error: '授权不存在或已结束' }, 404);
  const owned = (c: Context) => {
    const owner = liveOwner(c);
    return owner && current?.owner === owner && current.id === c.req.param('id') ? current : undefined;
  };
  app.use('/api/provider-auth/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!liveOwner(c)) return denied(c);
    return next();
  });
  app.get('/api/provider-auth/direct', (c) => c.json(manager.directStatus));
  app.post('/api/provider-auth/direct/refresh', async (c) => {
    await manager.refreshDirect();
    if (!liveOwner(c)) return denied(c);
    return c.json(manager.directStatus);
  });
  app.get('/api/provider-auth/methods', async (c) => {
    const credentials = await manager.models.listCredentials();
    if (!liveOwner(c)) return denied(c);
    // Static metadata only: never serialize provider objects, credentials or auth checks.
    return c.json(manager.models.getProviders().map((p) => ({
      providerId: p.id,
      name: p.name,
      modelCount: p.getModels().length,
      credentialType: credentials.find((entry) => entry.providerId === p.id)?.type,
      methods: [
        ...(p.auth.apiKey?.login ? [{ type: 'api_key', name: p.auth.apiKey.name }] : []),
        ...(p.auth.oauth && p.id !== 'openai'
          ? [{
              type: 'oauth',
              name: p.auth.oauth.name,
              isSubscription: p.auth.oauth.isSubscription === true,
              ...(p.auth.oauth.loginLabel ? { loginLabel: p.auth.oauth.loginLabel } : {}),
            }]
          : []),
      ],
    })).filter((p) => p.methods.length));
  });
  app.post('/api/provider-auth/start', async (c) => {
    const body = await parseJsonBody(c, startBody);
    const owner = liveOwner(c); // Parsing is asynchronous: logout may have revoked the owner.
    if (!owner) return denied(c);
    const provider = manager.models.getProviders().find((p) => p.id === body.providerId);
    if (!provider || !(body.type === 'oauth' ? provider.auth.oauth && provider.id !== 'openai' : body.type === 'api_key' && provider.auth.apiKey?.login)) {
      return c.json({ code: 'unsupported_auth_method', error: '不支持的授权方式' }, 400);
    }
    const capability = {};
    let id: string;
    try { id = service.start(capability, body.providerId, body.type as 'oauth' | 'api_key'); }
    catch { return c.json({ code: 'authorization_busy', error: '已有授权正在进行' }, 409); }
    current?.cleanup();
    let timer: AbortSignal | undefined;
    const cancel = () => { service.cancel(capability, id); cleanup(); };
    // Re-read the registry on every wakeup: a browser-session renewal extends the owner's expiry and
    // must re-arm the timer instead of cancelling a perfectly live authorization.
    const check = () => {
      timer?.removeEventListener('abort', check);
      const remaining = (store().expires(owner) ?? 0) * 1000 - now();
      if (remaining <= 0) return cancel();
      timer = timeoutSignal(Math.min(remaining, 2_147_483_647));
      timer.addEventListener('abort', check, { once: true });
    };
    const unsubscribe = store().onChange(check);
    const lifetime = AbortSignal.timeout(options.timeoutMs ?? 5 * 60_000);
    const cleanup = () => {
      unsubscribe();
      timer?.removeEventListener('abort', check);
      lifetime.removeEventListener('abort', cancel);
    };
    current = { owner, capability, id, cleanup };
    lifetime.addEventListener('abort', cancel, { once: true });
    check();
    return c.json({ id }, 202);
  });
  app.get('/api/provider-auth/:id', (c) => {
    const attempt = owned(c);
    if (!attempt) return missing(c);
    const snapshot = service.snapshot(attempt.capability, attempt.id);
    if (snapshot?.settled) attempt.cleanup();
    return snapshot ? c.json(snapshot) : missing(c);
  });
  app.post('/api/provider-auth/:id/answer', async (c) => {
    const body = await parseJsonBody(c, answerBody);
    const attempt = owned(c);
    if (!attempt) return missing(c);
    if (body.value.length > 16_384 || !service.answer(attempt.capability, attempt.id, body.stepId, body.value)) {
      return c.json({ code: 'authorization_step_expired', error: '授权步骤已失效' }, 409);
    }
    return c.json({ ok: true });
  });
  app.post('/api/provider-auth/:id/cancel', (c) => {
    const attempt = owned(c);
    if (!attempt) return missing(c);
    service.cancel(attempt.capability, attempt.id);
    attempt.cleanup();
    return c.json({ ok: true });
  });
  app.post('/api/provider-auth/logout', async (c) => {
    const body = await parseJsonBody(c, obj({ providerId: str() }));
    if (!liveOwner(c)) return denied(c);
    if (!manager.models.getProviders().some((p) => p.id === body.providerId)) return missing(c);
    if (current && current.owner !== liveOwner(c) && service.snapshot(current.capability, current.id)?.state === 'running') {
      return c.json({ code: 'authorization_busy', error: '已有授权正在进行' }, 409);
    }
    // Cancel the interaction before queuing logout; ModelManager serializes late writes + reload.
    if (current) { service.cancel(current.capability, current.id); current.cleanup(); }
    try { await manager.logout(body.providerId); }
    catch { return c.json({ code: 'authorization_logout_failed', error: '登出失败，请核查实例凭据与目录状态' }, 502); }
    return c.json({ ok: true });
  });
}

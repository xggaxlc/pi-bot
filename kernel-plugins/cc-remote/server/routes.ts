import { Hono } from 'pi-bot/kernel';
import type { CcRemoteService } from './service.js';

export function createCcRemoteApi(service: CcRemoteService): Hono {
  const api = new Hono();

  api.get('/status', (c) => {
    try {
      return c.json(service.getStatus());
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  api.post('/install', (c) => {
    const res = service.startInstall();
    if (!res.ok) {
      const code = res.code === 'already_installing' || res.code === 'save_in_progress' ? 409 : 400;
      return c.json(res, code);
    }
    return c.json(res, 202);
  });

  api.post('/install/cancel', (c) => {
    const res = service.cancelInstall();
    return c.json({ ok: true, ...res });
  });

  api.post('/doctor', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: '请求体必须是合法 JSON' }, 400);
    }
    try {
      const res = await service.runDoctor(body);
      if (!res.ok) {
        return c.json({ ok: false, code: res.code, error: res.error }, res.status as 400);
      }
      return c.json(res);
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  api.put('/config', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: '请求体必须是合法 JSON' }, 400);
    }
    try {
      const res = await service.saveConfig(body);
      if (!res.ok) {
        return c.json(
          {
            ok: false,
            code: res.code,
            error: res.error,
            ...(res.doctor ? { doctor: res.doctor } : {}),
          },
          res.status as 400,
        );
      }
      return c.json(res);
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  api.delete('/binary', (c) => {
    const version = c.req.query('version');
    const res = service.removeBinary(version);
    if (!res.ok) {
      const status =
        res.code === 'binary_in_use' || res.code === 'installing' || res.code === 'save_in_progress'
          ? 409
          : 400;
      return c.json({ ok: false, code: res.code, error: res.error }, status);
    }
    return c.json({ ok: true, deleted: res.deleted, status: service.getStatus() });
  });

  api.delete('/agent', async (c) => {
    try {
      const res = await service.removeAgent();
      if (!res.ok) {
        return c.json(
          {
            ok: false,
            code: res.code,
            error: res.error,
            ...(res.bots ? { bots: res.bots } : {}),
          },
          res.status as 409,
        );
      }
      return c.json(res);
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  return api;
}

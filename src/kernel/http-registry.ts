import type { Context as HonoContext, Hono } from 'hono';
import type { KernelPluginRegisteredRoute } from '../contracts/kernel-plugins.js';
import { EXTENSION_ID_RE } from '../domain/extensions-manifest.js';

interface MountedApp {
  pluginId: string;
  app: Hono;
}

const API_PREFIX_RE = /^\/api\/p\/[^/]+/;
const WEBHOOK_PREFIX_RE = /^\/api\/webhooks\/p\/[^/]+/;

function buildRewrittenRequest(c: HonoContext, prefixRe: RegExp): Request {
  const url = new URL(c.req.url);
  let rest = url.pathname.replace(prefixRe, '');
  if (!rest.startsWith('/')) rest = `/${rest}`;
  url.pathname = rest;

  const init: RequestInit & { duplex?: 'half' } = {
    method: c.req.method,
    headers: new Headers(c.req.raw.headers),
  };
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    init.body = c.req.raw.body;
    init.duplex = 'half';
  }
  return new Request(url.toString(), init);
}

/**
 * Dynamic HTTP & Webhook route registry for Cordis Kernel Plugins.
 *
 * - Authenticated API apps mount under `/api/p/:pluginId/*` (protected by hostGuard, writeGuard, authGuard).
 * - External webhook apps mount under `/api/webhooks/p/:pluginId/*` (exempt from browser auth/CSRF).
 *
 * Every mount returns a disposer AND can be bulk-removed via `removePlugin(pluginId)` on unload/reload.
 */
export class KernelHttpService {
  private readonly apiMounts = new Map<string, MountedApp>();
  private readonly webhookMounts = new Map<string, MountedApp>();

  mountApi(pluginId: string, subApp: Hono): () => void {
    if (!EXTENSION_ID_RE.test(pluginId)) {
      throw new Error(`Invalid kernel plugin id for API mount: '${pluginId}'`);
    }
    const entry: MountedApp = { pluginId, app: subApp };
    this.apiMounts.set(pluginId, entry);
    return () => {
      if (this.apiMounts.get(pluginId) === entry) {
        this.apiMounts.delete(pluginId);
      }
    };
  }

  mountWebhook(pluginId: string, subApp: Hono): () => void {
    if (!EXTENSION_ID_RE.test(pluginId)) {
      throw new Error(`Invalid kernel plugin id for webhook mount: '${pluginId}'`);
    }
    const entry: MountedApp = { pluginId, app: subApp };
    this.webhookMounts.set(pluginId, entry);
    return () => {
      if (this.webhookMounts.get(pluginId) === entry) {
        this.webhookMounts.delete(pluginId);
      }
    };
  }

  hasApi(pluginId: string): boolean {
    return this.apiMounts.has(pluginId);
  }

  hasWebhook(pluginId: string): boolean {
    return this.webhookMounts.has(pluginId);
  }

  removePlugin(pluginId: string): void {
    this.apiMounts.delete(pluginId);
    this.webhookMounts.delete(pluginId);
  }

  routesOf(pluginId: string): KernelPluginRegisteredRoute[] {
    const out: KernelPluginRegisteredRoute[] = [];
    if (this.apiMounts.has(pluginId)) {
      out.push({ kind: 'api', prefix: `/api/p/${pluginId}` });
    }
    if (this.webhookMounts.has(pluginId)) {
      out.push({ kind: 'webhook', prefix: `/api/webhooks/p/${pluginId}` });
    }
    return out;
  }

  async handleApiRequest(pluginId: string, c: HonoContext): Promise<Response> {
    const mounted = this.apiMounts.get(pluginId);
    if (!mounted) {
      return c.json({ error: `插件 API 未挂载或已停用: ${pluginId}`, code: 'plugin_route_not_found' }, 404);
    }
    const req = buildRewrittenRequest(c, API_PREFIX_RE);
    return await mounted.app.fetch(req, c.env);
  }

  async handleWebhookRequest(pluginId: string, c: HonoContext): Promise<Response> {
    const mounted = this.webhookMounts.get(pluginId);
    if (!mounted) {
      return c.json({ error: `插件 Webhook 未挂载或已停用: ${pluginId}`, code: 'plugin_webhook_not_found' }, 404);
    }
    const req = buildRewrittenRequest(c, WEBHOOK_PREFIX_RE);
    return await mounted.app.fetch(req, c.env);
  }
}

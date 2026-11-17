import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ProviderAuthDisconnect, ProviderAuthErrorCode, ProviderAuthStatus } from '../contracts/provider-auth.js';
import { ProviderAuthError, type SubscriptionAuth } from './provider-auth.js';

const MAX_MESSAGE = 64 * 1024 * 1024;

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function readBody(incoming: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of incoming) {
    size += chunk.length;
    if (size > limit) throw new ProviderAuthError('service_unavailable');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Private Unix-socket API. No method returns OAuth credentials. */
export function createSubscriptionBroker(auth: SubscriptionAuth) {
  return createServer(async (incoming, response) => {
    const controller = new AbortController();
    response.on('close', () => controller.abort());
    try {
      if (incoming.method !== 'POST') return json(response, 404, {});
      if (incoming.url === '/responses') {
        const body = await readBody(incoming, MAX_MESSAGE);
        const upstream = await auth.requestResponses(body, controller.signal);
        if (!upstream.ok) {
          const payload = await upstream.json().catch(() => null);
          const code = payload?.error?.code;
          const safe = typeof code === 'string' && /^(?:subscription_sharing_[a-z_]+|insufficient_quota|model_not_found|invalid_token)$/.test(code);
          const status = upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502;
          return json(response, status, { error: { message: safe ? code : 'ChatGPT 订阅请求失败' } });
        }
        if (!upstream.body) return json(response, 502, { error: { message: 'ChatGPT 订阅响应为空' } });
        response.writeHead(200, {
          'Content-Type': upstream.headers.get('content-type') ?? 'text/event-stream',
          'Cache-Control': 'no-store',
        });
        await pipeline(Readable.from(upstream.body), response);
        return;
      }

      const params: { owner?: string; id?: string; url?: string; newAccount?: boolean } =
        JSON.parse(await readBody(incoming, 16_384));
      const { owner, id, url, newAccount } = params;
      if (typeof owner !== 'string' || owner.length > 128) throw new ProviderAuthError('session_required');
      let result: ProviderAuthStatus | ProviderAuthDisconnect;
      switch (incoming.url) {
        case '/status': result = await auth.status(owner); break;
        case '/start': result = await auth.start(owner, newAccount === true); break;
        case '/cancel':
          if (typeof id !== 'string') throw new ProviderAuthError('attempt_missing');
          result = await auth.cancel(owner, id);
          break;
        case '/callback':
          if (typeof id !== 'string' || typeof url !== 'string') throw new ProviderAuthError('callback_invalid');
          result = await auth.callback(owner, id, url);
          break;
        case '/refresh': result = await auth.refreshCatalog(owner); break;
        case '/disconnect': result = await auth.disconnect(owner); break;
        default: return json(response, 404, {});
      }
      json(response, 200, result);
    } catch (error) {
      if (response.headersSent || response.destroyed) {
        response.destroy();
      } else {
        const code = error instanceof ProviderAuthError ? error.code : 'service_unavailable';
        json(response, 503, { code });
      }
    }
  });
}

export class SubscriptionBrokerClient implements SubscriptionAuth {
  readonly enabled = true;
  private snapshot?: ProviderAuthStatus;
  private listener?: () => void;
  private poll?: NodeJS.Timeout;
  private refreshing = false;

  constructor(private readonly socketPath: string) {}

  get connected(): boolean { return this.snapshot?.connection === 'connected'; }
  get availableModels() { return this.snapshot?.models ?? []; }

  watchCatalog(listener: () => void): void { this.listener = listener; }

  async initialize(): Promise<void> {
    await this.status('');
    this.poll = setInterval(() => {
      if (this.refreshing) return;
      this.refreshing = true;
      void this.status('').catch(() => undefined).finally(() => { this.refreshing = false; });
    }, 15_000).unref();
  }

  async stop(): Promise<void> { clearInterval(this.poll); }

  private save(status: ProviderAuthStatus): ProviderAuthStatus {
    const changed = status.connection !== this.snapshot?.connection ||
      JSON.stringify(status.models) !== JSON.stringify(this.snapshot?.models);
    this.snapshot = { ...status, attempt: null };
    if (changed) this.listener?.();
    return status;
  }

  private send(path: string, body: string, signal?: AbortSignal): Promise<Response> {
    return new Promise((resolve, reject) => {
      const outbound = request({
        socketPath: this.socketPath, path, method: 'POST', signal,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      }, (incoming) => {
        const status = incoming.statusCode ?? 503;
        const type = incoming.headers['content-type'] ?? 'application/json';
        resolve(new Response(Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>, { status, headers: { 'Content-Type': type } }));
      });
      outbound.on('error', () => reject(new ProviderAuthError('service_unavailable')));
      outbound.end(body);
    });
  }

  private async command<T>(path: string, input: object): Promise<T> {
    const response = await this.send(path, JSON.stringify(input), AbortSignal.timeout(60_000));
    const value = await response.json().catch(() => { throw new ProviderAuthError('service_unavailable'); });
    if (!response.ok) throw new ProviderAuthError((value.code as ProviderAuthErrorCode) || 'service_unavailable');
    return value as T;
  }

  async status(owner: string) { return this.save(await this.command<ProviderAuthStatus>('/status', { owner })); }
  async start(owner: string, newAccount?: boolean) { return this.save(await this.command<ProviderAuthStatus>('/start', { owner, newAccount })); }
  async cancel(owner: string, id: string) { return this.save(await this.command<ProviderAuthStatus>('/cancel', { owner, id })); }
  async callback(owner: string, id: string, url: string) { return this.save(await this.command<ProviderAuthStatus>('/callback', { owner, id, url })); }
  async refreshCatalog(owner: string) { return this.save(await this.command<ProviderAuthStatus>('/refresh', { owner })); }
  async disconnect(owner: string) {
    const result = await this.command<ProviderAuthDisconnect>('/disconnect', { owner });
    this.save(result.status);
    return result;
  }

  async requestResponses(body: string, signal?: AbortSignal): Promise<Response> {
    const response = await this.send('/responses', body, signal);
    if (response.status === 401 || response.status === 503) void this.status('').catch(() => undefined);
    return response;
  }
}

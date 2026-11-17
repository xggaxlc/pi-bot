import fs from 'node:fs';
import path from 'node:path';
import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { CredentialStore, OAuthCredential } from '@earendil-works/pi-ai';
import {
  SUBSCRIPTION_NAME, SUBSCRIPTION_PROVIDER,
  type ProviderAuthStatus, type ProviderAuthErrorCode, type ProviderAuthDisconnect, type SubscriptionModel,
} from '../contracts/provider-auth.js';

const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const AUTHORIZE = `${ISSUER}/api/accounts/authorize`;
const TOKEN = `${ISSUER}/api/accounts/oauth/token`;
const DISCOVERY = `${ISSUER}/.well-known/openid-configuration`;
const JWKS = `${ISSUER}/.well-known/jwks.json`;
const REGISTER = 'dynamic_agent_client';
const DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPES = ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', DIRECT_SCOPE];
const LOOPBACK = '127.0.0.1';
const CALLBACK_PATH = '/auth/callback';
const ATTEMPT_MS = 5 * 60_000;
const REQUEST_MS = 12_000;

const messages: Record<ProviderAuthErrorCode, string> = {
  forbidden_origin: '请从 Bot 网页打开订阅设置。',
  session_required: '订阅设置会话已失效。请刷新页面。',
  attempt_busy: '已有订阅授权或断开操作正在进行，请稍后再试。',
  attempt_missing: '找不到本次授权，请重新登录。',
  attempt_expired: '本次授权已过期，请重新登录。',
  callback_invalid: '回调地址与本次授权不匹配。请从完成登录的页面复制完整地址。',
  consent_denied: 'ChatGPT 授权已拒绝。',
  permission_missing: '该账号未授予 ChatGPT 订阅用量权限。',
  identity_invalid: '无法验证 ChatGPT 账号身份。请重新登录。',
  reauthorization_required: 'ChatGPT 订阅授权已失效，请重新登录。',
  port_unavailable: '本机的订阅授权回调端口不可用。请结束占用该端口的登录后重试。',
  authorization_failed: 'ChatGPT 授权未完成。请重新登录。',
  catalog_unavailable: '暂时无法取得此账号的模型列表，请重试。',
  release_maintenance: '服务正在维护。请稍后再进行授权操作。',
  subscription_disabled: '此实例尚未启用 ChatGPT 订阅连接。',
  service_unavailable: '暂时无法保存或更新订阅授权，请稍后重试。',
};

export class ProviderAuthError extends Error {
  constructor(readonly code: ProviderAuthErrorCode) {
    super(messages[code]);
  }
}

type Obj = Record<string, unknown>;
interface Registration {
  clientId: string;
  subject: string;
  account: string;
}
interface Connection extends OAuthCredential {
  refresh: string;
  access: string;
  expires: number;
  scopes: string[];
  idToken: string;
  registration: Registration;
}
interface ConnectionState {
  registration?: Registration;
  credential?: Connection;
  reauthorize?: boolean;
  models?: SubscriptionModel[];
}
interface Attempt {
  owner: string;
  id: string;
  state: string;
  nonce: string;
  verifier: string;
  registration?: Registration;
  expiresAt: number;
  timer: NodeJS.Timeout;
  controller: AbortController;
  server: Server;
  callbackBase?: string;
  authorizationUrl?: string;
  phase: 'waiting' | 'exchanging' | 'failed';
  error?: ProviderAuthErrorCode;
}

function isObject(value: unknown): value is Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function secret(): string {
  return randomBytes(32).toString('base64url');
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function requiredText(value: unknown, code: ProviderAuthErrorCode): string {
  if (typeof value !== 'string' || !value.trim()) throw new ProviderAuthError(code);
  return value;
}

function parseCallback(attempt: Attempt, value: string): { code: string; clientId: string } {
  let url: URL;
  try {
    if (value.length > 8192) throw new Error();
    url = new URL(value.trim());
  } catch {
    throw new ProviderAuthError('callback_invalid');
  }
  const received = url.searchParams;
  if (`${url.origin}${url.pathname}` !== attempt.callbackBase || url.username || url.password || url.hash ||
      [...new Set(received.keys())].some((name) => received.getAll(name).length !== 1) ||
      !sameSecret(received.get('state') ?? '', attempt.state)) {
    throw new ProviderAuthError('callback_invalid');
  }
  if (received.has('error')) {
    throw new ProviderAuthError(received.get('error') === 'access_denied' ? 'consent_denied' : 'authorization_failed');
  }
  const code = requiredText(received.get('code'), 'callback_invalid');
  const clientId = received.get('client_id') ?? attempt.registration?.clientId ?? '';
  if (!/^[a-zA-Z0-9_.-]{1,200}$/.test(clientId) || clientId === REGISTER || (attempt.registration && clientId !== attempt.registration.clientId)) {
    throw new ProviderAuthError('callback_invalid');
  }
  return { code, clientId };
}

/** Persist the nonsecret host identifier separately from the account registration. */
function getOrCreateHostId(dataDir: string): string {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'chatgpt-subscription-host-id');
  const hostId = `urn:uuid:${randomUUID()}`;
  try {
    fs.writeFileSync(file, `${hostId}\n`, { flag: 'wx', mode: 0o600 });
    return hostId;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new ProviderAuthError('service_unavailable');
  }
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.size > 64) throw new ProviderAuthError('service_unavailable');
  const saved = fs.readFileSync(file, 'utf8').trim();
  if (!/^urn:uuid:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(saved)) {
    throw new ProviderAuthError('service_unavailable');
  }
  return saved;
}

function identityLabel(claims: Obj): string {
  if (claims.email_verified === true && typeof claims.email === 'string') {
    const match = /^([a-z0-9])[^@]*@([a-z0-9])[a-z0-9.-]*$/i.exec(claims.email);
    if (match) return `${match[1]}•••@${match[2]}•••`;
  }
  return `ChatGPT · ${createHash('sha256').update(String(claims.sub)).digest('hex').slice(0, 6)}`;
}

function tokenFields(data: Obj, now: number, previous?: Connection) {
  const access = requiredText(data.access_token, 'authorization_failed');
  const refresh = requiredText(data.refresh_token ?? previous?.refresh, 'authorization_failed');
  const idToken = requiredText(previous?.idToken ?? data.id_token, 'identity_invalid');
  if (typeof data.expires_in !== 'number' || !Number.isFinite(data.expires_in) ||
      data.expires_in <= 0 || !Number.isSafeInteger(now + data.expires_in * 1000) ||
      (data.token_type !== undefined && String(data.token_type).toLowerCase() !== 'bearer')) {
    throw new ProviderAuthError('authorization_failed');
  }
  const scopes = typeof data.scope === 'string' ? data.scope.split(/\s+/).filter(Boolean) : previous?.scopes ?? [];
  if (!scopes.includes(DIRECT_SCOPE) || !scopes.includes('resource.invoke')) {
    throw new ProviderAuthError('permission_missing');
  }
  return { type: 'oauth' as const, access, refresh, expires: now + data.expires_in * 1000, idToken, scopes };
}

function subscriptionCatalog(data: Obj): SubscriptionModel[] {
  if (!Array.isArray(data.models)) throw new ProviderAuthError('catalog_unavailable');
  const models = new Map<string, SubscriptionModel>();
  for (const model of data.models) {
    if (!isObject(model) || model.visibility !== 'list' || typeof model.slug !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(model.slug)) continue;
    const name = typeof model.display_name === 'string' && model.display_name.trim() ? model.display_name.trim().slice(0, 160) : model.slug;
    models.set(model.slug, { id: model.slug, name });
  }
  return [...models.values()];
}

function callbackServer(): Server {
  const server = createServer((request, response) => {
    // The browser that owns the Bot session must submit the address back to the Bot.
    // The loopback page is also used if that browser happens to run on this host.
    response.setHeader('cache-control', 'no-store');
    response.setHeader('referrer-policy', 'no-referrer');
    response.setHeader('content-type', 'text/plain; charset=utf-8');
    if (request.method !== 'GET' || request.url?.split('?')[0] !== CALLBACK_PATH ||
        request.headers.host !== `${LOOPBACK}:${(server.address() as { port: number } | null)?.port}`) {
      response.writeHead(404).end();
      return;
    }
    response.end('Copy the full address from this browser tab into the Bot subscription form.');
  });
  return server;
}

export interface SubscriptionAuth {
  readonly enabled: boolean;
  readonly connected: boolean;
  readonly availableModels: SubscriptionModel[];
  status(owner: string): ProviderAuthStatus | Promise<ProviderAuthStatus>;
  start(owner: string, newAccount?: boolean): Promise<ProviderAuthStatus>;
  cancel(owner: string, id: string): ProviderAuthStatus | Promise<ProviderAuthStatus>;
  callback(owner: string, id: string, url: string): Promise<ProviderAuthStatus>;
  refreshCatalog(owner: string): Promise<ProviderAuthStatus>;
  disconnect(owner: string): Promise<ProviderAuthDisconnect>;
  requestResponses(body: string, signal?: AbortSignal): Promise<Response>;
  watchCatalog(callback: () => void): void;
  initialize?(): Promise<void>;
  stop(): Promise<void>;
}

function isRegistration(value: unknown): value is Registration {
  return isObject(value) && typeof value.clientId === 'string' && value.clientId.length > 0 &&
    typeof value.subject === 'string' && typeof value.account === 'string';
}

function readConnection(dir: string): ConnectionState | undefined {
  try {
    const fd = fs.openSync(path.join(dir, 'connection.json'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const info = fs.fstatSync(fd);
      if (!info.isFile() || info.size > 1024 * 1024 || (info.mode & 0o077) !== 0 ||
          info.uid !== process.getuid?.()) throw new Error();
      const data: unknown = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (!isObject(data) || data.version !== 1 || !isObject(data.connection)) throw new Error();
      const { registration, credential, reauthorize, models } = data.connection;
      if (!isRegistration(registration) || (reauthorize !== undefined && typeof reauthorize !== 'boolean')) throw new Error();
      if (models !== undefined && (!Array.isArray(models) ||
          models.some((model) => !isObject(model) || typeof model.id !== 'string' || typeof model.name !== 'string'))) throw new Error();
      if (credential !== undefined) {
        if (!isObject(credential) || credential.type !== 'oauth' ||
            typeof credential.access !== 'string' || !credential.access || typeof credential.refresh !== 'string' || !credential.refresh ||
            typeof credential.idToken !== 'string' || !Number.isSafeInteger(credential.expires) ||
            !Array.isArray(credential.scopes) || !credential.scopes.includes(DIRECT_SCOPE) ||
            !credential.scopes.includes('resource.invoke') || !isRegistration(credential.registration) ||
            credential.registration.clientId !== registration.clientId || credential.registration.subject !== registration.subject) throw new Error();
      }
      return data.connection as ConnectionState;
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new ProviderAuthError('service_unavailable');
  }
}

function persistConnection(dir: string, connection: ConnectionState): void {
  const target = path.join(dir, 'connection.json');
  const pending = path.join(dir, `connection.${randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(pending, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ version: 1, connection }));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(pending, target);
    const directory = fs.openSync(dir, 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  } catch {
    try { fs.unlinkSync(pending); } catch { /* No pending file after a completed rename. */ }
    throw new ProviderAuthError('service_unavailable');
  }
}

export interface ProviderAuthOptions {
  enabled?: boolean;
  /** Only the isolated broker enables durable storage. */
  persistent?: boolean;
  /** Injected only by tests. Endpoints remain the official fixed URLs. */
  fetch?: typeof fetch;
  now?: () => number;
  callbackPort?: number;
  attemptMs?: number;
}

export class ProviderAuth implements SubscriptionAuth {
  private active: Attempt | undefined;
  private connection: ConnectionState | undefined;
  private writes: Promise<unknown> = Promise.resolve();
  private catalogRequest: Promise<void> | undefined;
  private tokenRequest: Promise<string> | undefined;
  private stopping = false;
  private disconnecting = false;
  private readonly credentials;
  private onCatalogChange?: () => void;
  private readonly issuerFetch: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly dir: string, private readonly options: ProviderAuthOptions = {}) {
    this.issuerFetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
    if (options.persistent) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const info = fs.lstatSync(dir);
      if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
        throw new ProviderAuthError('service_unavailable');
      }
      this.connection = readConnection(dir);
    }
    // pi-ai owns refresh single-flight and refresh-after-rotation semantics. The platform
    // supplies the account store and verified login.
    const store: CredentialStore = {
      read: async () => {
        const state = this.connection;
        return state?.reauthorize ? undefined : state?.credential;
      },
      list: async () => [],
      modify: async (_provider, update, options) => this.serialize(async () => {
        options?.signal?.throwIfAborted();
        const state = this.connection;
        if (!state?.credential || state.reauthorize || this.disconnecting) return undefined;
        this.assertAvailable();
        try {
          const next = await update(state.credential);
          if (next) this.update({ ...state, credential: next as Connection });
          return next ?? state.credential;
        } catch (error) {
          const cause: unknown = error instanceof Error ? error.cause : undefined;
          if (cause instanceof ProviderAuthError &&
              (cause.code === 'reauthorization_required' || cause.code === 'permission_missing')) {
            this.update({ ...state, reauthorize: true });
            throw new ProviderAuthError('reauthorization_required');
          }
          throw error;
        }
      }),
      delete: async () => { throw new ProviderAuthError('service_unavailable'); },
    };
    this.credentials = createModels({ credentials: store });
    this.credentials.setProvider({
      ...openaiProvider(),
      id: SUBSCRIPTION_PROVIDER,
      auth: {
        oauth: {
          name: SUBSCRIPTION_NAME,
          isSubscription: true,
          login: async () => { throw new ProviderAuthError('session_required'); },
          refresh: (credential, signal) => this.refreshCredential(credential as Connection, signal),
          toAuth: async (credential) => ({ apiKey: credential.access }),
        },
      },
    });
  }

  private update(state: ConnectionState | undefined): void {
    if (state && this.options.persistent) persistConnection(this.dir, state);
    const previous = this.connection;
    this.connection = state;
    if (state?.models !== previous?.models || state?.reauthorize !== previous?.reauthorize ||
        Boolean(state?.credential) !== Boolean(previous?.credential)) this.onCatalogChange?.();
  }

  watchCatalog(callback: () => void): void {
    this.onCatalogChange = callback;
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writes.then(operation);
    this.writes = next.catch(() => undefined);
    return next;
  }

  get enabled(): boolean {
    return this.options.enabled !== false;
  }

  private assertAvailable(): void {
    if (!this.enabled) throw new ProviderAuthError('subscription_disabled');
    if (this.stopping) throw new ProviderAuthError('release_maintenance');
  }

  get availableModels(): SubscriptionModel[] {
    const state = this.connection;
    return this.enabled && state?.credential && !state.reauthorize && !this.disconnecting ? state.models ?? [] : [];
  }

  get connected(): boolean {
    const state = this.connection;
    return this.enabled && !!state?.credential && !state.reauthorize && !this.disconnecting;
  }

  status(owner: string): ProviderAuthStatus {
    this.expire();
    const state = this.connection;
    const connected = this.connected;
    const attempt = this.active;
    return {
      provider: SUBSCRIPTION_PROVIDER, enabled: this.enabled,
      connection: connected ? 'connected' : state?.reauthorize ? 'reauthorization_required' : 'disconnected',
      account: state?.credential?.registration.account ?? null,
      catalog: connected ? (state?.models === undefined ? 'unavailable' : 'available') : 'empty',
      models: this.availableModels.map((model) => ({ ...model })),
      attempt: attempt?.owner === owner && attempt.authorizationUrl && attempt.callbackBase ? {
        id: attempt.id, phase: attempt.phase, expiresAt: attempt.expiresAt,
        ...(attempt.phase === 'waiting' ? { authorizationUrl: attempt.authorizationUrl, callbackBase: attempt.callbackBase } : {}),
        ...(attempt.error ? { error: attempt.error } : {}),
      } : null,
    };
  }

  async start(owner: string, newAccount = false): Promise<ProviderAuthStatus> {
    this.expire();
    if (this.active?.owner === owner && this.active.phase === 'waiting') return this.status(owner);
    if ((this.active && this.active.phase !== 'failed') || this.disconnecting) throw new ProviderAuthError('attempt_busy');
    this.assertAvailable();
    const current = this.connection;
    const hostId = getOrCreateHostId(this.dir);
    this.discard(this.active);
    const attempt: Attempt = {
      owner, id: secret(), state: secret(), nonce: secret(), verifier: secret(),
      registration: newAccount ? undefined : current?.registration,
      expiresAt: this.now() + (this.options.attemptMs ?? ATTEMPT_MS),
      timer: setTimeout(() => this.expire(), this.options.attemptMs ?? ATTEMPT_MS).unref(),
      controller: new AbortController(), server: callbackServer(), phase: 'waiting',
    };
    this.active = attempt;
    try {
      await new Promise<void>((resolve, reject) => {
        attempt.server.once('error', reject);
        attempt.server.listen(this.options.callbackPort ?? 0, LOOPBACK, resolve);
      });
      if (attempt.controller.signal.aborted) throw new ProviderAuthError('release_maintenance');
      attempt.server.on('error', () => this.finish(attempt, 'port_unavailable'));
    } catch (error) {
      this.discard(attempt);
      throw error instanceof ProviderAuthError ? error : new ProviderAuthError('port_unavailable');
    }
    const address = attempt.server.address() as { port: number };
    attempt.callbackBase = `http://${LOOPBACK}:${address.port}${CALLBACK_PATH}`;
    const url = new URL(AUTHORIZE);
    url.search = new URLSearchParams({
      client_id: attempt.registration?.clientId ?? REGISTER,
      ...(!attempt.registration ? { agent_name_hint: 'GEM-Bot' } : {}),
      ext_agent_host_id: hostId,
      response_type: 'code',
      redirect_uri: attempt.callbackBase,
      resource: RESOURCE,
      scope: SCOPES.join(' '),
      state: attempt.state,
      nonce: attempt.nonce,
      code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString();
    attempt.authorizationUrl = url.toString();
    return this.status(owner);
  }

  private expire(): void {
    if (this.active && this.now() >= this.active.expiresAt && this.active.phase !== 'failed') {
      this.finish(this.active, 'attempt_expired');
    }
  }

  private closeAttempt(attempt: Attempt): void {
    clearTimeout(attempt.timer);
    attempt.controller.abort();
    attempt.server.close();
    attempt.server.closeAllConnections();
  }

  private finish(attempt: Attempt, code: ProviderAuthErrorCode): void {
    if (this.active !== attempt) return;
    attempt.phase = 'failed';
    attempt.error = code;
    this.closeAttempt(attempt);
  }

  private discard(attempt: Attempt | undefined): void {
    if (!attempt || this.active !== attempt) return;
    this.active = undefined;
    this.closeAttempt(attempt);
  }

  private requireAttempt(owner: string, id: string): Attempt {
    this.expire();
    const attempt = this.active;
    if (attempt?.owner !== owner || !sameSecret(attempt.id, id)) throw new ProviderAuthError('attempt_missing');
    return attempt;
  }

  cancel(owner: string, id: string): ProviderAuthStatus {
    this.assertAvailable();
    this.discard(this.requireAttempt(owner, id));
    return this.status(owner);
  }

  async callback(owner: string, id: string, callbackUrl: string): Promise<ProviderAuthStatus> {
    this.assertAvailable();
    const attempt = this.requireAttempt(owner, id);
    if (attempt.phase === 'failed') throw new ProviderAuthError(attempt.error ?? 'attempt_missing');
    if (attempt.phase !== 'waiting' || !attempt.callbackBase) throw new ProviderAuthError('attempt_busy');
    let callback: ReturnType<typeof parseCallback>;
    try {
      callback = parseCallback(attempt, callbackUrl);
    } catch (error) {
      if (error instanceof ProviderAuthError && error.code !== 'callback_invalid') this.finish(attempt, error.code);
      throw error;
    }
    // Consume the attempt before awaiting anything. An exchange can never run twice.
    attempt.phase = 'exchanging';
    const signal = attempt.controller.signal;
    const operation = this.serialize(async () => {
      try {
        signal.throwIfAborted();
        const data = await this.requestToken({
          grant_type: 'authorization_code',
          client_id: callback.clientId,
          code: callback.code,
          code_verifier: attempt.verifier,
          redirect_uri: attempt.callbackBase!,
          resource: RESOURCE,
        }, signal);
        const fields = tokenFields(data, this.now());
        const claims = await this.verifyIdentity(fields.idToken, fields.access, callback.clientId, signal, attempt.nonce);
        const registration = { clientId: callback.clientId, subject: String(claims.sub), account: identityLabel(claims) };
        if (attempt.registration && attempt.registration.subject !== registration.subject) {
          throw new ProviderAuthError('identity_invalid');
        }
        const credential = { ...fields, registration };
        let models: SubscriptionModel[] | undefined;
        try {
          models = await this.fetchCatalog(credential.access, signal);
        } catch {
          // The grant remains usable when the account directory has a transient failure.
        }
        signal.throwIfAborted();
        this.update({ registration, credential, models });
        this.discard(attempt);
      } catch (error) {
        const code = attempt.error ?? (error instanceof ProviderAuthError ? error.code : 'authorization_failed');
        this.finish(attempt, code);
        throw new ProviderAuthError(code);
      }
    });
    await operation;
    return this.status(owner);
  }

  async modelToken(): Promise<string> {
    if (!this.connected) throw new ProviderAuthError('reauthorization_required');
    this.tokenRequest ??= this.resolveToken().finally(() => { this.tokenRequest = undefined; });
    return this.tokenRequest;
  }

  private async resolveToken(): Promise<string> {
    try {
      const result = await this.credentials.getAuth(SUBSCRIPTION_PROVIDER);
      if (result?.auth.apiKey && this.connected && result.auth.apiKey === this.connection?.credential?.access) {
        return result.auth.apiKey;
      }
    } catch (error) {
      if (this.connection?.reauthorize) throw new ProviderAuthError('reauthorization_required');
      const cause: unknown = error instanceof Error ? error.cause : undefined;
      if (cause instanceof ProviderAuthError && cause.code === 'release_maintenance') throw cause;
      throw new ProviderAuthError('service_unavailable');
    }
    throw new ProviderAuthError('reauthorization_required');
  }

  readonly inferenceFetch: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== `${RESOURCE}/responses`) throw new ProviderAuthError('service_unavailable');
    this.assertAvailable();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const credential = this.connection?.credential;
    if (!this.connected || !credential || headers.get('authorization') !== `Bearer ${credential.access}`) {
      throw new ProviderAuthError('reauthorization_required');
    }
    (init?.signal ?? (input instanceof Request ? input.signal : undefined))?.throwIfAborted();
    return this.issuerFetch(input, { ...init, redirect: 'error' });
  };

  async requestResponses(body: string, signal?: AbortSignal): Promise<Response> {
    let payload: unknown;
    try { payload = JSON.parse(body); } catch { throw new ProviderAuthError('service_unavailable'); }
    if (!isObject(payload) || payload.store !== false || payload.stream !== true || !Array.isArray(payload.input)) {
      throw new ProviderAuthError('service_unavailable');
    }
    const token = await this.modelToken();
    if (!this.availableModels.some(({ id }) => id === payload.model)) throw new ProviderAuthError('catalog_unavailable');
    const response = await this.inferenceFetch(`${RESOURCE}/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body, signal,
    });
    if (response.status === 401) await this.markInvalidToken(token);
    return response;
  }

  async refreshCatalog(owner: string): Promise<ProviderAuthStatus> {
    if (!this.catalogRequest) {
      this.assertAvailable();
      this.catalogRequest = this.updateCatalog().finally(() => { this.catalogRequest = undefined; });
    }
    await this.catalogRequest;
    return this.status(owner);
  }

  private async updateCatalog(): Promise<void> {
    const registration = this.connection?.credential?.registration;
    const token = await this.modelToken();
    let models: SubscriptionModel[];
    try {
      models = await this.fetchCatalog(token);
    } catch (error) {
      if (error instanceof ProviderAuthError && error.code === 'reauthorization_required') {
        await this.markInvalidToken(token);
      }
      throw error;
    }
    await this.serialize(async () => {
      const state = this.connection;
      if (state?.credential?.registration.clientId === registration?.clientId && state?.credential?.access === token &&
          !state?.reauthorize && !this.disconnecting) {
        this.update({ ...state!, models });
      }
    });
  }

  async markInvalidToken(access: string): Promise<void> {
    const state = this.connection;
    if (state?.credential?.access !== access || state.reauthorize) return;
    this.assertAvailable();
    await this.serialize(async () => {
      const latest = this.connection;
      if (latest?.credential?.access === access && !latest.reauthorize) this.update({ ...latest, reauthorize: true });
    });
  }

  async disconnect(owner: string): Promise<ProviderAuthDisconnect> {
    if ((this.active && this.active.owner !== owner && this.active.phase !== 'failed') || this.disconnecting) {
      throw new ProviderAuthError('attempt_busy');
    }
    this.assertAvailable();
    this.disconnecting = true;
    this.discard(this.active);
    try {
      const revoked = await this.serialize(async () => {
        const state = this.connection;
        if (!state?.credential) return true;
        const { credential, registration } = state;
        let revoked = false;
        try {
          const discovery = await this.json(DISCOVERY);
          const endpoint = new URL(requiredText(discovery.revocation_endpoint, 'service_unavailable'));
          if (endpoint.origin !== ISSUER || endpoint.username || endpoint.password || endpoint.hash) {
            throw new ProviderAuthError('service_unavailable');
          }
          const response = await this.request(endpoint.href, {
            method: 'POST',
            body: new URLSearchParams({
              token: credential.refresh, token_type_hint: 'refresh_token', client_id: credential.registration.clientId,
            }),
          });
          revoked = response.ok;
          await response.body?.cancel();
        } catch {
          // The local disconnect still takes effect if remote revocation cannot be confirmed.
        }
        this.update({ registration });
        return revoked;
      });
      return { status: this.status(owner), revoked };
    } finally {
      this.disconnecting = false;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.active) this.active.error = 'release_maintenance';
    this.discard(this.active);
    await this.catalogRequest?.catch(() => undefined);
    await this.writes;
    this.update(undefined);
  }

  private async refreshCredential(previous: Connection, signal: AbortSignal): Promise<Connection> {
    const data = await this.requestToken({
      grant_type: 'refresh_token',
      client_id: previous.registration.clientId,
      refresh_token: previous.refresh,
      resource: RESOURCE,
    }, signal);
    // The refresh uses the saved client and token family. Keep the original verified
    // identity and ID token; refreshing a bearer does not establish a new identity.
    return { ...tokenFields(data, this.now(), previous), registration: previous.registration };
  }

  private async fetchCatalog(token: string, signal?: AbortSignal): Promise<SubscriptionModel[]> {
    try {
      return subscriptionCatalog(await this.json(`${RESOURCE}/models`, { headers: { authorization: `Bearer ${token}` } }, signal));
    } catch (error) {
      if (error instanceof ProviderAuthError && error.code === 'reauthorization_required') throw error;
      throw new ProviderAuthError('catalog_unavailable');
    }
  }

  private async requestToken(params: Record<string, string>, signal: AbortSignal): Promise<Obj> {
    const response = await this.request(TOKEN, { method: 'POST', body: new URLSearchParams(params) }, signal);
    if (!response.ok) {
      const info: unknown = await response.json().catch(() => null);
      const code = isObject(info) ? info.error : undefined;
      if (params.grant_type === 'refresh_token' && (response.status === 401 || code === 'invalid_grant' || code === 'invalid_client' ||
          (isObject(code) && ['invalid_grant', 'invalid_client', 'refresh_token_reused', 'refresh_token_invalidated'].includes(String(code.code))))) {
        throw new ProviderAuthError('reauthorization_required');
      }
      throw new ProviderAuthError('authorization_failed');
    }
    const body: unknown = await response.json();
    if (!isObject(body)) throw new ProviderAuthError('authorization_failed');
    return body;
  }

  private async request(url: string, init: RequestInit = {}, parent?: AbortSignal): Promise<Response> {
    try {
      const timeout = AbortSignal.timeout(REQUEST_MS);
      const signal = parent ? AbortSignal.any([timeout, parent]) : timeout;
      return await this.issuerFetch(url, { ...init, redirect: 'error', signal });
    } catch {
      throw new ProviderAuthError('service_unavailable');
    }
  }

  private async json(url: string, init?: RequestInit, signal?: AbortSignal): Promise<Obj> {
    const response = await this.request(url, init, signal);
    if (!response.ok) {
      await response.body?.cancel();
      throw new ProviderAuthError(response.status === 401 ? 'reauthorization_required' : 'service_unavailable');
    }
    const data: unknown = await response.json();
    if (!isObject(data)) throw new ProviderAuthError('service_unavailable');
    return data;
  }

  private async verifyIdentity(token: string, access: string, clientId: string, signal: AbortSignal, nonce?: string): Promise<Obj> {
    try {
      const segments = token.split('.');
      if (segments.length !== 3 || segments.some((segment) => !/^[\w-]+$/.test(segment))) throw new Error();
      const [header, body, signature] = segments;
      const protectedHeader: unknown = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
      const claims: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      if (!isObject(protectedHeader) || protectedHeader.alg !== 'RS256' || typeof protectedHeader.kid !== 'string' ||
          protectedHeader.crit !== undefined || !isObject(claims)) throw new Error();
      const jwks = await this.json(JWKS, {}, signal);
      if (!Array.isArray(jwks.keys)) throw new Error();
      const candidates = jwks.keys.filter((key: unknown) => isObject(key) && key.kid === protectedHeader.kid &&
        key.kty === 'RSA' && (key.use === undefined || key.use === 'sig') && (key.alg === undefined || key.alg === 'RS256'));
      if (candidates.length !== 1) throw new Error();
      const key = createPublicKey({ key: candidates[0], format: 'jwk' });
      if (!verify('RSA-SHA256', Buffer.from(`${header}.${body}`), key, Buffer.from(signature, 'base64url'))) throw new Error();
      const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      const now = this.now() / 1000;
      if (claims.iss !== ISSUER || !aud.includes(clientId) ||
          ((aud.length !== 1 || claims.azp !== undefined) && claims.azp !== clientId) ||
          typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp < now - 5 ||
          typeof claims.iat !== 'number' || !Number.isFinite(claims.iat) || claims.iat > now + 5 ||
          (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf) || claims.nbf > now + 5)) ||
          typeof claims.sub !== 'string' || !claims.sub.trim() ||
          (nonce !== undefined && (typeof claims.nonce !== 'string' || !sameSecret(claims.nonce, nonce)))) throw new Error();
      if (claims.at_hash !== undefined) {
        const hash = createHash('sha256').update(access).digest().subarray(0, 16).toString('base64url');
        if (typeof claims.at_hash !== 'string' || !sameSecret(claims.at_hash, hash)) throw new Error();
      }
      return claims;
    } catch {
      throw new ProviderAuthError('identity_invalid');
    }
  }
}

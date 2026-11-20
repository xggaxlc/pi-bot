import crypto from 'node:crypto';
import {
  completeMcpSignIn,
  listenForLoopbackSignIn,
  responseFromRedirectUrl,
  startMcpSignIn,
  type McpAuthorizationResponse,
  type McpLoopbackCallback,
  type McpOAuthClientOptions,
  type McpSignInRedirect,
  type McpSignInStart,
  type OAuthCallbackPage,
} from '@earendil-works/pi-mcp/oauth';
import type {
  McpHttpServerConfig,
  McpOAuthAttemptView,
  McpOAuthStartResult,
  McpServerStatus,
} from '../contracts/mcp.js';
import { clearMcpOAuthState, getMcpOAuthStore, isValidMcpServerId } from '../domain/mcp-oauth-store.js';
import { resolveMcpServerConfig } from '../domain/mcp-secrets.js';
import { createLogger } from '../log.js';
import {
  formatMcpErrorMessage,
  loadMcpConfig,
  toMcpOAuthSettings,
} from '../domain/mcp-config.js';
import {
  globalMcpManager,
  listMcpServersStatus,
  registerMcpOAuthCleanupHooks,
  removeToolsForServer,
  syncCodemodeMcpNamespaces,
  testMcpServer,
} from './mcp-manager.js';

const log = createLogger('mcp-oauth');

const ATTEMPT_TTL_MS = 10 * 60_000;

/** `mcp.json` 里这条服务现在是不是禁用状态（授权途中有可能被另一个窗口改掉）。 */
function isServerDisabled(serverName: string, customPath?: string): boolean {
  const serverConfig = loadMcpConfig(customPath).mcpServers?.[serverName];
  return serverConfig !== undefined && serverConfig !== null && serverConfig.enabled === false;
}

function disabledErrorFor(serverName: string): string {
  return `MCP 服务 "${serverName}" 已禁用，本次授权的令牌已保存，启用后即可使用`;
}

function statusOf(serverName: string, customPath?: string): McpServerStatus | undefined {
  return listMcpServersStatus(customPath).find((status) => status.name === serverName);
}

export class McpOAuthHttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'McpOAuthHttpError';
    this.statusCode = statusCode;
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderOAuthCallbackHtml(page: OAuthCallbackPage): string {
  const title = page.ok ? 'MCP OAuth 授权完成' : 'MCP OAuth 授权失败';
  const heading = page.ok ? '授权成功' : '授权未完成';
  const body = page.ok
    ? '您可以关闭此浏览器窗口，返回 pi-bot 继续使用。'
    : escapeHtml(page.details ? `${page.message}（${page.details}）` : page.message);
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${title}</title>`,
    '<style>body{font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#0f172a;color:#e2e8f0}main{max-width:440px;padding:24px 28px;border-radius:14px;background:#1e293b;border:1px solid #334155;box-shadow:0 12px 32px rgba(0,0,0,.35)}h1{margin:0 0 10px;font-size:18px}p{margin:0;font-size:14px;line-height:1.6;color:#cbd5e1;word-break:break-word}</style>',
    '</head>',
    `<body><main><h1>${heading}</h1><p>${body}</p></main></body>`,
    '</html>',
  ].join('');
}

function classifyCallbackUrl(rawUrl: string): 'loopback' | 'remote-https' {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new McpOAuthHttpError(400, 'OAuth 回调地址（callbackUrl）格式不合法');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new McpOAuthHttpError(400, 'OAuth 回调地址（callbackUrl）必须使用 http:// 或 https:// 协议');
  }
  const host = url.hostname.toLowerCase();
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  if (loopback) return 'loopback';
  if (url.protocol !== 'https:') {
    throw new McpOAuthHttpError(400, '非本机回环的 OAuth 回调地址（callbackUrl）必须使用 https://');
  }
  return 'remote-https';
}

interface ActiveAttempt {
  attemptId: string;
  serverName: string;
  customPath?: string;
  status: 'pending' | 'authorized' | 'error' | 'cancelled';
  authorization: McpSignInRedirect;
  signInOptions: McpOAuthClientOptions & { redirectUrl: string };
  usedSecrets: string[];
  loopback?: McpLoopbackCallback;
  abortController: AbortController;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  completing?: Promise<void>;
  error?: string;
  serverStatus?: McpServerStatus;
}

export interface McpOAuthFlowDeps {
  startMcpSignIn?: typeof startMcpSignIn;
  completeMcpSignIn?: typeof completeMcpSignIn;
  listenForLoopbackSignIn?: typeof listenForLoopbackSignIn;
  reconnectServer?: (
    serverName: string,
    customPath?: string,
  ) => Promise<{ ok: boolean; status: McpServerStatus; error?: string }>;
  now?: () => number;
}

/**
 * Google only hands out a refresh token when the authorization request asks for
 * offline access. Without it the access token dies after ~1h and the automatic
 * refresh stops working. `prompt=consent` makes Google re-issue a refresh token
 * even for users who already granted access before.
 *
 * Every other authorization server receives the URL untouched.
 */
export function withGoogleOfflineAccess(authorizationUrl: string): string {
  let url: URL;
  try {
    url = new URL(authorizationUrl);
  } catch {
    return authorizationUrl;
  }
  if (url.hostname !== 'accounts.google.com') return authorizationUrl;
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  return url.toString();
}

export class McpOAuthFlowManager {
  private readonly attempts = new Map<string, ActiveAttempt>();
  private readonly byState = new Map<string, ActiveAttempt>();
  private readonly deps: Required<McpOAuthFlowDeps>;

  constructor(deps: McpOAuthFlowDeps = {}) {
    this.deps = {
      startMcpSignIn: deps.startMcpSignIn ?? startMcpSignIn,
      completeMcpSignIn: deps.completeMcpSignIn ?? completeMcpSignIn,
      listenForLoopbackSignIn: deps.listenForLoopbackSignIn ?? listenForLoopbackSignIn,
      reconnectServer: deps.reconnectServer ?? ((name, customPath) => testMcpServer(name, customPath)),
      now: deps.now ?? Date.now,
    };
  }

  private toView(attempt: ActiveAttempt): McpOAuthAttemptView {
    return {
      attemptId: attempt.attemptId,
      serverName: attempt.serverName,
      status: attempt.status,
      ...(attempt.status === 'pending'
        ? {
            authorizationUrl: attempt.authorization.authorizationUrl,
            redirectUrl: attempt.authorization.redirectUrl,
          }
        : {}),
      ...(attempt.error ? { error: attempt.error } : {}),
      ...(attempt.serverStatus ? { serverStatus: attempt.serverStatus } : {}),
    };
  }

  private cleanupResources(attempt: ActiveAttempt): void {
    clearTimeout(attempt.timer);
    if (this.byState.get(attempt.authorization.state) === attempt) {
      this.byState.delete(attempt.authorization.state);
    }
    if (attempt.loopback) {
      const lb = attempt.loopback;
      attempt.loopback = undefined;
      void lb.callback.close().catch(() => {});
    }
  }

  private pruneExpiredAttempts(): void {
    const now = this.deps.now();
    for (const [id, attempt] of this.attempts.entries()) {
      if (attempt.status !== 'pending' && attempt.expiresAt <= now) {
        this.attempts.delete(id);
      }
    }
  }

  private async finalizeAttemptWithResponse(
    attempt: ActiveAttempt,
    response: McpAuthorizationResponse,
  ): Promise<void> {
    if (attempt.completing) {
      return attempt.completing;
    }
    if (attempt.status !== 'pending') {
      throw new McpOAuthHttpError(409, '该 OAuth 授权会话已结束，请重新发起登录');
    }

    const run = (async () => {
      try {
        await this.deps.completeMcpSignIn({
          ...attempt.signInOptions,
          authorization: attempt.authorization,
          response,
          signal: attempt.abortController.signal,
        });
        // 令牌换到了，但服务在授权途中被禁用（另一个窗口点了开关）：不能标成 authorized —— 那会被读成
        // 「已授权可用了」，而实际上连接被禁用挡着不让连。收敛成一个说得清的失败。
        if (isServerDisabled(attempt.serverName, attempt.customPath)) {
          attempt.status = 'error';
          attempt.error = disabledErrorFor(attempt.serverName);
          attempt.serverStatus = statusOf(attempt.serverName, attempt.customPath);
          return;
        }
        const testRes = await this.deps.reconnectServer(attempt.serverName, attempt.customPath);
        if (!testRes.ok && isServerDisabled(attempt.serverName, attempt.customPath)) {
          attempt.status = 'error';
          attempt.error = disabledErrorFor(attempt.serverName);
          attempt.serverStatus = testRes.status;
          return;
        }
        attempt.status = 'authorized';
        attempt.serverStatus = testRes.status;
        if (!testRes.ok && testRes.error) {
          attempt.error = testRes.error;
        }
      } catch (error) {
        if (attempt.status === 'pending') {
          attempt.status = 'error';
          attempt.error = formatMcpErrorMessage(error, attempt.usedSecrets);
        }
        throw error;
      } finally {
        this.cleanupResources(attempt);
      }
    })();

    attempt.completing = run;
    return run;
  }

  async startSignIn(serverName: string, customPath?: string): Promise<McpOAuthStartResult> {
    if (!isValidMcpServerId(serverName)) {
      throw new McpOAuthHttpError(400, '无效的 MCP 服务 ID，只允许英文字母、数字、下划线与连字符（最多 64 位）');
    }
    this.pruneExpiredAttempts();
    const config = loadMcpConfig(customPath);
    const serverConfig = config.mcpServers?.[serverName];
    if (!serverConfig) {
      throw new McpOAuthHttpError(404, `MCP 服务 "${serverName}" 不存在`);
    }
    if (serverConfig.enabled === false) {
      throw new McpOAuthHttpError(400, `MCP 服务 "${serverName}" 已禁用，请先启用后再进行 OAuth 授权`);
    }
    if ('command' in serverConfig || !('url' in serverConfig) || !serverConfig.url?.trim()) {
      throw new McpOAuthHttpError(400, `MCP 服务 "${serverName}" 不是远程 HTTP 服务，不支持 OAuth 登录`);
    }

    this.cancelForServer(serverName);

    let resolved: McpHttpServerConfig;
    let usedSecrets: string[] = [];
    try {
      const res = resolveMcpServerConfig(serverName, serverConfig);
      resolved = res.config as McpHttpServerConfig;
      usedSecrets = res.usedSecretValues;
    } catch (error) {
      throw new McpOAuthHttpError(400, formatMcpErrorMessage(error));
    }

    let settings;
    try {
      settings = toMcpOAuthSettings(resolved.oauth);
    } catch (error) {
      throw new McpOAuthHttpError(400, `OAuth 配置无效: ${formatMcpErrorMessage(error, usedSecrets)}`);
    }

    const store = getMcpOAuthStore(serverName);
    let loopback: McpLoopbackCallback | undefined;
    let redirectUrl: string;
    const useRemoteHttpCallback = settings.callbackUrl
      ? classifyCallbackUrl(settings.callbackUrl) === 'remote-https'
      : false;
    if (useRemoteHttpCallback && settings.callbackUrl) {
      redirectUrl = settings.callbackUrl;
    } else {
      loopback = await this.deps.listenForLoopbackSignIn({
        serverUrl: resolved.url,
        store,
        settings,
        renderPage: renderOAuthCallbackHtml,
      });
      redirectUrl = loopback.redirectUrl;
    }

    const abortController = new AbortController();
    const signInOptions: McpOAuthClientOptions & { redirectUrl: string } = {
      serverUrl: resolved.url,
      store,
      settings,
      redirectUrl,
      clientName: settings.clientName ?? 'pi-bot',
    };

    let started: McpSignInStart;
    try {
      started = await this.deps.startMcpSignIn({
        ...signInOptions,
        challenge: globalMcpManager.getLastChallenge(serverName),
        signal: abortController.signal,
      });
    } catch (error) {
      if (loopback) {
        await loopback.callback.close().catch(() => {});
      }
      throw new McpOAuthHttpError(400, formatMcpErrorMessage(error, usedSecrets));
    }

    if (started.kind === 'redirect') {
      // Keep the stored attempt and the URL handed to the browser identical so
      // the code exchange runs against the same request.
      started = {
        ...started,
        authorizationUrl: withGoogleOfflineAccess(started.authorizationUrl),
      };
    }

    if (started.kind === 'authorized') {
      if (loopback) {
        await loopback.callback.close().catch(() => {});
      }
      const testRes = await this.deps.reconnectServer(serverName, customPath);
      return {
        status: 'authorized',
        serverStatus: testRes.status,
      };
    }

    const attemptId = crypto.randomUUID();
    const expiresAt = this.deps.now() + ATTEMPT_TTL_MS;
    const timer = setTimeout(() => {
      const current = this.attempts.get(attemptId);
      if (current && current.status === 'pending') {
        current.status = 'error';
        current.error = 'OAuth 授权超时，请重新发起登录';
        current.abortController.abort();
        this.cleanupResources(current);
      }
    }, ATTEMPT_TTL_MS);
    timer.unref?.();

    const attempt: ActiveAttempt = {
      attemptId,
      serverName,
      customPath,
      status: 'pending',
      authorization: started,
      signInOptions,
      usedSecrets,
      loopback,
      abortController,
      expiresAt,
      timer,
    };

    this.attempts.set(attemptId, attempt);
    this.byState.set(started.state, attempt);

    if (loopback) {
      const callbackPath = new URL(started.redirectUrl).pathname;
      void loopback.callback
        .waitForCallback(started.state, callbackPath)
        .then(async (response) => {
          if (attempt.status !== 'pending' || attempt.completing) return;
          await this.finalizeAttemptWithResponse(attempt, response);
        })
        .catch((error) => {
          if (attempt.status === 'pending' && !attempt.completing) {
            attempt.status = 'error';
            attempt.error = formatMcpErrorMessage(error, attempt.usedSecrets);
            this.cleanupResources(attempt);
          }
        });
    }

    return {
      status: 'pending',
      attemptId,
      authorizationUrl: started.authorizationUrl,
      redirectUrl: started.redirectUrl,
      expiresAt,
    };
  }

  getAttempt(serverName: string, attemptId: string): McpOAuthAttemptView | undefined {
    const attempt = this.attempts.get(attemptId);
    if (!attempt || attempt.serverName !== serverName) return undefined;
    return this.toView(attempt);
  }

  async completeWithRedirectUrl(
    serverName: string,
    attemptId: string,
    rawRedirectUrl: string,
  ): Promise<McpOAuthAttemptView> {
    const attempt = this.attempts.get(attemptId);
    if (!attempt || attempt.serverName !== serverName) {
      throw new McpOAuthHttpError(404, 'OAuth 授权会话不存在或已失效');
    }
    if (attempt.status !== 'pending') {
      if (attempt.status === 'authorized') return this.toView(attempt);
      throw new McpOAuthHttpError(409, attempt.error || '该 OAuth 授权会话已结束');
    }
    let response: McpAuthorizationResponse;
    try {
      response = responseFromRedirectUrl(rawRedirectUrl, attempt.authorization);
    } catch (error) {
      throw new McpOAuthHttpError(400, formatMcpErrorMessage(error, attempt.usedSecrets));
    }
    try {
      await this.finalizeAttemptWithResponse(attempt, response);
    } catch (error) {
      if (error instanceof McpOAuthHttpError) throw error;
      throw new McpOAuthHttpError(400, formatMcpErrorMessage(error, attempt.usedSecrets));
    }
    return this.toView(attempt);
  }

  async handleHttpCallback(query: {
    state?: string;
    code?: string;
    error?: string;
    error_description?: string;
    iss?: string;
  }): Promise<{ status: number; html: string }> {
    const state = query.state?.trim();
    const attempt = state ? this.byState.get(state) : undefined;
    if (!state || !attempt || attempt.status !== 'pending') {
      return {
        status: 400,
        html: renderOAuthCallbackHtml({
          ok: false,
          message: '授权会话无效或已过期，请返回 pi-bot 重新发起 OAuth 登录。',
        }),
      };
    }

    if (query.error) {
      const details = query.error_description || query.error;
      attempt.status = 'error';
      attempt.error = details;
      this.cleanupResources(attempt);
      return {
        status: 200,
        html: renderOAuthCallbackHtml({
          ok: false,
          message: '授权被拒绝或失败。',
          details,
        }),
      };
    }

    const code = query.code?.trim();
    if (!code) {
      attempt.status = 'error';
      attempt.error = '回调缺少授权码（code）';
      this.cleanupResources(attempt);
      return {
        status: 400,
        html: renderOAuthCallbackHtml({
          ok: false,
          message: '回调参数缺少授权码（code）。',
        }),
      };
    }

    try {
      await this.finalizeAttemptWithResponse(attempt, {
        code,
        state,
        ...(query.iss ? { iss: query.iss } : {}),
      });
      return {
        status: 200,
        html: renderOAuthCallbackHtml({ ok: true }),
      };
    } catch (error) {
      const msg = formatMcpErrorMessage(error, attempt.usedSecrets);
      log.warn(`MCP OAuth callback completion failed for "${attempt.serverName}": ${msg}`);
      return {
        status: 400,
        html: renderOAuthCallbackHtml({
          ok: false,
          message: '换取授权令牌失败。',
          details: msg,
        }),
      };
    }
  }

  cancelAttempt(serverName: string, attemptId?: string): boolean {
    if (attemptId) {
      const attempt = this.attempts.get(attemptId);
      if (!attempt || attempt.serverName !== serverName) return false;
      if (attempt.status === 'pending') {
        attempt.status = 'cancelled';
        attempt.abortController.abort();
      }
      this.cleanupResources(attempt);
      return true;
    }
    return this.cancelForServer(serverName);
  }

  cancelForServer(serverName: string): boolean {
    let cancelled = false;
    for (const attempt of this.attempts.values()) {
      if (attempt.serverName !== serverName) continue;
      if (attempt.status === 'pending') {
        attempt.status = 'cancelled';
        attempt.abortController.abort();
        cancelled = true;
      }
      this.cleanupResources(attempt);
    }
    return cancelled;
  }

  async logout(serverName: string, customPath?: string): Promise<McpServerStatus> {
    const config = loadMcpConfig(customPath);
    const serverConfig = config.mcpServers?.[serverName];
    if (!serverConfig) {
      throw new McpOAuthHttpError(404, `MCP 服务 "${serverName}" 不存在`);
    }
    this.cancelForServer(serverName);
    await globalMcpManager.disconnectServer(serverName);
    globalMcpManager.markNeedsSignIn(serverName, false);
    globalMcpManager.clearChallenge(serverName);
    clearMcpOAuthState(serverName);
    removeToolsForServer(serverName);
    syncCodemodeMcpNamespaces();

    const all = listMcpServersStatus(customPath);
    return all.find((s) => s.name === serverName)!;
  }

  closeAll(): void {
    for (const attempt of this.attempts.values()) {
      if (attempt.status === 'pending') {
        attempt.status = 'cancelled';
        attempt.abortController.abort();
      }
      this.cleanupResources(attempt);
    }
    this.attempts.clear();
    this.byState.clear();
  }
}

export const globalMcpOAuthFlow = new McpOAuthFlowManager();

registerMcpOAuthCleanupHooks({
  onRemoveServer: (name) => {
    globalMcpOAuthFlow.cancelForServer(name);
  },
  // 禁用只取消在途授权，不动已存的令牌（重新启用还能直接用）。
  onDisableServer: (name) => {
    globalMcpOAuthFlow.cancelForServer(name);
  },
  onCloseAll: () => {
    globalMcpOAuthFlow.closeAll();
  },
});

import { CredentialSynchronizationError } from '@earendil-works/pi-coding-agent';

/**
 * 没有任何厂商可用时 `sendUserMessage` 抛这个（G-14，D152）。
 *
 * 一个类型而不是一句话：路由要把开 `code: 'no_model'` 给前端，前端按码显示引导文案。文案同时留在后端，
 * 所以 CLI / 脚本 / 未来的 caller 拿到的也是同一个句子，不需要各自抄一份。
 */
export const NO_MODEL_MESSAGE = '还没有可用的模型。请先在设置里添加模型厂商。';

export class NoModelConfiguredError extends Error {
  readonly code = 'no_model';
  constructor() {
    super(NO_MODEL_MESSAGE);
    this.name = 'NoModelConfiguredError';
  }
}

export class SubscriptionUnavailableError extends Error {
  readonly code = 'subscription_unavailable';
  constructor() {
    super('订阅不可用。请在设置里重新连接 ChatGPT 订阅并刷新模型目录；不会自动改用 API key 或默认模型。');
    this.name = 'SubscriptionUnavailableError';
  }
}

export type AuthOperation = 'login' | 'logout';

/**
 * Outward failure of `ModelManager.login()` / `logout()`: identity and side effects only.
 *
 * No credential and no raw provider object ever survives this boundary, and the original failure stays
 * primary (message, plus a redacted copy under `cause`). `synchronizationError` is the second, independent
 * failure: pi-coding-agent commits the credential and then synchronizes its own snapshot, so a failure
 * there means "the credential landed but the snapshot did not follow" — a state a human has to verify.
 */
export class AuthOperationError extends Error {
  readonly code = 'auth_operation_failed';
  readonly providerId: string;
  readonly operation: AuthOperation;
  /** The provider-level write/remove never reported success: this call did not commit a change. */
  readonly credentialWriteFailed: boolean;
  /** The credential change commit landed (login wrote, logout removed); auth.json is the source of truth. */
  readonly credentialCommitted: boolean;
  /** The authenticated catalog snapshot could not be synchronized after the attempt. */
  readonly catalogSyncFailed: boolean;
  /** Redacted synchronization failure, set exactly when `catalogSyncFailed` is true. */
  readonly synchronizationError: Error | undefined;

  constructor(
    message: string,
    details: {
      providerId: string;
      operation: AuthOperation;
      credentialWriteFailed: boolean;
      credentialCommitted: boolean;
      catalogSyncFailed: boolean;
      synchronizationError: Error | undefined;
    },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'AuthOperationError';
    this.providerId = details.providerId;
    this.operation = details.operation;
    this.credentialWriteFailed = details.credentialWriteFailed;
    this.credentialCommitted = details.credentialCommitted;
    this.catalogSyncFailed = details.catalogSyncFailed;
    this.synchronizationError = details.synchronizationError;
  }
}

/** Error fields that must never leave the model layer: an API key or an OAuth access/refresh token. */
const SECRET_ERROR_FIELDS = new Set([
  'credential', 'credentials', 'apiKey', 'api_key', 'access', 'accessToken', 'access_token',
  'refresh', 'refreshToken', 'refresh_token', 'token', 'idToken', 'secret', 'password', 'authorization',
]);

/**
 * Copy of an upstream error that is safe to expose, with the `cause` / `AggregateError.errors` chain redacted.
 *
 * Why redact here and not upstream: pi-ai and pi-coding-agent own their error shapes, and other SDK consumers
 * may legitimately read `credential` — `CredentialSynchronizationError` carries the committed `Credential`
 * (OAuth access/refresh token or API key). This is the single point where those objects become our callers'
 * problem. Today only `AuthSessionService` receives them and keeps a state instead of the object, but the next
 * log call, JSON response or breadcrumb that serializes an error would write a user's token to disk.
 */
function redactAuthError(error: unknown, seen: Set<object> = new Set()): unknown {
  if (typeof error !== 'object' || error === null) return error;
  if (seen.has(error)) return new Error('[redacted: circular error chain]');
  seen.add(error);
  if (Array.isArray(error)) return error.map((item) => redactAuthError(item, seen));
  const source = error as Record<string, unknown>;
  const message = typeof source.message === 'string' ? source.message : String(error);
  const cause = 'cause' in source ? redactAuthError(source.cause, seen) : undefined;
  const options = cause === undefined ? undefined : { cause };
  const copy: Error = error instanceof AggregateError
    ? new AggregateError((error.errors as unknown[]).map((item) => redactAuthError(item, seen)), message, options)
    : new Error(message, options);
  if (typeof source.name === 'string') copy.name = source.name;
  if (typeof source.stack === 'string') copy.stack = source.stack;
  for (const [key, value] of Object.entries(source)) {
    if (key === 'cause' || key === 'errors' || SECRET_ERROR_FIELDS.has(key)) continue;
    // Scalars only: an unknown nested object is either handled above or has a shape we cannot vouch for,
    // and guessing what is safe inside it is how a credential leaks back in.
    if (typeof value === 'object' && value !== null) continue;
    (copy as unknown as Record<string, unknown>)[key] = value;
  }
  return copy;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The sentence a human needs when the instance auth.json may no longer match what this process believes.
 * pi-coding-agent deliberately separates "credential committed" from "snapshot synchronized"; dropping that
 * warning leaves a stale (or working) credential in auth.json while the UI insists nothing is authorized.
 */
function manualCheckNote(operation: AuthOperation, committed: boolean, synchronizationFailed: boolean): string {
  if (committed && operation === 'login') return '凭据可能已写入，需要人工核对实例 auth.json。';
  if (committed) return '凭据可能仍在实例 auth.json 里，需要人工核对。';
  if (synchronizationFailed) return '认证目录未同步，需要人工核对实例 auth.json。';
  return '';
}

/** One sanitized error for a failed credential attempt: original failure primary, synchronization attached. */
export function credentialAttemptError(options: {
  operation: AuthOperation;
  providerId: string;
  failure: unknown;
  synchronizationFailure: unknown;
}): AuthOperationError {
  const { operation, providerId } = options;
  const label = operation === 'login' ? '登录' : '登出';
  // Only a CredentialSynchronizationError means the credential change itself landed; anything else came from
  // the provider before a commit. Either way the credential object stays out of what we throw.
  const committed = options.failure === undefined || options.failure instanceof CredentialSynchronizationError;
  const failure = options.failure === undefined ? undefined : redactAuthError(options.failure);
  const synchronization = options.synchronizationFailure === undefined
    ? undefined
    : redactAuthError(options.synchronizationFailure);
  const head = failure === undefined ? `${label}已提交` : `${label}失败：${errorMessage(failure)}`;
  const tail = synchronization === undefined ? '' : `；同步认证目录失败：${errorMessage(synchronization)}`;
  const note = manualCheckNote(operation, committed, synchronization !== undefined);
  return new AuthOperationError(
    `${head}${tail}。${note}`,
    {
      providerId,
      operation,
      credentialWriteFailed: options.failure !== undefined && !committed,
      credentialCommitted: committed,
      catalogSyncFailed: synchronization !== undefined,
      synchronizationError: synchronization instanceof Error ? synchronization : undefined,
    },
    { cause: failure },
  );
}

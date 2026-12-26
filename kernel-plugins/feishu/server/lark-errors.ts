/**
 * Pure helpers and error classification for `lark-platform.ts`.
 * Contains no static value imports from `@larksuiteoapi/node-sdk`, keeping SDK loading lazy.
 * Never includes secrets, tokens, ids, message bodies or auth URLs in thrown error messages.
 */
import type * as LarkSdk from '@larksuiteoapi/node-sdk';
import { FeishuRegisterError, type FeishuConnectionProblem } from './platform.js';
import { FeishuSendRejected } from './transport.js';

/** Matches the appId format required by `@larksuiteoapi/node-sdk` 1.78.0 `WSClient.start()`. */
export const APP_ID_PATTERN = /^cli_[0-9a-fA-F]{16}$/;

export const WITHDRAWN_CODE = 230011;

export const RETRYABLE_FEISHU_CODES = new Set([1, 2200, 11232, 230020, 99991400, 1000040343]);

export const TOKEN_INVALID_FEISHU_CODES = new Set([99991663, 99991665]);

/** Drops every log line: the SDK logs WS ticket URLs, full event payloads, tokens and axios errors. */
export const SILENT_LOGGER: LarkSdk.Logger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
};

const SDK_TOKEN_ERROR_CODE_RE = /^failed to get tenant_access_token, code: (-?\d+),/;
const SDK_PULL_CONFIG_CODE_RE = /\bpullConnectConfig failed: code=(-?\d+)\b/;

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

export const numericCode = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export const sameProblem = (a?: FeishuConnectionProblem, b?: FeishuConnectionProblem): boolean =>
  a?.terminal === b?.terminal && a?.code === b?.code;

export function withDefaultTimeout(base: LarkSdk.HttpInstance, timeoutMs: number): LarkSdk.HttpInstance {
  const apply = <D>(opts?: LarkSdk.HttpRequestOptions<D>): LarkSdk.HttpRequestOptions<D> => ({
    ...opts,
    timeout: opts?.timeout ?? timeoutMs,
  });
  return {
    request: (opts) => base.request(apply(opts)),
    get: (url, opts) => base.get(url, apply(opts)),
    delete: (url, opts) => base.delete(url, apply(opts)),
    head: (url, opts) => base.head(url, apply(opts)),
    options: (url, opts) => base.options(url, apply(opts)),
    post: (url, data, opts) => base.post(url, data, apply(opts)),
    put: (url, data, opts) => base.put(url, data, apply(opts)),
    patch: (url, data, opts) => base.patch(url, data, apply(opts)),
  };
}

function normalizeWsEndpointResponse(url: unknown, res: unknown): unknown {
  if (typeof url !== 'string' || !url.split('?', 1)[0]!.endsWith('/callback/ws/endpoint')) return res;
  if (!isRecord(res)) return res;
  const code = numericCode(res.code);
  if (code === undefined || code === 0 || isRecord(res.data)) return res;
  return { ...res, data: {} };
}

export function withWsEndpointNormalization(base: LarkSdk.HttpInstance): LarkSdk.HttpInstance {
  return {
    ...base,
    request: async <T = unknown, R = T, D = unknown>(opts: LarkSdk.HttpRequestOptions<D>): Promise<R> =>
      normalizeWsEndpointResponse(opts.url, await base.request<T, R, D>(opts)) as R,
  };
}

export function mapRegisterError(err: unknown, aborted: boolean): FeishuRegisterError {
  if (err instanceof FeishuRegisterError) return err;
  if (aborted) return new FeishuRegisterError('aborted');
  const code = isRecord(err) && typeof err.code === 'string' ? err.code : '';
  if (code === 'abort') return new FeishuRegisterError('aborted');
  if (code === 'expired_token') return new FeishuRegisterError('expired');
  if (code === 'access_denied') return new FeishuRegisterError('denied');
  return new FeishuRegisterError('failed');
}

export function rejectionMessage(kind: FeishuSendRejected['kind'], status?: number, code?: number): string {
  if (code !== undefined) return `feishu send rejected (${kind}, code ${code})`;
  if (status !== undefined) return `feishu send rejected (${kind}, http ${status})`;
  return `feishu send rejected (${kind})`;
}

function tokenErrorMessage(kind: 'retry' | 'permanent', status?: number, code?: number): string {
  if (code !== undefined) return `feishu token fetch failed (${kind}, code ${code})`;
  if (status !== undefined) return `feishu token fetch failed (${kind}, http ${status})`;
  return `feishu token fetch failed (${kind})`;
}

export function classifySendResponseCode(code: number): FeishuSendRejected {
  if (code === WITHDRAWN_CODE) {
    return new FeishuSendRejected('withdrawn', rejectionMessage('withdrawn', undefined, code));
  }
  if (RETRYABLE_FEISHU_CODES.has(code)) {
    return new FeishuSendRejected('retry', rejectionMessage('retry', undefined, code));
  }
  return new FeishuSendRejected('permanent', rejectionMessage('permanent', undefined, code));
}

function classifySendRejection(status?: number, code?: number): FeishuSendRejected | undefined {
  if (code === WITHDRAWN_CODE) {
    return new FeishuSendRejected('withdrawn', rejectionMessage('withdrawn', status, code));
  }
  if (status === 429 || (status !== undefined && status >= 500 && status <= 599)) {
    return new FeishuSendRejected('retry', rejectionMessage('retry', status, code));
  }
  if (code !== undefined && RETRYABLE_FEISHU_CODES.has(code)) {
    return new FeishuSendRejected('retry', rejectionMessage('retry', status, code));
  }
  if (code !== undefined || (status !== undefined && status >= 400 && status <= 499)) {
    return new FeishuSendRejected('permanent', rejectionMessage('permanent', status, code));
  }
  return undefined;
}

export function classifySendError(err: unknown): { error: Error; code?: number; status?: number } {
  if (isRecord(err) && isRecord(err.response)) {
    const status = numericCode(err.response.status);
    const rawCode = isRecord(err.response.data) ? numericCode(err.response.data.code) : undefined;
    const code = rawCode !== undefined && rawCode !== 0 ? rawCode : undefined;
    const rejected = classifySendRejection(status, code);
    if (rejected) {
      return {
        error: rejected,
        ...(code !== undefined ? { code } : {}),
        ...(status !== undefined ? { status } : {}),
      };
    }
  }
  return { error: new Error('feishu send outcome unknown') };
}

export function classifyTokenError(err: unknown): FeishuSendRejected {
  if (isRecord(err) && isRecord(err.response)) {
    const status = numericCode(err.response.status);
    const rawCode = isRecord(err.response.data) ? numericCode(err.response.data.code) : undefined;
    const code = rawCode !== undefined && rawCode !== 0 ? rawCode : undefined;
    if (status === 429 || (status !== undefined && status >= 500 && status <= 599)) {
      return new FeishuSendRejected('retry', tokenErrorMessage('retry', status, code));
    }
    if (code !== undefined && RETRYABLE_FEISHU_CODES.has(code)) {
      return new FeishuSendRejected('retry', tokenErrorMessage('retry', status, code));
    }
    if (code !== undefined || (status !== undefined && status >= 400 && status <= 499)) {
      return new FeishuSendRejected('permanent', tokenErrorMessage('permanent', status, code));
    }
    return new FeishuSendRejected('retry', tokenErrorMessage('retry', status, code));
  }
  if (err instanceof Error) {
    const match = SDK_TOKEN_ERROR_CODE_RE.exec(err.message);
    if (match) {
      const code = numericCode(Number(match[1]));
      if (code !== undefined && code !== 0) {
        const kind = RETRYABLE_FEISHU_CODES.has(code) ? 'retry' : 'permanent';
        return new FeishuSendRejected(kind, tokenErrorMessage(kind, undefined, code));
      }
    }
  }
  return new FeishuSendRejected('retry', tokenErrorMessage('retry'));
}

export function extractConnectionErrorCode(err: unknown): number | undefined {
  if (!isRecord(err)) return undefined;
  const direct = numericCode(err.code);
  if (direct !== undefined) return direct;
  if (typeof err.message === 'string') {
    const match = SDK_PULL_CONFIG_CODE_RE.exec(err.message);
    if (match) return numericCode(Number(match[1]));
  }
  return undefined;
}

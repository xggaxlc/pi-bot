import { api } from 'pi-bot/client';
import type {
  FeishuAccessUpdate,
  FeishuRegisterStart,
  FeishuRegisterStatus,
  FeishuState,
} from '../shared/types.js';

export interface FeishuRequestOptions {
  signal?: AbortSignal;
}

export interface FeishuApiRequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

/** Matches the host `api` helper exported on `'pi-bot/client'` and `ctx.api`. */
export type FeishuApiFn = <T>(endpoint: string, options?: FeishuApiRequestOptions) => Promise<T>;

export interface FeishuApiClient {
  getState: (botId: string, options?: FeishuRequestOptions) => Promise<FeishuState>;
  startRegister: (botId: string, options?: FeishuRequestOptions) => Promise<FeishuRegisterStart>;
  getRegisterStatus: (
    botId: string,
    sessionId: string,
    options?: FeishuRequestOptions,
  ) => Promise<FeishuRegisterStatus>;
  cancelRegister: (botId: string, sessionId: string) => Promise<{ ok: true }>;
  confirmCandidate: (botId: string, messageId: string) => Promise<FeishuState>;
  rejectCandidate: (botId: string, messageId: string) => Promise<FeishuState>;
  rebind: (botId: string, changeOwner: boolean) => Promise<FeishuState>;
  enable: (botId: string) => Promise<FeishuState>;
  unbind: (botId: string) => Promise<{ ok: true }>;
}

export interface FeishuAccessApi {
  save: (botId: string, access: FeishuAccessUpdate) => Promise<FeishuState>;
}

function botBasePath(botId: string): string {
  return `/api/p/feishu/bots/${encodeURIComponent(botId)}`;
}

export function createFeishuApiClient(apiFn: FeishuApiFn = api): FeishuApiClient {
  return {
    getState: (botId, options) =>
      apiFn<FeishuState>(botBasePath(botId), {
        signal: options?.signal,
      }),

    startRegister: (botId, options) =>
      apiFn<FeishuRegisterStart>(`${botBasePath(botId)}/register`, {
        method: 'POST',
        signal: options?.signal,
      }),

    getRegisterStatus: (botId, sessionId, options) =>
      apiFn<FeishuRegisterStatus>(
        `${botBasePath(botId)}/register/${encodeURIComponent(sessionId)}`,
        { signal: options?.signal },
      ),

    cancelRegister: (botId, sessionId) =>
      apiFn<{ ok: true }>(
        `${botBasePath(botId)}/register/${encodeURIComponent(sessionId)}`,
        { method: 'DELETE' },
      ),

    confirmCandidate: (botId, messageId) =>
      apiFn<FeishuState>(
        `${botBasePath(botId)}/candidates/${encodeURIComponent(messageId)}/confirm`,
        { method: 'POST' },
      ),

    rejectCandidate: (botId, messageId) =>
      apiFn<FeishuState>(
        `${botBasePath(botId)}/candidates/${encodeURIComponent(messageId)}`,
        { method: 'DELETE' },
      ),

    rebind: (botId, changeOwner) =>
      apiFn<FeishuState>(`${botBasePath(botId)}/rebind`, {
        method: 'POST',
        body: { changeOwner },
      }),

    enable: (botId) =>
      apiFn<FeishuState>(`${botBasePath(botId)}/enable`, {
        method: 'POST',
      }),

    unbind: (botId) =>
      apiFn<{ ok: true }>(botBasePath(botId), {
        method: 'DELETE',
      }),
  };
}

export function createFeishuAccessApi(apiFn: FeishuApiFn = api): FeishuAccessApi {
  return {
    save: (botId, access) =>
      apiFn<FeishuState>(`${botBasePath(botId)}/access`, {
        method: 'PUT',
        body: access,
      }),
  };
}

const defaultClient = createFeishuApiClient();
const defaultAccessApi = createFeishuAccessApi();

export const getFeishuState = defaultClient.getState;
export const startFeishuRegister = defaultClient.startRegister;
export const getFeishuRegisterStatus = defaultClient.getRegisterStatus;
export const cancelFeishuRegister = defaultClient.cancelRegister;
export const confirmFeishuCandidate = defaultClient.confirmCandidate;
export const rejectFeishuCandidate = defaultClient.rejectCandidate;
export const rebindFeishu = defaultClient.rebind;
export const enableFeishu = defaultClient.enable;
export const unbindFeishu = defaultClient.unbind;
export const setFeishuAccess = defaultAccessApi.save;

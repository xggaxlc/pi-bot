import type {
  FeishuBindingView,
  FeishuRegisterStart,
  FeishuRegisterStatus,
  FeishuState,
} from '../../types';
import * as feishuApi from '../../lib/api/feishu';

export type FeishuPhase =
  | 'idle'
  | 'loading'
  | 'load_error'
  | 'unbound'
  | 'registering'
  | 'register_failed'
  | 'binding';

export type FeishuRegisterOutcome = 'expired' | 'denied' | 'error';
export type FeishuConfirmKind = 'rebind_group' | 'rebind_owner' | 'unbind';

export interface FeishuSnapshot {
  botId: string | null;
  modalOpen: boolean;
  tabActive: boolean;
  phase: FeishuPhase;
  binding: FeishuBindingView | null;
  registerSession: FeishuRegisterStart | null;
  registerOutcome: FeishuRegisterOutcome | null;
  /** Why the scan failed, when the server gave plain words (e.g. an app already used by another bot). */
  registerMessage: string;
  remainingMs: number;
  starting: boolean;
  cancelling: boolean;
  busyAction: string | null;
  error: string;
  pollError: string;
  pollStopped: boolean;
}

export interface FeishuApiClient {
  getState: (botId: string, options?: { signal?: AbortSignal }) => Promise<FeishuState>;
  startRegister: (botId: string, options?: { signal?: AbortSignal }) => Promise<FeishuRegisterStart>;
  getRegisterStatus: (
    botId: string,
    sessionId: string,
    options?: { signal?: AbortSignal },
  ) => Promise<FeishuRegisterStatus>;
  cancelRegister: (botId: string, sessionId: string) => Promise<{ ok: true }>;
  confirmCandidate: (botId: string, messageId: string) => Promise<FeishuState>;
  rejectCandidate: (botId: string, messageId: string) => Promise<FeishuState>;
  rebind: (botId: string, changeOwner: boolean) => Promise<FeishuState>;
  enable: (botId: string) => Promise<FeishuState>;
  unbind: (botId: string) => Promise<{ ok: true }>;
}

export type VisibilityDoc = {
  readonly visibilityState?: string;
  addEventListener: (type: string, fn: () => void) => void;
  removeEventListener: (type: string, fn: () => void) => void;
};

export interface FeishuControllerOptions {
  api?: FeishuApiClient;
  now?: () => number;
  monotonicNow?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  doc?: VisibilityDoc;
  registerPollMs?: number;
  waitingPollMs?: number;
  tickMs?: number;
  registerExpiryGraceMs?: number;
  registerMaxWaitMs?: number;
  loadFailedError?: () => string;
  actionFailedError?: () => string;
  pollFailedError?: () => string;
  stateChangedError?: () => string;
}

export const defaultFeishuApi: FeishuApiClient = {
  getState: feishuApi.getFeishuState,
  startRegister: feishuApi.startFeishuRegister,
  getRegisterStatus: feishuApi.getFeishuRegisterStatus,
  cancelRegister: feishuApi.cancelFeishuRegister,
  confirmCandidate: feishuApi.confirmFeishuCandidate,
  rejectCandidate: feishuApi.rejectFeishuCandidate,
  rebind: feishuApi.rebindFeishu,
  enable: feishuApi.enableFeishu,
  unbind: feishuApi.unbindFeishu,
};

export const CLEAR_REGISTER = {
  registerSession: null,
  registerOutcome: null,
  registerMessage: '',
  remainingMs: 0,
} as const;
export const CLEAR_POLL = { pollError: '', pollStopped: false } as const;
export const CLEAR_ERRORS = { error: '', ...CLEAR_POLL } as const;
export const DEFAULT_REGISTER_EXPIRY_GRACE_MS = 60_000;
export const DEFAULT_REGISTER_MAX_WAIT_MS = 15 * 60_000;

export function formatCountdownMs(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = String(Math.floor(total / 60)).padStart(2, '0');
  const seconds = String(total % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}

export function shouldPollState(binding: FeishuBindingView | null): boolean {
  return binding !== null && (binding.status === 'waiting_group' || binding.connection === 'connecting');
}

export function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && (err as { name?: unknown }).name === 'AbortError';
}

export function errorStatusOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null || !('status' in err)) {
    return undefined;
  }
  const status = (err as { status?: unknown }).status;
  return typeof status === 'number' ? status : undefined;
}

export function emptySnapshot(botId: string | null, modalOpen: boolean, tabActive: boolean): FeishuSnapshot {
  return {
    botId,
    modalOpen,
    tabActive,
    phase: 'idle',
    binding: null,
    ...CLEAR_REGISTER,
    starting: false,
    cancelling: false,
    busyAction: null,
    ...CLEAR_ERRORS,
  };
}

/** Poll intervals and error texts, with the defaults filled in. */
export interface FeishuControllerSettings {
  registerPollMs: number;
  waitingPollMs: number;
  tickMs: number;
  registerExpiryGraceMs: number;
  registerMaxWaitMs: number;
  loadFailedError: () => string;
  actionFailedError: () => string;
  pollFailedError: () => string;
  stateChangedError: () => string;
}

type FeishuControllerEnv = Required<
  Pick<FeishuControllerOptions, 'api' | 'now' | 'monotonicNow' | 'setTimer' | 'clearTimer'>
> & { doc?: VisibilityDoc };

export function resolveControllerOptions(options: FeishuControllerOptions): FeishuControllerEnv & FeishuControllerSettings {
  return {
    api: options.api ?? defaultFeishuApi,
    now: options.now ?? (() => Date.now()),
    monotonicNow:
      options.monotonicNow ??
      (options.now
        ? options.now
        : typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? () => performance.now()
          : () => Date.now()),
    setTimer: options.setTimer ?? ((fn, ms) => setTimeout(fn, ms)),
    clearTimer: options.clearTimer ?? ((handle) => clearTimeout(handle)),
    doc:
      options.doc ??
      (typeof document !== 'undefined' && typeof document.addEventListener === 'function' ? document : undefined),
    registerPollMs: options.registerPollMs ?? 2000,
    waitingPollMs: options.waitingPollMs ?? 2500,
    tickMs: options.tickMs ?? 1000,
    registerExpiryGraceMs: options.registerExpiryGraceMs ?? DEFAULT_REGISTER_EXPIRY_GRACE_MS,
    registerMaxWaitMs: options.registerMaxWaitMs ?? DEFAULT_REGISTER_MAX_WAIT_MS,
    loadFailedError: options.loadFailedError ?? (() => 'Failed to load Feishu status. Please try again.'),
    actionFailedError: options.actionFailedError ?? (() => 'Operation failed. Please try again.'),
    pollFailedError: options.pollFailedError ?? (() => 'Auto-refresh failed. Please try again.'),
    stateChangedError: options.stateChangedError ?? (() => 'State has changed. Please try again.'),
  };
}

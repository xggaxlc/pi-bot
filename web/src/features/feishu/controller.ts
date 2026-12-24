import type {
  FeishuBindingView,
  FeishuRegisterStart,
  FeishuRegisterStatus,
  FeishuState,
} from '../../types';
import {
  cancelFeishuRegister,
  confirmFeishuCandidate,
  enableFeishu,
  getFeishuRegisterStatus,
  getFeishuState,
  rebindFeishu,
  rejectFeishuCandidate,
  startFeishuRegister,
  unbindFeishu,
} from '../../lib/api';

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
  registerMessage: string;
  remainingMs: number;
  starting: boolean;
  cancelling: boolean;
  busyAction: string | null;
  error: string;
  pollError: string;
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

export interface FeishuControllerOptions {
  api?: FeishuApiClient;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  registerPollMs?: number;
  waitingPollMs?: number;
  tickMs?: number;
  fallbackError?: () => string;
}

export const defaultFeishuApi: FeishuApiClient = {
  getState: getFeishuState,
  startRegister: startFeishuRegister,
  getRegisterStatus: getFeishuRegisterStatus,
  cancelRegister: cancelFeishuRegister,
  confirmCandidate: confirmFeishuCandidate,
  rejectCandidate: rejectFeishuCandidate,
  rebind: rebindFeishu,
  enable: enableFeishu,
  unbind: unbindFeishu,
};

const DEFAULT_REGISTER_POLL_MS = 2000;
const DEFAULT_WAITING_POLL_MS = 2500;
const DEFAULT_TICK_MS = 1000;

export function isSafeFeishuUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function formatCountdownMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error && err.name === 'AbortError'
  ) || (
    typeof err === 'object' && err !== null && 'name' in err && (err as { name?: unknown }).name === 'AbortError'
  );
}

function errorStatusOf(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

function errorMessageOf(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message;
  return fallback;
}

function createEmptySnapshot(botId: string | null, modalOpen: boolean, tabActive: boolean): FeishuSnapshot {
  return {
    botId,
    modalOpen,
    tabActive,
    phase: 'idle',
    binding: null,
    registerSession: null,
    registerOutcome: null,
    registerMessage: '',
    remainingMs: 0,
    starting: false,
    cancelling: false,
    busyAction: null,
    error: '',
    pollError: '',
  };
}

export class FeishuController {
  private readonly api: FeishuApiClient;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private readonly registerPollMs: number;
  private readonly waitingPollMs: number;
  private readonly tickMs: number;
  private readonly fallbackError: () => string;

  private snapshot: FeishuSnapshot = createEmptySnapshot(null, false, false);
  private listeners = new Set<() => void>();
  private botEpoch = 0;
  private pollEpoch = 0;
  private loadAbort: AbortController | null = null;
  private pollAbort: AbortController | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: FeishuControllerOptions = {}) {
    this.api = options.api ?? defaultFeishuApi;
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
    this.registerPollMs = options.registerPollMs ?? DEFAULT_REGISTER_POLL_MS;
    this.waitingPollMs = options.waitingPollMs ?? DEFAULT_WAITING_POLL_MS;
    this.tickMs = options.tickMs ?? DEFAULT_TICK_MS;
    this.fallbackError = options.fallbackError ?? (() => 'Request failed');
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): FeishuSnapshot => this.snapshot;

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private patch(next: Partial<FeishuSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...next };
    this.emit();
  }

  private isCurrentBotEpoch(botId: string, epoch: number): boolean {
    return this.snapshot.modalOpen && this.snapshot.botId === botId && this.botEpoch === epoch;
  }

  private isCurrentPoll(botId: string, botEpoch: number, pollEpoch: number): boolean {
    return (
      this.isCurrentBotEpoch(botId, botEpoch) &&
      this.snapshot.tabActive &&
      this.pollEpoch === pollEpoch
    );
  }

  private stopTimers(): void {
    if (this.pollTimer !== null) {
      this.clearTimer(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.tickTimer !== null) {
      this.clearTimer(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private abortPoll(): void {
    if (this.pollAbort) {
      this.pollAbort.abort();
      this.pollAbort = null;
    }
  }

  private abortLoad(): void {
    if (this.loadAbort) {
      this.loadAbort.abort();
      this.loadAbort = null;
    }
  }

  private cancelSessionBestEffort(botId: string | null, session: FeishuRegisterStart | null): void {
    if (!botId || !session) return;
    void this.api.cancelRegister(botId, session.sessionId).catch(() => {});
  }

  private resetForContext(botId: string | null, modalOpen: boolean, tabActive: boolean): void {
    const prevBotId = this.snapshot.botId;
    const prevSession = this.snapshot.registerSession;
    this.botEpoch += 1;
    this.pollEpoch += 1;
    this.stopTimers();
    this.abortLoad();
    this.abortPoll();
    this.snapshot = createEmptySnapshot(botId, modalOpen, tabActive);
    this.cancelSessionBestEffort(prevBotId, prevSession);
    this.emit();
  }

  sync(next: { botId: string | null; modalOpen: boolean; tabActive: boolean }): void {
    const prev = this.snapshot;
    const botChanged = prev.botId !== next.botId;
    const closed = prev.modalOpen && !next.modalOpen;
    const opened = !prev.modalOpen && next.modalOpen;
    const tabBecameActive = !prev.tabActive && next.tabActive;
    const tabBecameInactive = prev.tabActive && !next.tabActive;

    if (botChanged || closed || opened) {
      this.resetForContext(next.botId, next.modalOpen, next.tabActive);
      if (next.modalOpen && next.tabActive && next.botId) {
        void this.loadState();
      }
      return;
    }

    if (tabBecameInactive) {
      this.pollEpoch += 1;
      this.stopTimers();
      this.abortPoll();
      if (prev.phase === 'loading') {
        this.abortLoad();
        this.patch({ tabActive: false, phase: 'idle' });
      } else {
        this.patch({ tabActive: false });
      }
      return;
    }

    if (tabBecameActive) {
      this.patch({ tabActive: true });
      if (!next.modalOpen || !next.botId) return;
      if (this.snapshot.phase === 'idle') {
        void this.loadState();
        return;
      }
      if (this.snapshot.phase === 'registering' && this.snapshot.registerSession) {
        const remaining = Math.max(0, this.snapshot.registerSession.expiresAt - this.now());
        if (remaining <= 0) {
          this.expireRegisterSession();
        } else {
          this.patch({ remainingMs: remaining });
          this.startCountdownTick();
          this.scheduleRegisterPoll(0);
        }
        return;
      }
      if (this.snapshot.phase === 'binding' && this.snapshot.binding?.status === 'waiting_group') {
        this.scheduleWaitingPoll(0);
      }
    }
  }

  dispose(): void {
    this.resetForContext(null, false, false);
    this.listeners.clear();
  }

  async loadState(): Promise<void> {
    const { botId, modalOpen, tabActive } = this.snapshot;
    if (!botId || !modalOpen || !tabActive) return;

    const reqEpoch = this.botEpoch;
    this.abortLoad();
    this.abortPoll();
    this.stopTimers();
    this.pollEpoch += 1;

    const controller = new AbortController();
    this.loadAbort = controller;
    this.patch({ phase: 'loading', error: '', pollError: '' });

    try {
      const state = await this.api.getState(botId, { signal: controller.signal });
      if (!this.isCurrentBotEpoch(botId, reqEpoch) || controller.signal.aborted) return;
      this.loadAbort = null;
      this.applyState(state);
    } catch (err) {
      if (!this.isCurrentBotEpoch(botId, reqEpoch) || isAbortError(err) || controller.signal.aborted) return;
      this.loadAbort = null;
      this.patch({
        phase: 'load_error',
        error: errorMessageOf(err, this.fallbackError()),
      });
    }
  }

  private applyState(state: FeishuState): void {
    this.stopTimers();
    this.pollEpoch += 1;
    this.abortPoll();

    if (!state.binding) {
      this.patch({
        phase: 'unbound',
        binding: null,
        registerSession: null,
        registerOutcome: null,
        registerMessage: '',
        remainingMs: 0,
        pollError: '',
      });
      return;
    }

    this.patch({
      phase: 'binding',
      binding: state.binding,
      registerSession: null,
      registerOutcome: null,
      registerMessage: '',
      remainingMs: 0,
      pollError: '',
    });

    if (state.binding.status === 'waiting_group' && this.snapshot.tabActive && this.snapshot.modalOpen) {
      this.scheduleWaitingPoll(this.waitingPollMs);
    }
  }

  private expireRegisterSession(): void {
    this.stopTimers();
    this.abortPoll();
    this.pollEpoch += 1;
    this.patch({
      phase: 'register_failed',
      registerSession: null,
      registerOutcome: 'expired',
      registerMessage: '',
      remainingMs: 0,
    });
  }

  private startCountdownTick(): void {
    if (this.tickTimer !== null) {
      this.clearTimer(this.tickTimer);
      this.tickTimer = null;
    }
    const tick = () => {
      this.tickTimer = null;
      const { modalOpen, tabActive, phase, registerSession } = this.snapshot;
      if (!modalOpen || !tabActive || phase !== 'registering' || !registerSession) return;
      const remaining = Math.max(0, registerSession.expiresAt - this.now());
      if (remaining <= 0) {
        this.expireRegisterSession();
        return;
      }
      this.patch({ remainingMs: remaining });
      this.tickTimer = this.setTimer(tick, this.tickMs);
    };
    this.tickTimer = this.setTimer(tick, this.tickMs);
  }

  private scheduleRegisterPoll(delayMs: number): void {
    if (this.pollTimer !== null) {
      this.clearTimer(this.pollTimer);
      this.pollTimer = null;
    }
    const reqBotId = this.snapshot.botId;
    const reqBotEpoch = this.botEpoch;
    const reqPollEpoch = this.pollEpoch;
    if (!reqBotId || !this.snapshot.modalOpen || !this.snapshot.tabActive) return;

    this.pollTimer = this.setTimer(() => {
      this.pollTimer = null;
      void this.pollRegisterOnce(reqBotId, reqBotEpoch, reqPollEpoch);
    }, delayMs);
  }

  private async pollRegisterOnce(
    reqBotId: string,
    reqBotEpoch: number,
    reqPollEpoch: number,
  ): Promise<void> {
    if (!this.isCurrentPoll(reqBotId, reqBotEpoch, reqPollEpoch)) return;
    const session = this.snapshot.registerSession;
    if (this.snapshot.phase !== 'registering' || !session) return;
    if (this.now() >= session.expiresAt) {
      this.expireRegisterSession();
      return;
    }

    this.abortPoll();
    const controller = new AbortController();
    this.pollAbort = controller;

    try {
      const status = await this.api.getRegisterStatus(reqBotId, session.sessionId, {
        signal: controller.signal,
      });
      if (!this.isCurrentPoll(reqBotId, reqBotEpoch, reqPollEpoch) || controller.signal.aborted) return;
      if (this.snapshot.registerSession?.sessionId !== session.sessionId) return;
      this.pollAbort = null;

      if (status.status === 'pending') {
        const remaining = Math.max(0, session.expiresAt - this.now());
        if (remaining <= 0) {
          this.expireRegisterSession();
          return;
        }
        this.patch({ remainingMs: remaining });
        this.scheduleRegisterPoll(this.registerPollMs);
        return;
      }

      if (status.status === 'success') {
        this.stopTimers();
        this.patch({
          registerSession: null,
          registerOutcome: null,
          registerMessage: '',
          remainingMs: 0,
        });
        await this.loadState();
        return;
      }

      this.stopTimers();
      this.patch({
        phase: 'register_failed',
        registerSession: null,
        registerOutcome: status.status,
        registerMessage: status.message ?? '',
        remainingMs: 0,
      });
    } catch (err) {
      if (
        !this.isCurrentPoll(reqBotId, reqBotEpoch, reqPollEpoch) ||
        isAbortError(err) ||
        controller.signal.aborted
      ) {
        return;
      }
      if (this.snapshot.registerSession?.sessionId !== session.sessionId) return;
      this.pollAbort = null;
      this.stopTimers();
      this.patch({
        phase: 'register_failed',
        registerSession: null,
        registerOutcome: 'error',
        registerMessage: errorMessageOf(err, this.fallbackError()),
        remainingMs: 0,
      });
    }
  }

  private scheduleWaitingPoll(delayMs: number): void {
    if (this.pollTimer !== null) {
      this.clearTimer(this.pollTimer);
      this.pollTimer = null;
    }
    const reqBotId = this.snapshot.botId;
    const reqBotEpoch = this.botEpoch;
    const reqPollEpoch = this.pollEpoch;
    if (!reqBotId || !this.snapshot.modalOpen || !this.snapshot.tabActive) return;

    this.pollTimer = this.setTimer(() => {
      this.pollTimer = null;
      void this.pollWaitingOnce(reqBotId, reqBotEpoch, reqPollEpoch);
    }, delayMs);
  }

  private async pollWaitingOnce(
    reqBotId: string,
    reqBotEpoch: number,
    reqPollEpoch: number,
  ): Promise<void> {
    if (!this.isCurrentPoll(reqBotId, reqBotEpoch, reqPollEpoch)) return;
    if (this.snapshot.phase !== 'binding' || this.snapshot.binding?.status !== 'waiting_group') return;

    this.abortPoll();
    const controller = new AbortController();
    this.pollAbort = controller;

    try {
      const state = await this.api.getState(reqBotId, { signal: controller.signal });
      if (!this.isCurrentPoll(reqBotId, reqBotEpoch, reqPollEpoch) || controller.signal.aborted) return;
      this.pollAbort = null;
      this.applyState(state);
    } catch (err) {
      if (
        !this.isCurrentPoll(reqBotId, reqBotEpoch, reqPollEpoch) ||
        isAbortError(err) ||
        controller.signal.aborted
      ) {
        return;
      }
      this.pollAbort = null;
      this.patch({ pollError: errorMessageOf(err, this.fallbackError()) });
      const status = errorStatusOf(err);
      if (status !== 401 && status !== 403 && status !== 404) {
        this.scheduleWaitingPoll(this.waitingPollMs);
      }
    }
  }

  async startRegister(): Promise<void> {
    const reqBotId = this.snapshot.botId;
    if (!reqBotId || !this.snapshot.modalOpen || this.snapshot.starting) return;
    const reqBotEpoch = this.botEpoch;

    this.stopTimers();
    this.abortPoll();
    this.pollEpoch += 1;
    this.patch({
      starting: true,
      error: '',
      pollError: '',
      registerOutcome: null,
      registerMessage: '',
    });

    try {
      const session = await this.api.startRegister(reqBotId);
      if (!this.isCurrentBotEpoch(reqBotId, reqBotEpoch)) {
        // Closed modal or switched Bot before start resolved: cancel immediately so it is never orphaned.
        this.cancelSessionBestEffort(reqBotId, session);
        return;
      }
      const remaining = Math.max(0, session.expiresAt - this.now());
      if (remaining <= 0) {
        this.patch({
          starting: false,
          phase: 'register_failed',
          registerSession: null,
          registerOutcome: 'expired',
          registerMessage: '',
          remainingMs: 0,
        });
        return;
      }
      this.patch({
        starting: false,
        phase: 'registering',
        registerSession: session,
        registerOutcome: null,
        registerMessage: '',
        remainingMs: remaining,
      });
      if (this.snapshot.tabActive) {
        this.startCountdownTick();
        this.scheduleRegisterPoll(this.registerPollMs);
      }
    } catch (err) {
      if (!this.isCurrentBotEpoch(reqBotId, reqBotEpoch) || isAbortError(err)) return;
      this.patch({
        starting: false,
        phase: 'register_failed',
        registerSession: null,
        registerOutcome: 'error',
        registerMessage: errorMessageOf(err, this.fallbackError()),
        remainingMs: 0,
      });
    }
  }

  async cancelRegister(): Promise<void> {
    const reqBotId = this.snapshot.botId;
    const session = this.snapshot.registerSession;
    const reqBotEpoch = this.botEpoch;

    this.stopTimers();
    this.abortPoll();
    this.pollEpoch += 1;

    if (!reqBotId || !session) {
      this.patch({
        phase: 'unbound',
        registerSession: null,
        registerOutcome: null,
        registerMessage: '',
        remainingMs: 0,
        cancelling: false,
      });
      return;
    }

    this.patch({ cancelling: true, error: '' });
    try {
      await this.api.cancelRegister(reqBotId, session.sessionId);
      if (!this.isCurrentBotEpoch(reqBotId, reqBotEpoch)) return;
      this.patch({
        phase: 'unbound',
        registerSession: null,
        registerOutcome: null,
        registerMessage: '',
        remainingMs: 0,
        cancelling: false,
      });
    } catch (err) {
      if (!this.isCurrentBotEpoch(reqBotId, reqBotEpoch)) return;
      this.patch({
        phase: 'unbound',
        registerSession: null,
        registerOutcome: null,
        registerMessage: '',
        remainingMs: 0,
        cancelling: false,
        error: errorMessageOf(err, this.fallbackError()),
      });
    }
  }

  async confirmCandidate(messageId: string): Promise<void> {
    const reqBotId = this.snapshot.botId;
    if (!reqBotId || !this.snapshot.modalOpen || this.snapshot.busyAction) return;
    const candidate = this.snapshot.binding?.candidates.find((item) => item.messageId === messageId);
    if (candidate?.refusal) return;
    const reqBotEpoch = this.botEpoch;

    this.patch({ busyAction: `confirm:${messageId}`, error: '' });
    try {
      const state = await this.api.confirmCandidate(reqBotId, messageId);
      if (!this.isCurrentBotEpoch(reqBotId, reqBotEpoch)) return;
      this.patch({ busyAction: null });
      this.applyState(state);
    } catch (err) {
      if (!this.isCurrentBotEpoch(reqBotId, reqBotEpoch)) return;
      this.patch({ busyAction: null, error: errorMessageOf(err, this.fallbackError()) });
    }
  }

  async rejectCandidate(messageId: string): Promise<void> {
    const reqBotId = this.snapshot.botId;
    if (!reqBotId || !this.snapshot.modalOpen || this.snapshot.busyAction) return;
    const reqBotEpoch = this.botEpoch;

    this.patch({ busyAction: `reject:${messageId}`, error: '' });
    try {
      const state = await this.api.rejectCandidate(reqBotId, messageId);
      if (!this.isCurrentBotEpoch(reqBotId, reqBotEpoch)) return;
      this.patch({ busyAction: null });
      this.applyState(state);
    } catch (err) {
      if (!this.isCurrentBotEpoch(reqBotId, reqBotEpoch)) return;
      this.patch({ busyAction: null, error: errorMessageOf(err, this.fallbackError()) });
    }
  }

  async rebind(changeOwner: boolean): Promise<void> {
    const reqBotId = this.snapshot.botId;
    if (!reqBotId || !this.snapshot.modalOpen || this.snapshot.busyAction) return;
    const reqBotEpoch = this.botEpoch;

    this.patch({ busyAction: changeOwner ? 'rebind_owner' : 'rebind_group', error: '' });
    try {
      const state = await this.api.rebind(reqBotId, changeOwner);
      if (!this.isCurrentBotEpoch(reqBotId, reqBotEpoch)) return;
      this.patch({ busyAction: null });
      this.applyState(state);
    } catch (err) {
      if (!this.isCurrentBotEpoch(reqBotId, reqBotEpoch)) return;
      const msg = errorMessageOf(err, this.fallbackError());
      this.patch({ busyAction: null, error: msg });
      throw err;
    }
  }

  async enable(): Promise<void> {
    const reqBotId = this.snapshot.botId;
    if (!reqBotId || !this.snapshot.modalOpen || this.snapshot.busyAction) return;
    const reqBotEpoch = this.botEpoch;

    this.patch({ busyAction: 'enable', error: '' });
    try {
      const state = await this.api.enable(reqBotId);
      if (!this.isCurrentBotEpoch(reqBotId, reqBotEpoch)) return;
      this.patch({ busyAction: null });
      this.applyState(state);
    } catch (err) {
      if (!this.isCurrentBotEpoch(reqBotId, reqBotEpoch)) return;
      this.patch({ busyAction: null, error: errorMessageOf(err, this.fallbackError()) });
    }
  }

  async unbind(): Promise<void> {
    const reqBotId = this.snapshot.botId;
    if (!reqBotId || !this.snapshot.modalOpen || this.snapshot.busyAction) return;
    const reqBotEpoch = this.botEpoch;

    this.patch({ busyAction: 'unbind', error: '' });
    try {
      await this.api.unbind(reqBotId);
      if (!this.isCurrentBotEpoch(reqBotId, reqBotEpoch)) return;
      this.stopTimers();
      this.pollEpoch += 1;
      this.abortPoll();
      this.patch({
        busyAction: null,
        phase: 'unbound',
        binding: null,
        registerSession: null,
        registerOutcome: null,
        registerMessage: '',
        remainingMs: 0,
        pollError: '',
      });
    } catch (err) {
      if (!this.isCurrentBotEpoch(reqBotId, reqBotEpoch)) return;
      const msg = errorMessageOf(err, this.fallbackError());
      this.patch({ busyAction: null, error: msg });
      throw err;
    }
  }
}

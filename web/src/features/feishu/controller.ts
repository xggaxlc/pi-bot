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

type VisibilityDoc = {
  readonly visibilityState?: string;
  addEventListener: (type: string, fn: () => void) => void;
  removeEventListener: (type: string, fn: () => void) => void;
};

export interface FeishuControllerOptions {
  api?: FeishuApiClient;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  doc?: VisibilityDoc;
  registerPollMs?: number;
  waitingPollMs?: number;
  tickMs?: number;
  registerExpiryGraceMs?: number;
  loadFailedError?: () => string;
  actionFailedError?: () => string;
  pollFailedError?: () => string;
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

const CLEAR_REGISTER = {
  registerSession: null,
  registerOutcome: null,
  remainingMs: 0,
} as const;
const CLEAR_POLL = { pollError: '', pollStopped: false } as const;
const CLEAR_ERRORS = { error: '', ...CLEAR_POLL } as const;
const DEFAULT_REGISTER_EXPIRY_GRACE_MS = 60_000;

export function formatCountdownMs(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = String(Math.floor(total / 60)).padStart(2, '0');
  const seconds = String(total % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}

function shouldPollState(binding: FeishuBindingView | null): boolean {
  return binding !== null && (binding.status === 'waiting_group' || binding.connection === 'connecting');
}

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && (err as { name?: unknown }).name === 'AbortError';
}

function errorStatusOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null || !('status' in err)) {
    return undefined;
  }
  const status = (err as { status?: unknown }).status;
  return typeof status === 'number' ? status : undefined;
}

function emptySnapshot(botId: string | null, modalOpen: boolean, tabActive: boolean): FeishuSnapshot {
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

export class FeishuController {
  private readonly api: FeishuApiClient;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private readonly doc?: VisibilityDoc;
  private readonly opts: {
    registerPollMs: number;
    waitingPollMs: number;
    tickMs: number;
    registerExpiryGraceMs: number;
    loadFailedError: () => string;
    actionFailedError: () => string;
    pollFailedError: () => string;
  };
  private snapshot: FeishuSnapshot = emptySnapshot(null, false, false);
  private listeners = new Set<() => void>();
  private botEpoch = 0;
  private pollEpoch = 0;
  private loadAbort: AbortController | null = null;
  private pollAbort: AbortController | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setTimeout> | null = null;
  private registerDeadlineMs: number | null = null;
  private cancelledSessionIds = new Set<string>();
  private visibilityBound = false;

  constructor(options: FeishuControllerOptions = {}) {
    this.api = options.api ?? defaultFeishuApi;
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
    this.doc =
      options.doc ??
      (typeof document !== 'undefined' && typeof document.addEventListener === 'function'
        ? document
        : undefined);
    this.opts = {
      registerPollMs: options.registerPollMs ?? 2000,
      waitingPollMs: options.waitingPollMs ?? 2500,
      tickMs: options.tickMs ?? 1000,
      registerExpiryGraceMs: options.registerExpiryGraceMs ?? DEFAULT_REGISTER_EXPIRY_GRACE_MS,
      loadFailedError: options.loadFailedError ?? (() => 'Failed to load Feishu status. Please try again.'),
      actionFailedError: options.actionFailedError ?? (() => 'Operation failed. Please try again.'),
      pollFailedError: options.pollFailedError ?? (() => 'Auto-refresh failed. Please try again.'),
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): FeishuSnapshot => this.snapshot;

  clearError(): void {
    if (this.snapshot.error) {
      this.patch({ error: '' });
    }
  }

  private patch(next: Partial<FeishuSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...next };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private isVisible = (): boolean =>
    this.doc?.visibilityState === undefined || this.doc.visibilityState === 'visible';

  private isCurrentBot = (botId: string, epoch: number): boolean =>
    this.snapshot.modalOpen && this.snapshot.botId === botId && this.botEpoch === epoch;

  private isCurrentPoll = (botId: string, botEpoch: number, pollEpoch: number): boolean =>
    this.isCurrentBot(botId, botEpoch) && this.snapshot.tabActive && this.pollEpoch === pollEpoch;

  private abortLoad(): void {
    this.loadAbort?.abort();
    this.loadAbort = null;
  }

  private stopPolling(): void {
    this.pollEpoch += 1;
    if (this.pollTimer !== null) {
      this.clearTimer(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.tickTimer !== null) {
      this.clearTimer(this.tickTimer);
      this.tickTimer = null;
    }
    this.pollAbort?.abort();
    this.pollAbort = null;
  }

  private readonly handleVisibility = (): void => {
    if (!this.snapshot.modalOpen || !this.snapshot.tabActive || !this.snapshot.botId) {
      return;
    }
    if (!this.isVisible()) {
      this.stopPolling();
      return;
    }
    if (this.pollTimer !== null || this.pollAbort !== null) {
      return;
    }
    this.resumePolling(0);
  };

  private setVisibilityBound(bound: boolean): void {
    if (!this.doc || this.visibilityBound === bound) {
      return;
    }
    if (bound) {
      this.doc.addEventListener('visibilitychange', this.handleVisibility);
    } else {
      this.doc.removeEventListener('visibilitychange', this.handleVisibility);
    }
    this.visibilityBound = bound;
  }

  private reset(botId: string | null, modalOpen: boolean, tabActive: boolean): void {
    this.botEpoch += 1;
    this.stopPolling();
    this.abortLoad();
    this.registerDeadlineMs = null;
    this.cancelledSessionIds.clear();
    this.setVisibilityBound(false);
    this.snapshot = emptySnapshot(botId, modalOpen, tabActive);
    for (const listener of this.listeners) {
      listener();
    }
  }

  private resumePolling(delayMs: number): void {
    const { phase, registerSession, binding, pollStopped, cancelling } = this.snapshot;
    if (!this.isVisible() || cancelling || this.loadAbort !== null) {
      return;
    }
    if (phase === 'registering' && registerSession && !pollStopped) {
      const remaining = Math.max(0, registerSession.expiresAt - this.now());
      this.patch({ remainingMs: remaining });
      if (remaining > 0) {
        this.startCountdown();
      }
      this.schedulePoll(delayMs);
    } else if (phase === 'binding' && shouldPollState(binding) && !pollStopped) {
      this.schedulePoll(delayMs);
    }
  }

  sync(next: { botId: string | null; modalOpen: boolean; tabActive: boolean }): void {
    const prev = this.snapshot;
    if (prev.botId !== next.botId || prev.modalOpen !== next.modalOpen) {
      this.reset(next.botId, next.modalOpen, next.tabActive);
      if (next.modalOpen && next.tabActive && next.botId) {
        this.setVisibilityBound(true);
        void this.loadState();
      }
      return;
    }
    if (prev.tabActive === next.tabActive) {
      return;
    }
    this.patch({ tabActive: next.tabActive });
    if (!next.tabActive) {
      this.stopPolling();
      this.setVisibilityBound(false);
      return;
    }
    this.setVisibilityBound(true);
    if (this.snapshot.cancelling) {
      return;
    }
    if (this.snapshot.phase === 'registering' && this.snapshot.registerSession) {
      this.resumePolling(0);
    } else {
      void this.loadState(this.snapshot.phase === 'binding');
    }
  }

  dispose(): void {
    this.reset(null, false, false);
    this.listeners.clear();
  }

  async loadState(silent = false): Promise<void> {
    const { botId, modalOpen, tabActive } = this.snapshot;
    if (!botId || !modalOpen || !tabActive) {
      return;
    }
    const epoch = this.botEpoch;
    this.abortLoad();
    this.stopPolling();
    const abort = new AbortController();
    this.loadAbort = abort;
    this.patch(silent ? CLEAR_ERRORS : { phase: 'loading', ...CLEAR_ERRORS });
    try {
      const state = await this.api.getState(botId, { signal: abort.signal });
      if (!this.isCurrentBot(botId, epoch) || abort.signal.aborted) {
        return;
      }
      this.loadAbort = null;
      this.applyState(state);
    } catch (err) {
      if (!this.isCurrentBot(botId, epoch) || isAbortError(err) || abort.signal.aborted) {
        return;
      }
      this.loadAbort = null;
      if (silent && this.snapshot.binding) {
        this.patch({ pollError: this.opts.pollFailedError(), pollStopped: true });
      } else {
        this.patch({ phase: 'load_error', error: this.opts.loadFailedError() });
      }
    }
  }

  private enterRegistering(session: FeishuRegisterStart): void {
    const startedAt = this.now();
    const remaining = Math.max(0, session.expiresAt - startedAt);
    this.registerDeadlineMs = Math.max(session.expiresAt, startedAt) + this.opts.registerExpiryGraceMs;
    this.patch({
      starting: false,
      phase: 'registering',
      binding: null,
      registerSession: session,
      registerOutcome: null,
      remainingMs: remaining,
      ...CLEAR_POLL,
    });
    if (this.snapshot.modalOpen && this.snapshot.tabActive && this.isVisible()) {
      if (remaining > 0) {
        this.startCountdown();
      }
      this.schedulePoll(this.opts.registerPollMs);
    }
  }

  private applyState(state: FeishuState): void {
    this.stopPolling();
    this.abortLoad();
    if (state.binding) {
      this.registerDeadlineMs = null;
      this.patch({
        phase: 'binding',
        binding: state.binding,
        ...CLEAR_REGISTER,
        ...CLEAR_POLL,
      });
      if (shouldPollState(state.binding) && this.snapshot.modalOpen && this.snapshot.tabActive && this.isVisible()) {
        this.schedulePoll(this.opts.waitingPollMs);
      }
      return;
    }
    const incoming = state.registerSession;
    const suppressed =
      incoming !== undefined &&
      incoming !== null &&
      (this.cancelledSessionIds.has(incoming.sessionId) ||
        (this.snapshot.cancelling && this.snapshot.registerSession?.sessionId === incoming.sessionId));
    if (incoming && !suppressed) {
      this.enterRegistering(incoming);
      return;
    }
    this.registerDeadlineMs = null;
    this.patch({
      phase: 'unbound',
      binding: null,
      ...CLEAR_REGISTER,
      ...CLEAR_POLL,
    });
  }

  private async reconcileRegisterFailure(
    botId: string,
    botEpoch: number,
    sessionId: string,
    outcome: FeishuRegisterOutcome,
  ): Promise<void> {
    if (!this.isCurrentBot(botId, botEpoch)) {
      return;
    }
    if (this.snapshot.registerSession?.sessionId !== sessionId) {
      return;
    }
    this.stopPolling();
    this.abortLoad();
    const abort = new AbortController();
    this.loadAbort = abort;
    try {
      const state = await this.api.getState(botId, { signal: abort.signal });
      if (!this.isCurrentBot(botId, botEpoch) || abort.signal.aborted) {
        return;
      }
      this.loadAbort = null;
      if (state.binding) {
        this.applyState(state);
        return;
      }
      this.registerDeadlineMs = null;
      this.patch({
        phase: 'register_failed',
        binding: null,
        ...CLEAR_REGISTER,
        registerOutcome: outcome,
        ...CLEAR_POLL,
      });
    } catch (err) {
      if (!this.isCurrentBot(botId, botEpoch) || isAbortError(err) || abort.signal.aborted) {
        return;
      }
      this.loadAbort = null;
      this.registerDeadlineMs = null;
      this.patch({
        phase: 'load_error',
        ...CLEAR_REGISTER,
        ...CLEAR_POLL,
        error: this.opts.loadFailedError(),
      });
    }
  }

  private startCountdown(): void {
    if (this.tickTimer !== null) {
      this.clearTimer(this.tickTimer);
    }
    const tick = () => {
      this.tickTimer = null;
      const { modalOpen, tabActive, phase, registerSession } = this.snapshot;
      if (!modalOpen || !tabActive || phase !== 'registering' || !registerSession || !this.isVisible()) {
        return;
      }
      const remaining = Math.max(0, registerSession.expiresAt - this.now());
      this.patch({ remainingMs: remaining });
      if (remaining > 0) {
        this.tickTimer = this.setTimer(tick, this.opts.tickMs);
      } else {
        // Countdown is display-only: re-check the server when reaching zero.
        this.schedulePoll(0);
      }
    };
    this.tickTimer = this.setTimer(tick, this.opts.tickMs);
  }

  private schedulePoll(delayMs: number): void {
    if (this.pollTimer !== null) {
      this.clearTimer(this.pollTimer);
      this.pollTimer = null;
    }
    const { botId, modalOpen, tabActive } = this.snapshot;
    if (!botId || !modalOpen || !tabActive || !this.isVisible()) {
      return;
    }
    const reqBotEpoch = this.botEpoch;
    const reqPollEpoch = this.pollEpoch;
    this.pollTimer = this.setTimer(() => {
      this.pollTimer = null;
      void this.pollOnce(botId, reqBotEpoch, reqPollEpoch);
    }, delayMs);
  }

  private async pollOnce(botId: string, botEpoch: number, pollEpoch: number): Promise<void> {
    if (!this.isCurrentPoll(botId, botEpoch, pollEpoch) || !this.isVisible()) {
      return;
    }
    const { phase, registerSession, binding } = this.snapshot;
    const isReg = phase === 'registering' && registerSession !== null;
    if (!isReg && (phase !== 'binding' || !shouldPollState(binding))) {
      return;
    }
    this.pollAbort?.abort();
    const abort = new AbortController();
    this.pollAbort = abort;

    try {
      if (isReg && registerSession) {
        const res = await this.api.getRegisterStatus(botId, registerSession.sessionId, { signal: abort.signal });
        if (
          !this.isCurrentPoll(botId, botEpoch, pollEpoch) ||
          abort.signal.aborted ||
          this.snapshot.registerSession?.sessionId !== registerSession.sessionId
        ) {
          return;
        }
        this.pollAbort = null;
        if (res.status === 'pending') {
          if (this.registerDeadlineMs !== null && this.now() >= this.registerDeadlineMs) {
            await this.reconcileRegisterFailure(botId, botEpoch, registerSession.sessionId, 'expired');
            return;
          }
          this.patch({
            remainingMs: Math.max(0, registerSession.expiresAt - this.now()),
            ...CLEAR_POLL,
          });
          this.schedulePoll(this.opts.registerPollMs);
        } else if (res.status === 'success') {
          this.stopPolling();
          this.registerDeadlineMs = null;
          this.patch({ ...CLEAR_REGISTER, ...CLEAR_POLL });
          await this.loadState();
        } else if (res.status === 'expired' || res.status === 'error') {
          await this.reconcileRegisterFailure(botId, botEpoch, registerSession.sessionId, res.status);
        } else {
          this.stopPolling();
          this.registerDeadlineMs = null;
          this.patch({
            phase: 'register_failed',
            ...CLEAR_REGISTER,
            registerOutcome: res.status,
            ...CLEAR_POLL,
          });
        }
      } else {
        const state = await this.api.getState(botId, { signal: abort.signal });
        if (!this.isCurrentPoll(botId, botEpoch, pollEpoch) || abort.signal.aborted) {
          return;
        }
        this.pollAbort = null;
        this.applyState(state);
      }
    } catch (err) {
      if (!this.isCurrentPoll(botId, botEpoch, pollEpoch) || isAbortError(err) || abort.signal.aborted) {
        return;
      }
      if (isReg && this.snapshot.registerSession?.sessionId !== registerSession?.sessionId) {
        return;
      }
      this.pollAbort = null;
      const status = errorStatusOf(err);
      if (isReg && registerSession && (status === 400 || status === 404)) {
        await this.reconcileRegisterFailure(
          botId,
          botEpoch,
          registerSession.sessionId,
          status === 404 ? 'expired' : 'error',
        );
      } else if (isReg && status === 403) {
        this.stopPolling();
        this.patch({ pollError: this.opts.pollFailedError(), pollStopped: true });
      } else if (!isReg && (status === 400 || status === 401 || status === 403 || status === 404)) {
        this.patch({ pollError: this.opts.pollFailedError(), pollStopped: true });
      } else {
        this.patch({ pollError: this.opts.pollFailedError() });
        this.schedulePoll(isReg ? this.opts.registerPollMs : this.opts.waitingPollMs);
      }
    }
  }

  retryPoll(): void {
    if (!this.snapshot.botId || !this.snapshot.modalOpen || !this.snapshot.tabActive || !this.isVisible()) {
      return;
    }
    if (this.snapshot.phase === 'binding' && this.snapshot.binding) {
      void this.loadState(true);
      return;
    }
    this.patch(CLEAR_POLL);
    if (this.snapshot.phase === 'registering' && this.snapshot.registerSession) {
      const remaining = Math.max(0, this.snapshot.registerSession.expiresAt - this.now());
      this.patch({ remainingMs: remaining });
      if (remaining > 0) {
        this.startCountdown();
      }
    }
    this.schedulePoll(0);
  }

  async startRegister(): Promise<void> {
    const botId = this.snapshot.botId;
    if (!botId || !this.snapshot.modalOpen || this.snapshot.starting) {
      return;
    }
    const epoch = this.botEpoch;
    this.stopPolling();
    this.patch({ starting: true, ...CLEAR_ERRORS, registerOutcome: null });
    try {
      const session = await this.api.startRegister(botId);
      if (!this.isCurrentBot(botId, epoch)) {
        return;
      }
      this.abortLoad();
      this.cancelledSessionIds.delete(session.sessionId);
      this.enterRegistering(session);
    } catch (err) {
      if (!this.isCurrentBot(botId, epoch) || isAbortError(err)) {
        return;
      }
      this.registerDeadlineMs = null;
      if (errorStatusOf(err) === 409) {
        this.patch({ starting: false, ...CLEAR_REGISTER, ...CLEAR_POLL });
        await this.loadState();
        return;
      }
      this.patch({
        starting: false,
        phase: 'register_failed',
        ...CLEAR_REGISTER,
        registerOutcome: 'error',
      });
    }
  }

  async cancelRegister(): Promise<void> {
    if (this.snapshot.cancelling) {
      return;
    }
    const { botId, registerSession: session } = this.snapshot;
    const epoch = this.botEpoch;
    this.stopPolling();
    this.abortLoad();
    this.registerDeadlineMs = null;
    if (!botId || !session) {
      this.patch({ phase: 'unbound', ...CLEAR_REGISTER, cancelling: false, ...CLEAR_POLL });
      return;
    }
    this.patch({ cancelling: true, error: '' });
    let cancelFailed = false;
    let cancelStatus: number | undefined;
    try {
      await this.api.cancelRegister(botId, session.sessionId);
    } catch (err) {
      cancelFailed = true;
      cancelStatus = errorStatusOf(err);
    }
    if (!this.isCurrentBot(botId, epoch)) {
      return;
    }
    if (!cancelFailed || cancelStatus === 404 || cancelStatus === 409) {
      this.cancelledSessionIds.add(session.sessionId);
    }
    this.patch({ cancelling: false, ...CLEAR_REGISTER, ...CLEAR_POLL });
    await this.loadState();
    if (
      this.isCurrentBot(botId, epoch) &&
      cancelFailed &&
      !this.snapshot.binding &&
      cancelStatus !== 404 &&
      cancelStatus !== 409 &&
      (this.snapshot.phase === 'unbound' || this.snapshot.phase === 'registering')
    ) {
      this.patch({ error: this.opts.actionFailedError() });
    }
  }

  private async runAction<T>(
    busyKey: string,
    call: (botId: string) => Promise<T>,
    onSuccess: (result: T) => void,
    rethrow = false,
  ): Promise<void> {
    const botId = this.snapshot.botId;
    if (!botId || !this.snapshot.modalOpen || this.snapshot.busyAction) {
      return;
    }
    const epoch = this.botEpoch;
    this.patch({ busyAction: busyKey, error: '' });
    try {
      const result = await call(botId);
      if (!this.isCurrentBot(botId, epoch)) {
        return;
      }
      this.patch({ busyAction: null });
      onSuccess(result);
    } catch (err) {
      if (!this.isCurrentBot(botId, epoch)) {
        return;
      }
      this.patch({ busyAction: null, error: this.opts.actionFailedError() });
      if (rethrow) {
        throw err;
      }
    }
  }

  confirmCandidate(messageId: string): Promise<void> {
    if (this.snapshot.binding?.candidates.find((c) => c.messageId === messageId)?.refusal) {
      return Promise.resolve();
    }
    return this.runAction(
      `confirm:${messageId}`,
      (id) => this.api.confirmCandidate(id, messageId),
      (state) => this.applyState(state),
    );
  }

  rejectCandidate(messageId: string): Promise<void> {
    return this.runAction(
      `reject:${messageId}`,
      (id) => this.api.rejectCandidate(id, messageId),
      (state) => this.applyState(state),
    );
  }

  rebind(changeOwner: boolean): Promise<void> {
    return this.runAction(
      changeOwner ? 'rebind_owner' : 'rebind_group',
      (id) => this.api.rebind(id, changeOwner),
      (state) => this.applyState(state),
      true,
    );
  }

  enable(): Promise<void> {
    return this.runAction(
      'enable',
      (id) => this.api.enable(id),
      (state) => this.applyState(state),
    );
  }

  unbind(): Promise<void> {
    return this.runAction(
      'unbind',
      (id) => this.api.unbind(id),
      () => {
        this.stopPolling();
        this.abortLoad();
        this.registerDeadlineMs = null;
        this.patch({ phase: 'unbound', binding: null, ...CLEAR_REGISTER, ...CLEAR_POLL });
      },
      true,
    );
  }
}

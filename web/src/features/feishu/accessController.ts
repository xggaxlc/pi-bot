import * as feishuApi from '../../lib/api/feishu';
import type { FeishuAccessMode, FeishuAccessUpdate, FeishuState } from '../../types';

export interface FeishuAccessApi {
  save: (botId: string, access: FeishuAccessUpdate) => Promise<FeishuState>;
}

export interface FeishuAccessControllerOptions {
  api?: FeishuAccessApi;
  /** Hands the state the server returned to `FeishuController.acceptState`, which ignores it for another bot. */
  onSaved: (botId: string, state: FeishuState) => void;
  fallbackError?: () => string;
}

export interface FeishuAccessSnapshot {
  botId: string | null;
  active: boolean;
  /** Last known server mode; `null` while unbound or waiting for a group. */
  mode: FeishuAccessMode | null;
  saving: boolean;
  confirmOpen: boolean;
  error: string;
}

export const defaultFeishuAccessApi: FeishuAccessApi = {
  save: feishuApi.setFeishuAccess,
};

function modeFromState(state: FeishuState): FeishuAccessMode | null {
  const binding = state.binding;
  if (!binding || binding.status === 'waiting_group') return null;
  return binding.accessMode ?? 'owner';
}

function errorMessageOf(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
  }
  return fallback;
}

/** Manages the "allow all group members to @mention" switch, its enable confirmation, and stale-response guards. */
export class FeishuAccessController {
  readonly api: FeishuAccessApi;
  private readonly fallbackError: () => string;
  private readonly listeners = new Set<() => void>();
  private epoch = 0;
  private snapshot: FeishuAccessSnapshot = {
    botId: null,
    active: false,
    mode: null,
    saving: false,
    confirmOpen: false,
    error: '',
  };

  constructor(readonly options: FeishuAccessControllerOptions) {
    this.api = options.api ?? defaultFeishuAccessApi;
    this.fallbackError = options.fallbackError ?? (() => '保存失败，请稍后重试。');
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): FeishuAccessSnapshot => this.snapshot;

  private patch(next: Partial<FeishuAccessSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...next };
    for (const listener of this.listeners) {
      listener();
    }
  }

  sync(next: { botId: string | null; active: boolean; mode: FeishuAccessMode | null }): void {
    const prev = this.snapshot;
    if (prev.botId !== next.botId || !next.active) {
      if (
        prev.botId === next.botId &&
        prev.active === next.active &&
        prev.mode === next.mode &&
        !prev.saving &&
        !prev.confirmOpen &&
        prev.error === ''
      ) {
        return;
      }
      this.epoch += 1;
      this.patch({
        botId: next.botId,
        active: next.active,
        mode: next.mode,
        saving: false,
        confirmOpen: false,
        error: '',
      });
      return;
    }
    if (prev.active === next.active && prev.mode === next.mode) return;
    if (next.mode === null) {
      this.epoch += 1;
      this.patch({ active: true, mode: null, saving: false, confirmOpen: false, error: '' });
      return;
    }
    this.patch({ active: true, mode: next.mode });
  }

  requestToggle(nextChecked: boolean): void {
    const { active, botId, mode, saving } = this.snapshot;
    if (!active || !botId || mode === null || saving) return;
    if (nextChecked) {
      if (mode === 'everyone') return;
      this.patch({ confirmOpen: true, error: '' });
      return;
    }
    if (mode === 'owner') return;
    void this.save('owner');
  }

  cancelConfirm(): void {
    if (this.snapshot.saving || !this.snapshot.confirmOpen) return;
    this.patch({ confirmOpen: false });
  }

  confirmEnable(): Promise<void> {
    if (!this.snapshot.active || !this.snapshot.botId || this.snapshot.saving || !this.snapshot.confirmOpen) {
      return Promise.resolve();
    }
    return this.save('everyone');
  }

  async save(mode: FeishuAccessMode): Promise<void> {
    const { botId, active, saving } = this.snapshot;
    if (!botId || !active || saving) return;
    const epoch = this.epoch;
    this.patch({ saving: true, error: '' });
    try {
      const state = await this.api.save(botId, { mode });
      if (this.epoch !== epoch || this.snapshot.botId !== botId || !this.snapshot.active) return;
      this.patch({
        saving: false,
        confirmOpen: false,
        mode: modeFromState(state),
        error: '',
      });
      this.options.onSaved(botId, state);
    } catch (err) {
      if (this.epoch !== epoch || this.snapshot.botId !== botId || !this.snapshot.active) return;
      this.patch({
        saving: false,
        confirmOpen: false,
        error: errorMessageOf(err, this.fallbackError()),
      });
    }
  }

  dispose(): void {
    this.epoch += 1;
    this.listeners.clear();
  }
}

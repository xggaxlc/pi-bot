import path from 'node:path';
import type { Harness } from '@earendil-works/pi-durable';
import { PATHS } from '../../config.js';
import { EXTENSION_ID_RE } from '../../domain/plugin-scope.js';
import { listTrash, trashRoot } from '../../domain/trash.js';
import { createLogger } from '../../log.js';
import { readYaml } from '../../util/files.js';

const log = createLogger('kernel:lifecycle');
const DEFAULT_BEFORE_STOP_TIMEOUT_MS = 5_000;

export type KernelBotPurgedReason = 'deleted' | 'trash_expired';

export interface KernelTrashBotEntry {
  botId: string;
  name?: string;
  dirname: string;
}

export interface KernelConversationRunEndedInfo {
  conversationId: string;
  botId?: string;
}

export interface KernelRetentionRunResult {
  pruned: number;
  failures: Array<{ pluginId: string; error: string }>;
}

export interface KernelLifecycleRuntimeDeps {
  dataDir: string;
  isTestMode?: () => boolean;
  listTrashBots?: () => KernelTrashBotEntry[];
  resetThread: (conversationId: string) => Promise<void>;
  harness: () => Harness;
  subscribeConversation: (conversationId: string) => void;
  refreshBeforeDispatch: (conversationId: string) => Promise<void>;
  isConversationRecovering: (conversationId: string) => boolean;
  hasActiveAcpRun: (conversationId: string) => boolean;
}

interface HookEntry<T> {
  readonly pluginId: string;
  readonly fn: T;
  disposed: boolean;
  invoked: boolean;
}

type VoidHook = () => Promise<void> | void;
type BotPurgedHook = (botId: string, reason: KernelBotPurgedReason) => Promise<void> | void;
type RetentionHook = () => Promise<number | void> | number | void;
type RunEndedHook = (info: KernelConversationRunEndedInfo) => void;

function assertValidPluginId(pluginId: string): void {
  if (!EXTENSION_ID_RE.test(pluginId)) {
    throw new Error(`Invalid kernel plugin id for lifecycle hook: '${pluginId}'`);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function raceWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const guarded = promise.then(
    () => false,
    () => false,
  );
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve(true);
    }, Math.max(0, timeoutMs));
    timer.unref?.();
  });
  try {
    const result = await Promise.race([guarded, timeout]);
    return timedOut || result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Generic lifecycle hook & safe runtime helper service for Cordis Kernel Plugins (`ctx.lifecycle`).
 *
 * - Coordinates boot/shutdown hooks (`onBeforeResume`, `onReady`, `onBeforeStop`),
 *   bot purge/retention hooks (`onBotPurged`, `onRetention`), and conversation run-end hooks.
 * - `onReady` registered after the platform is already ready (hot-reload / runtime enable)
 *   is scheduled asynchronously via microtask and fenced by both its disposer and `removePlugin`.
 * - `onBeforeStop` runs under a bounded timeout so a stuck plugin never stalls shutdown.
 */
export class KernelLifecycleService {
  private deps?: KernelLifecycleRuntimeDeps;
  private ready = false;
  private stopping = false;

  private readonly beforeResumeHooks = new Set<HookEntry<VoidHook>>();
  private readonly readyHooks = new Set<HookEntry<VoidHook>>();
  private readonly beforeStopHooks = new Set<HookEntry<VoidHook>>();
  private readonly botPurgedHooks = new Set<HookEntry<BotPurgedHook>>();
  private readonly retentionHooks = new Set<HookEntry<RetentionHook>>();
  private readonly runEndedHooks = new Set<HookEntry<RunEndedHook>>();

  bindRuntime(deps: KernelLifecycleRuntimeDeps): void {
    this.deps = deps;
  }

  get dataDir(): string {
    return path.resolve(this.deps?.dataDir ?? PATHS.data);
  }

  isTestMode(): boolean {
    if (this.deps?.isTestMode) return this.deps.isTestMode();
    return process.env.PI_BOT_TEST === '1' || Boolean(process.env.PI_BOT_NO_SERVE);
  }

  listTrashBots(): KernelTrashBotEntry[] {
    if (this.deps?.listTrashBots) return this.deps.listTrashBots();
    const root = trashRoot({ dataDir: this.dataDir });
    return listTrash({ dataDir: this.dataDir }).map((entry) => {
      const yaml = readYaml<{ name?: unknown }>(path.join(root, entry.dirname, 'bot.yaml'), {});
      const name = typeof yaml.name === 'string' ? yaml.name.trim() : '';
      return {
        botId: entry.botId,
        ...(name ? { name } : {}),
        dirname: entry.dirname,
      };
    });
  }

  async resetThread(conversationId: string): Promise<void> {
    if (!this.deps) throw new Error('KernelLifecycleService runtime is not bound yet');
    await this.deps.resetThread(conversationId);
  }

  harness(): Harness {
    if (!this.deps) throw new Error('KernelLifecycleService runtime is not bound yet');
    return this.deps.harness();
  }

  subscribeConversation(conversationId: string): void {
    if (!this.deps) throw new Error('KernelLifecycleService runtime is not bound yet');
    this.deps.subscribeConversation(conversationId);
  }

  async refreshBeforeDispatch(conversationId: string): Promise<void> {
    if (!this.deps) throw new Error('KernelLifecycleService runtime is not bound yet');
    await this.deps.refreshBeforeDispatch(conversationId);
  }

  isConversationRecovering(conversationId: string): boolean {
    return this.deps?.isConversationRecovering(conversationId) ?? false;
  }

  hasActiveAcpRun(conversationId: string): boolean {
    return this.deps?.hasActiveAcpRun(conversationId) ?? false;
  }

  private registerHook<T>(set: Set<HookEntry<T>>, pluginId: string, fn: T): { entry: HookEntry<T>; dispose: () => void } {
    assertValidPluginId(pluginId);
    const entry: HookEntry<T> = { pluginId, fn, disposed: false, invoked: false };
    set.add(entry);
    const dispose = () => {
      entry.disposed = true;
      set.delete(entry);
    };
    return { entry, dispose };
  }

  onBeforeResume(pluginId: string, fn: VoidHook): () => void {
    return this.registerHook(this.beforeResumeHooks, pluginId, fn).dispose;
  }

  onReady(pluginId: string, fn: VoidHook): () => void {
    const { entry, dispose } = this.registerHook(this.readyHooks, pluginId, fn);
    if (this.ready && !this.stopping) {
      queueMicrotask(() => {
        if (entry.disposed || entry.invoked || this.stopping || !this.readyHooks.has(entry)) return;
        entry.invoked = true;
        void Promise.resolve()
          .then(() => {
            if (entry.disposed || this.stopping) return;
            return entry.fn();
          })
          .catch((error) => {
            log.warn(`kernel plugin '${pluginId}' onReady hook failed: ${errorText(error)}`);
          });
      });
    }
    return dispose;
  }

  onBeforeStop(pluginId: string, fn: VoidHook): () => void {
    return this.registerHook(this.beforeStopHooks, pluginId, fn).dispose;
  }

  onBotPurged(pluginId: string, fn: BotPurgedHook): () => void {
    return this.registerHook(this.botPurgedHooks, pluginId, fn).dispose;
  }

  onRetention(pluginId: string, fn: RetentionHook): () => void {
    return this.registerHook(this.retentionHooks, pluginId, fn).dispose;
  }

  onConversationRunEnded(pluginId: string, fn: RunEndedHook): () => void {
    return this.registerHook(this.runEndedHooks, pluginId, fn).dispose;
  }

  async runBeforeResume(): Promise<void> {
    this.stopping = false;
    for (const entry of Array.from(this.beforeResumeHooks)) {
      if (entry.disposed || !this.beforeResumeHooks.has(entry)) continue;
      entry.invoked = true;
      try {
        await entry.fn();
      } catch (error) {
        log.warn(`kernel plugin '${entry.pluginId}' onBeforeResume hook failed: ${errorText(error)}`);
      }
    }
  }

  async runReady(): Promise<void> {
    this.stopping = false;
    this.ready = true;
    for (const entry of Array.from(this.readyHooks)) {
      if (entry.disposed || entry.invoked || !this.readyHooks.has(entry)) continue;
      entry.invoked = true;
      try {
        await entry.fn();
      } catch (error) {
        log.warn(`kernel plugin '${entry.pluginId}' onReady hook failed: ${errorText(error)}`);
      }
    }
  }

  async runBeforeStop(timeoutMs = DEFAULT_BEFORE_STOP_TIMEOUT_MS): Promise<void> {
    this.stopping = true;
    this.ready = false;
    const entries = Array.from(this.beforeStopHooks).filter((entry) => !entry.disposed);
    if (entries.length === 0) return;

    const all = Promise.allSettled(
      entries.map(async (entry) => {
        try {
          await entry.fn();
        } catch (error) {
          log.warn(`kernel plugin '${entry.pluginId}' onBeforeStop hook failed: ${errorText(error)}`);
        }
      }),
    );
    const timedOut = await raceWithTimeout(all, timeoutMs);
    if (timedOut) {
      log.warn(`kernel lifecycle onBeforeStop timed out after ${timeoutMs}ms; continuing shutdown`);
    }
  }

  async notifyBotPurged(botId: string, reason: KernelBotPurgedReason): Promise<void> {
    for (const entry of Array.from(this.botPurgedHooks)) {
      if (entry.disposed || !this.botPurgedHooks.has(entry)) continue;
      try {
        await entry.fn(botId, reason);
      } catch (error) {
        log.warn(`kernel plugin '${entry.pluginId}' onBotPurged('${botId}', '${reason}') failed: ${errorText(error)}`);
      }
    }
  }

  async runRetention(): Promise<KernelRetentionRunResult> {
    let pruned = 0;
    const failures: Array<{ pluginId: string; error: string }> = [];
    for (const entry of Array.from(this.retentionHooks)) {
      if (entry.disposed || !this.retentionHooks.has(entry)) continue;
      try {
        const res = await entry.fn();
        if (typeof res === 'number' && Number.isFinite(res) && res > 0) {
          pruned += res;
        }
      } catch (error) {
        const message = errorText(error);
        failures.push({ pluginId: entry.pluginId, error: message });
        log.warn(`kernel plugin '${entry.pluginId}' onRetention hook failed: ${message}`);
      }
    }
    return { pruned, failures };
  }

  notifyConversationRunEnded(info: KernelConversationRunEndedInfo): void {
    for (const entry of Array.from(this.runEndedHooks)) {
      if (entry.disposed || !this.runEndedHooks.has(entry)) continue;
      try {
        entry.fn(info);
      } catch (error) {
        log.warn(`kernel plugin '${entry.pluginId}' onConversationRunEnded hook failed: ${errorText(error)}`);
      }
    }
  }

  isPlatformReady(): boolean {
    return this.ready;
  }

  removePlugin(pluginId: string): void {
    const sets: Array<Set<HookEntry<never>>> = [
      this.beforeResumeHooks as Set<HookEntry<never>>,
      this.readyHooks as Set<HookEntry<never>>,
      this.beforeStopHooks as Set<HookEntry<never>>,
      this.botPurgedHooks as Set<HookEntry<never>>,
      this.retentionHooks as Set<HookEntry<never>>,
      this.runEndedHooks as Set<HookEntry<never>>,
    ];
    for (const set of sets) {
      for (const entry of Array.from(set)) {
        if (entry.pluginId === pluginId) {
          entry.disposed = true;
          set.delete(entry);
        }
      }
    }
  }
}

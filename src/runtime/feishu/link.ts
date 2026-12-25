/**
 * Everything between a bot's Feishu binding and Feishu itself that is not message handling: where the app is
 * enabled, the long connection of each bound bot, and what the web sees.
 *
 * A bot is connected exactly while all of this holds: the platform is running, the binding row exists, the bot
 * exists (a bot in the trash keeps its binding and credentials but is not connected), its credentials are on this
 * machine, and they were enabled on this host and data directory. `sync` brings one bot in line with that, so
 * boot, deletion, restore, unbinding and shutdown are all the same call.
 *
 * The SDK adapter is imported only when a connection or a scan needs it, and never under `PI_BOT_TEST=1` or
 * `PI_BOT_NO_SERVE`.
 */
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PATHS } from '../../config.js';
import type { FeishuBindingView, FeishuState } from '../../contracts/feishu.js';
import {
  getFeishuBinding,
  getFeishuBindingByAppId,
  insertFeishuBinding,
  listFeishuBindings,
  resumeFeishuBinding,
  type FeishuBindingRecord,
} from '../../db/feishu.js';
import {
  deleteFeishuSecret,
  readFeishuSecret,
  writeFeishuSecret,
  type FeishuEnabledOn,
  type FeishuSecret,
} from '../../domain/feishu-secrets.js';
import type { DomainStore } from '../../domain/store.js';
import { listTrash, trashRoot } from '../../domain/trash.js';
import { createLogger } from '../../log.js';
import { readYaml } from '../../util/files.js';
import { errorMessage } from '../errors.js';
import { FEISHU_REFUSAL_TEXT, feishuChatRefusal } from './binding.js';
import type {
  FeishuConnection,
  FeishuConnectionEvents,
  FeishuCredentials,
  FeishuPlatform,
  FeishuPlatformDeps,
  FeishuRegistration,
} from './platform.js';
import { within } from './retry.js';
import type { FeishuService } from './service.js';

const log = createLogger('feishu-link');

/** `feishu_bindings.app_id` is UNIQUE; this is that raw conflict. */
function isFeishuAppIdTaken(error: unknown): boolean {
  return /UNIQUE constraint failed: feishu_bindings\.app_id/.test(String((error as { message?: unknown } | null)?.message ?? ''));
}

/** A refusal the web shows as is: plain Chinese, no codes, no ids. */
export class FeishuRequestError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 429 | 502 | 503,
    message: string,
  ) {
    super(message);
    this.name = 'FeishuRequestError';
  }
}

export interface FeishuAppTaken {
  botId: string;
  name?: string;
  trashed: boolean;
}

/** Plain words for an app another bot of this platform already holds. */
export function feishuAppTakenText(taken: FeishuAppTaken): string {
  if (taken.trashed) {
    return taken.name
      ? `这个飞书应用还接在回收站里的「${taken.name}」上（它仍占着绑定），请先把它从回收站恢复并解绑，或换一个应用。`
      : '这个飞书应用还接在回收站里的一个 Bot 上（它仍占着绑定），请先把它从回收站恢复并解绑，或换一个应用。';
  }
  return taken.name
    ? `这个飞书应用已接在「${taken.name}」上，请先在那边解绑，或换一个应用。`
    : '这个飞书应用已接在另一个 Bot 上，请先在那边解绑，或换一个应用。';
}

/** `FeishuLink.adopt` refused because another bot of this platform already holds the app. */
export class FeishuAppTakenError extends Error {
  constructor(readonly taken: FeishuAppTaken) {
    super(feishuAppTakenText(taken));
    this.name = 'FeishuAppTakenError';
  }
}

export const FEISHU_LINK_TEXT = {
  notBound: '这个 Bot 还没有接入飞书。',
  testMode: '当前是测试模式，不会连接飞书。',
  adapterFailed: '飞书接入组件没有加载成功，请稍后再试。',
  noCredentials: '这台机器上没有这个飞书应用的凭据（可能是从备份恢复的）。请解绑后重新扫码接入。',
  otherInstance: '这份数据是从别处复制来的。确认原来那边已停用后，再点“在这里启用”。',
  groupNotBack: '机器人现在读不到原来绑定的群。请先把它拉回那个群再试，或者换一个群。',
  retrying: '暂时连不上飞书，正在重试。',
  gaveUp: '飞书断开了连接，而且不会自己恢复。平台会每隔几分钟重新连接一次；如果一直连不上，请到飞书开发者后台确认这个应用还在、没有被停用。',
  badAppId: '这个飞书应用的编号格式不对，连不上飞书。请解绑后重新扫码接入。',
  unbinding: '正在解绑这个 Bot 的飞书应用，请稍后再试。',
  groupTimeout: '暂时读不到群，请稍后再试。',
  changed: '启用期间这个 Bot 的飞书绑定有了变化，这次启用没有生效。请刷新页面，按最新状态再操作。',
  spareApp: '之前有一次扫码选过的飞书应用没有在这里用上，不影响现在的接入。',
};

/** The SDK silently never connects an app id of any other shape. */
export const FEISHU_APP_ID_RE = /^cli_[0-9a-fA-F]{16}$/;
/** How long the note about an unused app stays on the page. */
const NOTE_TTL_MS = 30 * 60_000;
const RETRY_MS: readonly number[] = [5_000, 30_000, 120_000];
/** The SDK gave up on a connection: build a new one, slowly. */
const REBUILD_MS: readonly number[] = [60_000, 120_000, 300_000, 600_000];
/** How long "enable here" waits for the group to be read. */
const GROUP_READ_MS = 10_000;

export type FeishuPlatformLoader = (deps: FeishuPlatformDeps) => Promise<FeishuPlatform>;

export interface FeishuLinkDeps {
  db: DatabaseSync;
  store: Pick<DomainStore, 'getBot'>;
  service: Pick<FeishuService, 'attachTransport' | 'onMessage' | 'onGroupLost' | 'noteBindingAdded' | 'candidates' | 'unbind' | 'forgetBot'>;
  /** Tests pass a fake. Without it the SDK adapter is used, except in test mode, where nothing connects. */
  loadPlatform?: FeishuPlatformLoader;
  /** This host and data directory; injected by tests that simulate a copied data directory. */
  here?: FeishuEnabledOn;
  now?: () => number;
  /** Waits between attempts when a connection could not even be started. */
  retryMs?: readonly number[];
  /** Waits before a connection the SDK gave up on is built again. */
  rebuildMs?: readonly number[];
  groupReadMs?: number;
}

type Connection = FeishuBindingView['connection'];
interface Slot {
  appId: string;
  state: Connection;
  attempts: number;
  /** How often the SDK gave up since the last time it was connected. */
  terminals: number;
  /** Shown to the user while the connection is not healthy. */
  problem?: string;
  rebuild?: boolean;
  conn?: FeishuConnection;
  retry?: ReturnType<typeof setTimeout>;
}
type Wanted = { on: true; binding: FeishuBindingRecord; secret: FeishuSecret } | { on: false; connection: Connection; reason?: string };

function defaultLoader(): FeishuPlatformLoader | undefined {
  if (process.env.PI_BOT_TEST === '1' || process.env.PI_BOT_NO_SERVE) return undefined;
  return async (deps) => (await import('./lark-platform.js')).createLarkPlatform(deps);
}

export class FeishuLink {
  readonly here: FeishuEnabledOn;
  private readonly now: () => number;
  private readonly loader?: FeishuPlatformLoader;
  private readonly retryMs: readonly number[];
  private readonly rebuildMs: readonly number[];
  private readonly groupReadMs: number;
  private loaded?: Promise<FeishuPlatform>;
  private readonly slots = new Map<string, Slot>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly notes = new Map<string, number>();
  private readonly unbinding = new Set<string>();
  private readonly grants = new Map<string, number>();
  private readonly revokeListeners: Array<(botId: string) => void> = [];
  private started = false;
  private stopped = false;

  constructor(private readonly deps: FeishuLinkDeps) {
    this.here = deps.here ?? { hostname: os.hostname(), dataDir: path.resolve(PATHS.data) };
    this.now = deps.now ?? Date.now;
    this.loader = deps.loadPlatform ?? defaultLoader();
    this.retryMs = deps.retryMs ?? RETRY_MS;
    this.rebuildMs = deps.rebuildMs ?? REBUILD_MS;
    this.groupReadMs = deps.groupReadMs ?? GROUP_READ_MS;
  }

  // ---------------------------------------------------------------- adapter

  /** Whether the adapter module was ever asked for. Stays `false` while no bot has a binding and nobody scans. */
  get adapterRequested(): boolean {
    return this.loaded !== undefined;
  }

  /** Loads the adapter on first use and hands it to the message service as its transport. */
  async platform(): Promise<FeishuPlatform> {
    this.loaded ??= this.load((appId) => this.credentials(appId)).then((platform) => {
      this.deps.service.attachTransport(platform);
      return platform;
    });
    try {
      return await this.loaded;
    } catch (error) {
      this.loaded = undefined;
      throw error;
    }
  }

  private async load(credentials: FeishuPlatformDeps['credentials']): Promise<FeishuPlatform> {
    if (!this.loader) throw new FeishuRequestError(503, FEISHU_LINK_TEXT.testMode);
    try {
      return await this.loader({ credentials });
    } catch (error) {
      log.warn('feishu adapter could not be loaded', errorMessage(error));
      throw new FeishuRequestError(502, FEISHU_LINK_TEXT.adapterFailed);
    }
  }

  /** For the transport calls, which only carry the app id. Nothing is sent for a bot that may not be connected. */
  private credentials(appId: string): FeishuCredentials | undefined {
    const binding = listFeishuBindings(this.deps.db).find((b) => b.appId === appId);
    if (!binding) return undefined;
    const wanted = this.wanted(binding.botId);
    return wanted.on ? { appId: wanted.secret.appId, appSecret: wanted.secret.appSecret } : undefined;
  }

  // ---------------------------------------------------------------- connections

  private isHere(at: FeishuEnabledOn | undefined): boolean {
    return at !== undefined && at.hostname === this.here.hostname && path.resolve(at.dataDir) === path.resolve(this.here.dataDir);
  }

  private wanted(botId: string): Wanted {
    const binding = getFeishuBinding(this.deps.db, botId);
    if (this.stopped || !binding || this.unbinding.has(botId) || !this.deps.store.getBot(botId)) return { on: false, connection: 'disconnected' };
    const secret = readFeishuSecret(botId);
    if (!secret || secret.appId !== binding.appId) return { on: false, connection: 'disconnected', reason: FEISHU_LINK_TEXT.noCredentials };
    if (!FEISHU_APP_ID_RE.test(secret.appId)) return { on: false, connection: 'disconnected', reason: FEISHU_LINK_TEXT.badAppId };
    if (!this.isHere(secret.enabledOn)) return { on: false, connection: 'blocked_other_instance', reason: FEISHU_LINK_TEXT.otherInstance };
    if (!this.loader) return { on: false, connection: 'disconnected', reason: FEISHU_LINK_TEXT.testMode };
    return { on: true, binding, secret };
  }

  /** After the message service recovered its rows. Without any binding this reads one table and returns. */
  start(): void {
    this.started = true;
    for (const binding of listFeishuBindings(this.deps.db)) void this.sync(binding.botId);
  }

  /** No event is delivered once this resolves. */
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([...new Set([...this.slots.keys(), ...this.chains.keys()])].map((botId) => this.sync(botId)));
  }

  /** The set of bots changed (deleted into the trash, restored, purged): connect or disconnect accordingly. */
  reconcile(): void {
    if (!this.started || this.stopped) return;
    const ids = new Set([...this.slots.keys(), ...listFeishuBindings(this.deps.db).map((b) => b.botId)]);
    for (const botId of ids) void this.sync(botId);
  }

  /** One bot at a time: connects, reconnects with other credentials, or closes, whatever its state now asks for. */
  sync(botId: string): Promise<void> {
    const next = (this.chains.get(botId) ?? Promise.resolve()).then(() => this.apply(botId));
    this.chains.set(botId, next);
    void next.finally(() => {
      if (this.chains.get(botId) === next) this.chains.delete(botId);
    });
    return next;
  }

  private async apply(botId: string): Promise<void> {
    const wanted = this.wanted(botId);
    const current = this.slots.get(botId);
    if (wanted.on && current?.conn && !current.rebuild && current.appId === wanted.secret.appId) return;
    // The old connection is closed before a new one is made: one app never has two.
    if (current) await this.close(botId, current);
    if (!wanted.on) return;
    const slot: Slot = { appId: wanted.secret.appId, state: 'connecting', attempts: current?.attempts ?? 0, terminals: current?.terminals ?? 0 };
    this.slots.set(botId, slot);
    try {
      const platform = await this.platform();
      const { appId, appSecret } = wanted.secret;
      slot.conn = await platform.connect({ appId, appSecret }, wanted.binding.botOpenId, this.events(botId, slot));
      slot.attempts = 0;
    } catch (error) {
      // The connection reconnects by itself once started; this is only for a start that failed outright.
      log.warn('feishu connection could not be started; will retry', errorMessage(error));
      slot.state = 'disconnected';
      slot.problem = error instanceof FeishuRequestError ? error.message : FEISHU_LINK_TEXT.retrying;
      const wait = this.retryMs[Math.min(slot.attempts, this.retryMs.length - 1)] ?? 0;
      slot.attempts += 1;
      slot.retry = setTimeout(() => void this.sync(botId), wait);
      slot.retry.unref?.();
    }
  }

  private async close(botId: string, slot: Slot): Promise<void> {
    // Removed first: an event that arrives while closing is refused, so Feishu delivers it again elsewhere or later.
    this.slots.delete(botId);
    if (slot.retry) clearTimeout(slot.retry);
    await slot.conn?.close().catch((error) => log.warn('feishu connection did not close cleanly', errorMessage(error)));
  }

  private events(botId: string, slot: Slot): FeishuConnectionEvents {
    const live = () => this.slots.get(botId) === slot && !this.stopped;
    return {
      // Resolves once the message is stored, which is what allows the acknowledgement; any failure reaches Feishu.
      onMessage: async (message) => {
        if (!live()) throw new Error('feishu connection is closed');
        if (!this.deps.store.getBot(botId)) {
          void this.sync(botId);
          throw new Error('feishu bot is not available');
        }
        await this.deps.service.onMessage(botId, message);
      },
      onGroupLost: async (chatId, reason) => {
        if (live()) this.deps.service.onGroupLost(botId, chatId, reason);
      },
      onState: (state, problem) => {
        if (!live()) return;
        slot.state = state;
        if (state === 'connected') {
          if (slot.retry) clearTimeout(slot.retry);
          slot.retry = undefined;
          slot.terminals = 0;
          slot.problem = undefined;
          return;
        }
        if (!problem) return;
        slot.problem = problem.terminal ? FEISHU_LINK_TEXT.gaveUp : FEISHU_LINK_TEXT.retrying;
        // Not terminal: the SDK is reconnecting by itself. Terminal: nothing will happen unless it is built again,
        // from a timer and never from inside this callback.
        if (!problem.terminal || slot.retry) return;
        const wait = this.rebuildMs[Math.min(slot.terminals, this.rebuildMs.length - 1)] ?? 0;
        slot.terminals += 1;
        slot.retry = setTimeout(() => {
          slot.retry = undefined;
          slot.rebuild = true;
          void this.sync(botId);
        }, wait);
        slot.retry.unref?.();
      },
    };
  }

  // ---------------------------------------------------------------- what the web sees and does

  state(botId: string): FeishuState {
    const binding = getFeishuBinding(this.deps.db, botId);
    if (!binding) return { binding: null };
    const wanted = this.wanted(botId);
    const slot = this.slots.get(botId);
    const connection = wanted.on ? (slot?.state ?? 'disconnected') : wanted.connection;
    const lastError = binding.lastError || (wanted.on ? (slot?.problem ?? '') : (wanted.reason ?? '')) || this.noteOf(botId) || Object.values(binding.warnings).join('\n');
    return {
      binding: {
        status: binding.status,
        ownerKnown: binding.expectedOwnerOpenId !== '',
        ...(binding.ownerName ? { ownerName: binding.ownerName } : {}),
        ...(binding.chatName ? { chatName: binding.chatName } : {}),
        connection,
        ...(lastError ? { lastError } : {}),
        candidates: this.deps.service.candidates(botId),
        ...(binding.status !== 'waiting_group' ? { accessMode: binding.accessMode } : {}),
      },
    };
  }

  /**
   * "Enable here". Everything is checked first: only then is this host and data directory recorded, and a binding
   * that was suspended because the bot left its group resumed. Reading the group takes a while, so afterwards the
   * bot must still have the same app and binding; otherwise nothing is written.
   */
  async enable(botId: string): Promise<void> {
    if (this.unbinding.has(botId)) throw new FeishuRequestError(409, FEISHU_LINK_TEXT.unbinding);
    const grant = this.grant(botId);
    const binding = getFeishuBinding(this.deps.db, botId);
    if (!binding) throw new FeishuRequestError(404, FEISHU_LINK_TEXT.notBound);
    let secret = readFeishuSecret(botId);
    if (!secret || secret.appId !== binding.appId) throw new FeishuRequestError(409, FEISHU_LINK_TEXT.noCredentials);
    if (!FEISHU_APP_ID_RE.test(secret.appId)) throw new FeishuRequestError(409, FEISHU_LINK_TEXT.badAppId);
    if (binding.status === 'suspended') {
      const refused = await this.groupRefusal(secret, binding.chatId);
      const now = getFeishuBinding(this.deps.db, botId);
      secret = readFeishuSecret(botId);
      // `active` with the same epoch: another "enable" of the same binding was faster, which is just as good.
      const same = now?.appId === binding.appId && now.epoch === binding.epoch && now.status !== 'waiting_group';
      if (!this.mayWrite(botId, grant) || !same || secret?.appId !== binding.appId) throw new FeishuRequestError(409, FEISHU_LINK_TEXT.changed);
      if (refused) throw refused;
    }
    if (!this.isHere(secret.enabledOn)) writeFeishuSecret(botId, { ...secret, enabledOn: this.here }, this.now());
    // Questions that were waiting when the group was lost stay dropped; new ones are answered again.
    if (binding.status === 'suspended') resumeFeishuBinding(this.deps.db, botId, this.now());
    await this.sync(botId);
  }

  /**
   * Reads the group of an app that may not be enabled here yet. It goes through an adapter of its own that nobody
   * else holds, so these credentials cannot be used for sending, and it loses them when the read is over.
   */
  private async groupRefusal(secret: FeishuSecret, chatId: string): Promise<FeishuRequestError | undefined> {
    let reading = true;
    const { appId, appSecret } = secret;
    try {
      const reader = await this.load((id) => (reading && id === appId ? { appId, appSecret } : undefined));
      // `feishuChatRefusal` never rejects: a rejection is the time limit.
      const chat = await within(feishuChatRefusal(() => reader.chatInfo(appId, chatId)), this.groupReadMs).catch(() => undefined);
      if (!chat) return new FeishuRequestError(503, FEISHU_LINK_TEXT.groupTimeout);
      if (!chat.refusal) return undefined;
      return new FeishuRequestError(409, chat.refusal === 'external_group' ? FEISHU_REFUSAL_TEXT.external_group : FEISHU_LINK_TEXT.groupNotBack);
    } finally {
      reading = false;
    }
  }

  /**
   * Close the connection, delete the credentials, then drop what is unfinished and delete the rows. The
   * credentials go first: a process killed half-way leaves a binding without credentials, which says so and can
   * be unbound again, and never credentials without a binding, which the next scan would silently reuse.
   */
  async unbind(botId: string): Promise<void> {
    this.unbinding.add(botId);
    try {
      this.revoke(botId);
      await this.sync(botId);
      deleteFeishuSecret(botId);
      await this.deps.service.unbind(botId);
      this.notes.delete(botId);
    } finally {
      this.unbinding.delete(botId);
    }
  }

  /** The bot is gone for good (purged, or its time in the trash is over). */
  forgetBot(botId: string): void {
    this.revoke(botId);
    deleteFeishuSecret(botId);
    this.deps.service.forgetBot(botId);
    this.notes.delete(botId);
    void this.sync(botId);
  }

  // ---------------------------------------------------------------- apps from a scan

  /**
   * What a scan needs to write for this bot: the value it took when it started. Unbinding or forgetting the bot
   * changes it, so a scan that was under way then can neither bring the binding back nor leave credentials behind.
   * A scan started afterwards takes the new value.
   */
  grant(botId: string): number {
    return this.grants.get(botId) ?? 0;
  }

  /** An unbind is under way: no scan may start until the data is gone. */
  busy(botId: string): boolean {
    return this.unbinding.has(botId);
  }

  /** Called with the bot id whenever its scans lose their right to write. */
  onRevoke(listener: (botId: string) => void): void {
    this.revokeListeners.push(listener);
  }

  private revoke(botId: string): void {
    this.grants.set(botId, this.grant(botId) + 1);
    for (const listener of this.revokeListeners) listener(botId);
  }

  private mayWrite(botId: string, grant: number): boolean {
    return grant === this.grant(botId) && !this.unbinding.has(botId) && this.deps.store.getBot(botId) !== undefined;
  }

  /**
   * Another bot of this platform that already holds `appId`; `undefined` when the app is free or this bot's own.
   * A bot in the trash still holds its binding row, so it is reported as such.
   */
  takenBy(appId: string, botId: string): FeishuAppTaken | undefined {
    const binding = getFeishuBindingByAppId(this.deps.db, appId);
    if (!binding || binding.botId === botId) return undefined;
    const live = this.deps.store.getBot(binding.botId);
    if (live) return { botId: binding.botId, trashed: false, ...(live.name ? { name: live.name } : {}) };
    const trashed = this.trashedBot(binding.botId);
    if (trashed) return { botId: binding.botId, trashed: true, ...(trashed.name ? { name: trashed.name } : {}) };
    return { botId: binding.botId, trashed: false };
  }

  /** A bot in the recycle bin keeps its binding; its name is in the bot file that moved there with it. */
  private trashedBot(botId: string): { name?: string } | undefined {
    const entry = listTrash().find((e) => e.botId === botId);
    if (!entry) return undefined;
    const yaml = readYaml<{ name?: unknown }>(path.join(trashRoot(), entry.dirname, 'bot.yaml'), {});
    const name = typeof yaml.name === 'string' ? yaml.name.trim() : '';
    return name ? { name } : {};
  }

  /**
   * The scan finished and the bot was identified: credentials first, then the row. When the row cannot be written
   * the file stays as credentials without a binding, which the next attempt picks up. An app another bot already
   * holds is refused before anything is written.
   */
  adopt(botId: string, app: FeishuRegistration, botOpenId: string, grant: number): void {
    if (!this.mayWrite(botId, grant)) throw new Error('feishu setup was overtaken by an unbind');
    const taken = this.takenBy(app.appId, botId);
    if (taken) throw new FeishuAppTakenError(taken);
    const before = readFeishuSecret(botId);
    writeFeishuSecret(botId, { appId: app.appId, appSecret: app.appSecret, enabledOn: this.here }, this.now());
    try {
      insertFeishuBinding(this.deps.db, { botId, appId: app.appId, botOpenId, expectedOwnerOpenId: app.ownerOpenId ?? '', now: this.now() });
    } catch (error) {
      // Another bot bound the app between the check above and the insert: UNIQUE settles it. The file must not
      // keep the taken app for the next attempt; put back what was there before, if anything.
      if (!isFeishuAppIdTaken(error)) throw error;
      try {
        if (before) writeFeishuSecret(botId, before, this.now());
        else deleteFeishuSecret(botId);
      } catch (restoreError) {
        log.warn('feishu credentials of a taken app could not be put back', (restoreError as NodeJS.ErrnoException)?.code ?? 'failed');
      }
      throw new FeishuAppTakenError(this.takenBy(app.appId, botId) ?? { botId: '', trashed: false });
    }
    if (before && before.appId !== app.appId) this.notes.set(botId, this.now());
    this.deps.service.noteBindingAdded(botId);
  }

  /**
   * An app exists but its setup did not finish (Feishu unreachable, the scan cancelled or expired after the user
   * had confirmed). Its credentials are kept for the next attempt, with the person who scanned, because no later
   * step can ask Feishu for that again. When they cannot be kept, the page says so. After an unbind nothing is kept.
   */
  keep(botId: string, app: FeishuRegistration, grant: number): void {
    if (!this.mayWrite(botId, grant)) return;
    if (getFeishuBinding(this.deps.db, botId)) {
      this.notes.set(botId, this.now());
      return;
    }
    // Never keep an app another bot already holds: the next attempt would pick it up again and be refused again.
    if (this.takenBy(app.appId, botId)) return;
    const before = readFeishuSecret(botId);
    try {
      writeFeishuSecret(botId, { appId: app.appId, appSecret: app.appSecret, ...(app.ownerOpenId ? { ownerOpenId: app.ownerOpenId } : {}) }, this.now());
      if (before && before.appId !== app.appId) this.notes.set(botId, this.now());
    } catch (error) {
      log.warn('feishu credentials of an unfinished setup could not be kept', (error as NodeJS.ErrnoException)?.code ?? 'failed');
      this.notes.set(botId, this.now());
    }
  }

  /** The app of a setup that did not finish, if any, with the person who scanned it. */
  kept(botId: string): FeishuRegistration | undefined {
    if (getFeishuBinding(this.deps.db, botId)) return undefined;
    const secret = readFeishuSecret(botId);
    if (!secret || this.takenBy(secret.appId, botId)) return undefined;
    return { appId: secret.appId, appSecret: secret.appSecret, ...(secret.ownerOpenId ? { ownerOpenId: secret.ownerOpenId } : {}) };
  }

  /** Plain words about an app from an earlier scan that is not used here; shown for a while, then dropped. */
  noteOf(botId: string): string | undefined {
    const at = this.notes.get(botId);
    if (at === undefined) return undefined;
    if (this.now() - at < NOTE_TTL_MS) return FEISHU_LINK_TEXT.spareApp;
    this.notes.delete(botId);
    return undefined;
  }
}

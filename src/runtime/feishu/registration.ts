/**
 * Scan sessions: one per bot, in memory only.
 *
 * A session lives in the platform, not in the page: closing the page changes nothing, and asking to scan again
 * while one is running returns that same session (its code may just have been scanned). Only an explicit cancel
 * stops it, and once the binding row is written nothing rolls it back. After a restart the sessions are gone;
 * what was written is in the tables, which is what the status route shows.
 *
 * Once the user confirmed in Feishu an app exists, whatever happens next. So from that point every way out either
 * finishes the setup or keeps the credentials for the next attempt (`FeishuLink.keep`), which then needs no scan.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FeishuRegisterStart, FeishuRegisterStatus } from '../../contracts/feishu.js';
import { getFeishuBinding } from '../../db/feishu.js';
import { createLogger } from '../../log.js';
import { errorMessage } from '../errors.js';
import {
  FEISHU_APP_ID_RE,
  FEISHU_LINK_TEXT,
  FeishuAppTakenError,
  FeishuRequestError,
  feishuAppTakenText,
  type FeishuLink,
} from './link.js';
import { FeishuRegisterError, type FeishuPlatform, type FeishuRegistration } from './platform.js';

const log = createLogger('feishu-register');

export const FEISHU_REGISTER_TEXT = {
  unbinding: FEISHU_LINK_TEXT.unbinding,
  alreadyBound: '这个 Bot 已经接入飞书。要换一个应用，请先解绑。',
  tooMany: '同时进行的扫码太多了，请稍后再试。',
  noUrl: '没有拿到飞书的扫码链接，请检查网络后再试。',
  expired: '二维码已过期，请重新扫码。',
  denied: '你在飞书里拒绝了授权。需要接入的话，请重新扫码。',
  failed: '连不上飞书，扫码没有完成。请检查网络后重新扫码。',
  cancelled: '已取消扫码。',
  badApp: '飞书返回的应用信息不完整，没能完成接入。请重新扫码。',
  unreachableAfterScan: '飞书应用已经选好，但暂时连不上飞书，没能完成接入。稍后再点一次“接入飞书”，会直接用这个应用，不用重新扫码。',
  notSaved: '飞书应用已经选好，但没能保存下来。请检查数据目录是否可写，然后再点一次“接入飞书”。',
};

export const FEISHU_REGISTER_LIMITS = {
  maxSessions: 20,
  /** How long the first step may take to produce the link. */
  urlTimeoutMs: 15_000,
  /** Past the link's own expiry, in case Feishu's answer is late. */
  expiryGraceMs: 30_000,
  /** A finished session stays readable this long. */
  keepMs: 10 * 60_000,
  /** Waits between attempts to identify the bot after the scan. */
  finishRetryMs: [1_000, 3_000] as readonly number[],
};
export type FeishuRegisterLimits = typeof FEISHU_REGISTER_LIMITS;

interface Session {
  id: string;
  botId: string;
  /** `scanning`: waiting for the user. `finishing`: the app exists, the setup is being completed. */
  phase: 'scanning' | 'finishing' | 'done';
  status: FeishuRegisterStatus['status'];
  message?: string;
  url: string;
  expiresAt: number;
  endedAt: number;
  abort: AbortController;
  /** The right to write for this bot, as it was when the scan started. */
  grant: number;
}

export interface FeishuRegistrationsDeps {
  db: DatabaseSync;
  link: Pick<FeishuLink, 'platform' | 'adopt' | 'keep' | 'kept' | 'takenBy' | 'sync' | 'noteOf' | 'grant' | 'busy' | 'onRevoke'>;
  botExists: (botId: string) => boolean;
  now?: () => number;
  limits?: Partial<FeishuRegisterLimits>;
}

/** Ends early when the session is cancelled, so a shutdown or an unbind is not kept waiting. */
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });

export class FeishuRegistrations {
  readonly limits: FeishuRegisterLimits;
  private readonly now: () => number;
  private readonly sessions = new Map<string, Session>();
  private readonly starting = new Map<string, Promise<FeishuRegisterStart>>();

  constructor(private readonly deps: FeishuRegistrationsDeps) {
    this.limits = { ...FEISHU_REGISTER_LIMITS, ...deps.limits };
    this.now = deps.now ?? Date.now;
    // Unbinding or forgetting a bot ends its scans; what they held is not kept (see `FeishuLink.grant`).
    deps.link.onRevoke((botId) => this.cancelForBot(botId));
  }

  /** Starts a scan, or returns the one already running for this bot. */
  start(botId: string): Promise<FeishuRegisterStart> {
    let starting = this.starting.get(botId);
    if (!starting) {
      starting = this.begin(botId).finally(() => this.starting.delete(botId));
      this.starting.set(botId, starting);
    }
    return starting;
  }

  /** `undefined`: no such session for this bot (never existed, belongs to another bot, expired from memory). */
  status(botId: string, sessionId: string): FeishuRegisterStatus | undefined {
    this.sweep();
    const session = this.sessions.get(sessionId);
    if (!session || session.botId !== botId) return undefined;
    const message = session.message ?? this.deps.link.noteOf(botId);
    return { status: session.status, ...(message ? { message } : {}) };
  }

  /** The scan still running for this bot, as `start` returned it, so a reopened page can pick it up. */
  pending(botId: string): FeishuRegisterStart | undefined {
    this.sweep();
    const session = [...this.sessions.values()].find((s) => s.botId === botId && s.phase !== 'done' && s.url !== '');
    return session ? { sessionId: session.id, url: session.url, expiresAt: session.expiresAt } : undefined;
  }

  /** An explicit cancel. A session that already succeeded stays as it is: the binding is not rolled back. */
  cancel(botId: string, sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.botId !== botId) return false;
    this.abandon(session, 'error', FEISHU_REGISTER_TEXT.cancelled);
    return true;
  }

  private cancelForBot(botId: string): void {
    for (const session of this.sessions.values()) {
      if (session.botId === botId) this.abandon(session, 'error', FEISHU_REGISTER_TEXT.cancelled);
    }
  }

  /** Shutdown: nothing is finished after this; an app confirmed meanwhile keeps its credentials for the next start. */
  stop(): void {
    for (const session of this.sessions.values()) this.abandon(session, 'error', FEISHU_REGISTER_TEXT.cancelled);
  }

  private abandon(session: Session, status: FeishuRegisterStatus['status'], message: string): void {
    if (session.phase === 'done') return;
    this.end(session, status, message);
    session.abort.abort();
  }

  private end(session: Session, status: FeishuRegisterStatus['status'], message?: string): void {
    session.phase = 'done';
    session.status = status;
    session.message = message;
    session.endedAt = this.now();
  }

  /** Lazy, on every call: no timer. The injected clock decides. */
  private sweep(): void {
    const now = this.now();
    for (const session of this.sessions.values()) {
      if (session.phase === 'scanning' && session.expiresAt > 0 && now > session.expiresAt + this.limits.expiryGraceMs) {
        this.abandon(session, 'expired', FEISHU_REGISTER_TEXT.expired);
      }
      if (session.phase === 'done' && now - session.endedAt > this.limits.keepMs) this.sessions.delete(session.id);
    }
  }

  private add(botId: string, grant: number): Session {
    if (this.sessions.size >= this.limits.maxSessions) {
      const oldest = [...this.sessions.values()].filter((s) => s.phase === 'done').sort((a, b) => a.endedAt - b.endedAt)[0];
      if (!oldest) throw new FeishuRequestError(429, FEISHU_REGISTER_TEXT.tooMany);
      this.sessions.delete(oldest.id);
    }
    const session: Session = {
      id: randomUUID(), botId, phase: 'scanning', status: 'pending', url: '', expiresAt: 0, endedAt: 0, abort: new AbortController(), grant,
    };
    this.sessions.set(session.id, session);
    return session;
  }

  private succeeded(botId: string, grant: number): FeishuRegisterStart {
    // The binding is written; a full session table must not turn that into an error.
    let sessionId: string = randomUUID();
    try {
      const session = this.add(botId, grant);
      this.end(session, 'success');
      sessionId = session.id;
    } catch {
      // The page asks for the status, gets "no such session" and reloads the state, which shows the binding.
    }
    return { sessionId, url: '', expiresAt: this.now() };
  }

  private async begin(botId: string): Promise<FeishuRegisterStart> {
    this.sweep();
    if (this.deps.link.busy(botId)) throw new FeishuRequestError(409, FEISHU_REGISTER_TEXT.unbinding);
    const grant = this.deps.link.grant(botId);
    const overtaken = () => grant !== this.deps.link.grant(botId) || this.deps.link.busy(botId);
    const bound = () => getFeishuBinding(this.deps.db, botId) !== undefined;
    if (bound()) throw new FeishuRequestError(409, FEISHU_REGISTER_TEXT.alreadyBound);
    const running = [...this.sessions.values()].find((s) => s.botId === botId && s.phase !== 'done');
    if (running) return { sessionId: running.id, url: running.url, expiresAt: running.expiresAt };
    const platform = await this.deps.link.platform();
    if (overtaken()) throw new FeishuRequestError(409, FEISHU_REGISTER_TEXT.unbinding);

    // An app from an earlier attempt that did not finish: complete it instead of scanning again.
    const kept = this.deps.link.kept(botId);
    if (kept) {
      const info = await platform.botInfo(kept).catch(() => undefined);
      if (overtaken()) throw new FeishuRequestError(409, FEISHU_REGISTER_TEXT.unbinding);
      if (bound()) throw new FeishuRequestError(409, FEISHU_REGISTER_TEXT.alreadyBound);
      if (info && this.commit(botId, kept, info.openId, grant).ok) return this.succeeded(botId, grant);
      // Still unusable: a new scan follows, and the page will say that the earlier app was left unused.
    }

    const session = this.add(botId, grant);
    let gotUrl!: (info: { url: string; expiresAt: number }) => void;
    const url = new Promise<{ url: string; expiresAt: number }>((resolve) => {
      gotUrl = resolve;
    });
    const registering = platform.register({ signal: session.abort.signal, onUrl: gotUrl });
    void this.run(session, platform, registering);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), this.limits.urlTimeoutMs);
    });
    const first = await Promise.race([url, timeout, registering.then(() => undefined, () => undefined)]);
    clearTimeout(timer);
    if (first) {
      session.url = first.url;
      session.expiresAt = first.expiresAt;
      return { sessionId: session.id, url: session.url, expiresAt: session.expiresAt };
    }
    // No link. A scan that somehow went through anyway is left to finish; anything else ends here.
    if (session.phase === 'finishing' || session.status === 'success') return { sessionId: session.id, url: '', expiresAt: this.now() };
    this.abandon(session, 'error', FEISHU_REGISTER_TEXT.failed);
    this.sessions.delete(session.id);
    throw new FeishuRequestError(502, FEISHU_REGISTER_TEXT.noUrl);
  }

  private async run(session: Session, platform: FeishuPlatform, registering: Promise<FeishuRegistration>): Promise<void> {
    let app: FeishuRegistration;
    try {
      app = await registering;
    } catch (error) {
      if (session.phase !== 'scanning') return;
      const kind = error instanceof FeishuRegisterError ? error.kind : 'failed';
      if (kind === 'expired') this.end(session, 'expired', FEISHU_REGISTER_TEXT.expired);
      else if (kind === 'denied') this.end(session, 'denied', FEISHU_REGISTER_TEXT.denied);
      else this.end(session, 'error', FEISHU_REGISTER_TEXT.failed);
      return;
    }
    if (!FEISHU_APP_ID_RE.test(app.appId) || !app.appSecret) {
      if (session.phase === 'scanning') this.end(session, 'error', FEISHU_REGISTER_TEXT.badApp);
      return;
    }
    // The user confirmed after this session was cancelled or had expired here: the app exists all the same.
    if (session.phase !== 'scanning') {
      this.deps.link.keep(session.botId, app, session.grant);
      return;
    }
    // The app the user picked may already be bound to another bot here: refuse before identifying or writing it.
    const taken = this.deps.link.takenBy(app.appId, session.botId);
    if (taken) {
      this.end(session, 'error', feishuAppTakenText(taken));
      return;
    }
    session.phase = 'finishing';
    let botOpenId: string | undefined;
    for (let attempt = 0; session.phase === 'finishing' && botOpenId === undefined; attempt += 1) {
      try {
        botOpenId = (await platform.botInfo(app)).openId;
      } catch (error) {
        log.warn('feishu bot could not be identified after the scan', errorMessage(error));
        const wait = this.limits.finishRetryMs[attempt];
        if (wait === undefined) break;
        await sleep(wait, session.abort.signal);
      }
    }
    // Cancelled while finishing: nothing was written yet, so the cancel wins and the app is kept for later.
    if (session.phase !== 'finishing') {
      this.deps.link.keep(session.botId, app, session.grant);
      return;
    }
    if (!botOpenId) {
      const nowTaken = this.deps.link.takenBy(app.appId, session.botId);
      if (nowTaken) {
        this.end(session, 'error', feishuAppTakenText(nowTaken));
        return;
      }
      this.deps.link.keep(session.botId, app, session.grant);
      this.end(session, 'error', FEISHU_REGISTER_TEXT.unreachableAfterScan);
      return;
    }
    // From the check above to the row there is no await: a cancel either came before, or finds the binding written.
    const committed = this.commit(session.botId, app, botOpenId, session.grant);
    if (!committed.ok) {
      this.end(session, 'error', committed.message);
      return;
    }
    this.end(session, 'success');
  }

  /**
   * Credentials, row, connection. A failure leaves no binding; credentials stay when they could be written, except
   * for an app another bot already holds, which is never kept.
   */
  private commit(
    botId: string,
    app: FeishuRegistration,
    botOpenId: string,
    grant: number,
  ): { ok: true } | { ok: false; message: string } {
    if (!this.deps.botExists(botId)) return { ok: false, message: FEISHU_REGISTER_TEXT.notSaved };
    try {
      this.deps.link.adopt(botId, app, botOpenId, grant);
    } catch (error) {
      if (error instanceof FeishuAppTakenError) return { ok: false, message: error.message };
      log.warn('feishu setup could not be saved', (error as NodeJS.ErrnoException)?.code ?? 'failed');
      return { ok: false, message: FEISHU_REGISTER_TEXT.notSaved };
    }
    void this.deps.link.sync(botId);
    return { ok: true };
  }
}

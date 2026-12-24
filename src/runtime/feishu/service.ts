/**
 * Feishu group messages in and replies out, one bot per app.
 *
 * Own tables and own submissions; the webhook inbox is not involved. Per bot there is one intake lane (strictly one
 * message at a time, in arrival order) and one delivery lane (settle and send in arrival order). A row moves
 * `received -> submitted -> ready -> sending -> sent | failed | unknown`, or to `dropped` once the binding it was
 * accepted under is gone. Feishu itself sits behind {@link FeishuTransport}; nothing here loads the SDK.
 */
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Conversation, Harness, SubmissionRecord } from '@earendil-works/pi-durable';
import type { DatabaseSync } from 'node:sqlite';
import { hasAcpPendingWake } from '../../db/acp-pending-wakes.js';
import {
  clearFeishuTopicPending,
  deleteFeishuBot,
  deleteFeishuCandidate,
  feishuSourceId,
  getFeishuBinding,
  getFeishuMessage,
  insertFeishuMessage,
  listFeishuBindings,
  listFeishuBotsWithOpenMessages,
  listFeishuMessages,
  pruneFeishu,
  resetFeishuSendingOnBoot,
  setFeishuTopicError,
  setFeishuWithdrawn,
  splitFeishuSourceId,
  startFeishuRebind,
  suspendFeishuBinding,
  updateFeishuMessage,
  updateFeishuOwnerName,
  type FeishuMessageRecord,
} from '../../db/feishu.js';
import type { DomainStore } from '../../domain/store.js';
import type { BotConfig } from '../../domain/types.js';
import { feishuDisplayName, renderFeishuMessage } from '../../domain/feishu-prompt.js';
import { createLogger } from '../../log.js';
import { errorMessage } from '../errors.js';
import {
  bindAsOwner,
  CANDIDATE_TTL_MS,
  candidateViews,
  confirmCandidate,
  FEISHU_GROUP_LOST_TEXT,
  FEISHU_TOPIC_OVERDUE_TEXT,
  judgeFeishuMessage,
  sameFeishuBinding,
  recordCandidate,
  type FeishuBindResult,
  type FeishuCandidateView,
  type FeishuGroupLost,
} from './binding.js';
import { parkedOnApprovalSince, readAcpTurn, readNativeOutcome, type FeishuSettled } from './outcome.js';
import { FEISHU_APPROVAL_NOTICE, FEISHU_QUEUED_NOTICE, feishuUuid, renderFeishuReply } from './reply.js';
import { FeishuIntakeRetry, within } from './retry.js';
import { FeishuSendRejected, type FeishuInboundMessage, type FeishuTransport } from './transport.js';

const log = createLogger('feishu');

export const FEISHU_LIMITS = {
  backoffMs: [5_000, 30_000, 120_000] as readonly number[],
  /** Feishu de-duplicates a uuid for one hour; stop five minutes early. */
  uuidWindowMs: 55 * 60_000,
  /** A finished reply waits this long for an unfinished earlier one, then goes first. */
  orderGraceMs: 60_000,
  noticeMs: 2 * 60_000,
  queueMaxMs: 2 * 60 * 60_000,
  withdrawGraceMs: 30_000,
  /** The same failure of the intake lane (new topic, submission) is tried again more and more slowly. */
  intakeBackoffMs: [2_000, 4_000, 8_000, 16_000, 32_000, 60_000] as readonly number[],
  /** A new topic that is not open after this long is shown on the web. */
  topicOverdueMs: 30_000,
  partChars: 4_000,
  maxParts: 5,
  /** Names are decoration: a slow lookup must not hold up the messages. */
  memberNameMs: 5_000,
  /** Longer than the adapter's own 15 s HTTP timeout, so this only ends a call that hangs; the result is unknown. */
  sendMs: 20_000,
  /** Shutdown does not wait longer than this for a hanging call; the next start recovers its row. */
  stopMs: 5_000,
  retentionMs: 30 * 24 * 60 * 60_000,
  /** Backoff, notices, expiry and stale marks; turn ends kick the lanes directly. */
  tickMs: 5_000,
};
export type FeishuLimits = typeof FEISHU_LIMITS;

const ENTRY_KIND = 'app.feishu-message';
const REQUEST_PREFIX = 'feishu:';

export interface FeishuServiceDeps {
  db: DatabaseSync;
  store: Pick<DomainStore, 'getBot'>;
  harness: () => Harness;
  ensureDmThread: (botId: string) => Promise<Conversation>;
  subscribe: (conversationId: string) => void;
  refreshBeforeDispatch: (conversationId: string) => Promise<void>;
  deliverAcpFeishuMessage: (input: {
    sourceId: string;
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
    deferredEntry: { kind: string; requestId: string; data: JsonValue };
  }) => Promise<void>;
  hasActiveAcpRun: (conversationId: string) => boolean;
  isRecovering: (conversationId: string) => boolean;
  /** New topic for the main conversation (the owner changed). */
  resetThread: (conversationId: string) => Promise<void>;
  now?: () => number;
  limits?: Partial<FeishuLimits>;
}

/** `feishu:<bot>:<message>`, plus `:rN` after the platform withdrew and resubmitted it. */
export function feishuRequestId(row: Pick<FeishuMessageRecord, 'botId' | 'messageId' | 'gen'>): string {
  return `${REQUEST_PREFIX}${feishuSourceId(row.botId, row.messageId)}${row.gen > 0 ? `:r${row.gen}` : ''}`;
}

export function isFeishuRequestId(requestId: string): boolean {
  return requestId.startsWith(REQUEST_PREFIX);
}

type Preset = 'bound' | 'empty' | 'unsupported';

export class FeishuService {
  readonly limits: FeishuLimits;
  private readonly now: () => number;
  private transport?: FeishuTransport;
  /** Only lanes that are running right now. */
  private readonly lanes = new Map<string, { running: Promise<void>; dirty: boolean }>();
  private readonly submitting = new Set<string>();
  private readonly retry = new FeishuIntakeRetry(() => this.limits.intakeBackoffMs);
  private readonly boundBots = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private started = false;
  private stopping = false;

  constructor(private readonly deps: FeishuServiceDeps) {
    this.limits = { ...FEISHU_LIMITS, ...deps.limits };
    this.now = deps.now ?? Date.now;
  }

  /** Step 1c attaches the SDK-backed transport once a connection is up; until then nothing is sent. */
  attachTransport(transport: FeishuTransport | undefined): void {
    this.transport = transport;
    for (const botId of this.boundBots) this.kick(botId);
  }

  // ---------------------------------------------------------------- lifecycle

  /**
   * Before the harness resumes: what a crash left of an earlier owner or group is dropped, and its queued native
   * inputs are withdrawn, before anything can run them. Without any binding this reads one table and returns.
   */
  async dropStaleOnBoot(): Promise<void> {
    const bindings = listFeishuBindings(this.deps.db);
    if (bindings.length === 0) return;
    resetFeishuSendingOnBoot(this.deps.db);
    for (const b of bindings.filter((x) => this.botExists(x.botId))) await this.dropStale(b.botId).catch((error) => log.warn('feishu boot cleanup failed', errorMessage(error)));
  }

  /**
   * Before the HTTP listener opens, after ACP wakes were recovered. Without any binding this reads one table and
   * returns: no timer, nothing else.
   */
  async start(): Promise<void> {
    this.started = true;
    for (const b of listFeishuBindings(this.deps.db)) this.boundBots.add(b.botId);
    if (this.boundBots.size === 0) return;
    for (const botId of this.boundBots) {
      if (!this.botExists(botId)) continue;
      for (const row of listFeishuMessages(this.deps.db, botId, ['submitted'])) await this.recoverSubmitted(row);
    }
    this.arm();
    for (const botId of listFeishuBotsWithOpenMessages(this.deps.db)) this.kick(botId);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await within(Promise.all([...this.lanes.values()].map((lane) => lane.running)), this.limits.stopMs).catch(() =>
      log.warn('feishu stopped while a call was still open; its message is recovered on the next start'));
  }

  /** Retention, once per start. */
  prune(): number {
    return pruneFeishu(this.deps.db, { messages: this.now() - this.limits.retentionMs, candidates: this.now() - CANDIDATE_TTL_MS });
  }

  /** A binding row was created (scan finished). */
  noteBindingAdded(botId: string): void {
    this.boundBots.add(botId);
    if (this.started) this.arm();
  }

  /** A turn of some conversation ended: settle and send right away instead of on the next tick. */
  onRunEnded(botId: string | undefined): void {
    if (botId && this.boundBots.has(botId)) this.kick(botId);
  }

  private arm(): void {
    if (this.timer || this.stopping) return;
    this.timer = setInterval(() => {
      for (const botId of listFeishuBotsWithOpenMessages(this.deps.db)) this.kick(botId);
    }, this.limits.tickMs);
    this.timer.unref?.();
  }

  // ---------------------------------------------------------------- events and binding

  /** One normalized `im.message.receive_v1`. Resolves once the message is durable, so the caller may ack it. */
  async onMessage(botId: string, msg: FeishuInboundMessage): Promise<string> {
    const binding = getFeishuBinding(this.deps.db, botId);
    if (!binding) return 'no_binding';
    const verdict = judgeFeishuMessage(binding, msg);
    if (verdict.kind === 'ignore') return verdict.reason;
    // An accepted message is stored before anything is awaited, so concurrent events keep their arrival order;
    // its sender's name is looked up by the intake lane.
    const memberName = () => this.memberName(binding.appId, msg.chatId, msg.senderOpenId);
    const chatInfo = () => this.requireTransport().chatInfo(binding.appId, msg.chatId);
    if (verdict.kind === 'candidate') {
      return await recordCandidate(this.deps.db, botId, msg, this.now, memberName, chatInfo);
    }
    // The binding @ with words in it is simply the first message; a bare @ gets a confirmation.
    const preset: Preset | undefined = msg.text
      ? undefined
      : msg.unsupported || msg.attachments > 0
        ? 'unsupported'
        : verdict.kind === 'bind'
          ? 'bound'
          : 'empty';
    const body = msg.text && msg.attachments > 0 ? `${msg.text}\n（另附图片或文件 ${msg.attachments} 个，暂时看不到）` : msg.text;
    const first = { messageId: msg.messageId, senderOpenId: msg.senderOpenId, body, preset };
    if (verdict.kind === 'bind') {
      const same = sameFeishuBinding(this.deps.db, botId);
      const name = await memberName();
      if (!same()) return 'lost';
      const res = await bindAsOwner(this.deps.db, botId, msg, name, this.now, chatInfo, first);
      if (res.kind === 'bound') this.kick(botId);
      return res.kind === 'refused' ? res.refusal : res.kind;
    }
    const fresh = insertFeishuMessage(this.deps.db, { ...first, botId, chatId: msg.chatId, epoch: binding.epoch, now: this.now() });
    this.kick(botId);
    return fresh ? 'accepted' : 'duplicate';
  }

  candidates(botId: string): FeishuCandidateView[] {
    return candidateViews(this.deps.db, botId, this.now());
  }

  /** Web: the logged-in user picked a candidate ("this is me" / "make owner"). */
  async confirmCandidate(botId: string, messageId: string): Promise<FeishuBindResult['kind'] | 'external_group' | 'chat_unreadable'> {
    const binding = getFeishuBinding(this.deps.db, botId);
    if (!binding) return 'gone';
    const res = await confirmCandidate(this.deps.db, botId, messageId, this.now, (chatId) =>
      this.requireTransport().chatInfo(binding.appId, chatId),
    );
    if (res.kind === 'bound') this.kick(botId);
    return res.kind === 'refused' ? res.refusal : res.kind;
  }

  rejectCandidate(botId: string, messageId: string): boolean {
    return deleteFeishuCandidate(this.deps.db, botId, messageId);
  }

  /**
   * The bot was removed from the bound group, or the group was disbanded (1c calls this from the two chat events).
   * Another group never suspends anything. Queued messages are withdrawn; a turn that is already running finishes,
   * but nothing more is sent to the group. The web can rebind to a new group from here without a new app.
   */
  onGroupLost(botId: string, chatId: string, reason: FeishuGroupLost): boolean {
    const suspended = suspendFeishuBinding(this.deps.db, botId, chatId, FEISHU_GROUP_LOST_TEXT[reason], this.now());
    if (suspended) void this.dropStaleOrLater(botId);
    return suspended;
  }

  /**
   * Web: change group, or change owner; from `active` and from `suspended`. Nothing accepted under the old binding
   * runs or is sent afterwards. While already waiting this changes nothing. `false` = the bot has no binding.
   */
  async rebind(botId: string, changeOwner: boolean): Promise<boolean> {
    if (startFeishuRebind(this.deps.db, botId, changeOwner, this.now())) await this.dropStaleOrLater(botId);
    return getFeishuBinding(this.deps.db, botId) !== undefined;
  }

  /**
   * Web: unbind. The caller (1c) closes the connection and deletes the app secret. The binding is taken out of
   * service first, so nothing is submitted or sent while the queue is withdrawn; when that fails, it can be retried.
   */
  async unbind(botId: string): Promise<void> {
    const binding = getFeishuBinding(this.deps.db, botId);
    if (binding) suspendFeishuBinding(this.deps.db, botId, binding.chatId, '', this.now());
    await this.dropStale(botId);
    this.forgetBot(botId);
  }

  /** The bot is being deleted: its conversations go anyway, so only the rows. */
  forgetBot(botId: string): void {
    deleteFeishuBot(this.deps.db, botId);
    this.boundBots.delete(botId);
    this.retry.clear(botId);
    if (this.boundBots.size > 0 || !this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  // ---------------------------------------------------------------- work of an earlier owner or group

  /** Replies go only to the group, owner and epoch the message was accepted under. */
  private bindingFor(row: FeishuMessageRecord) {
    const b = getFeishuBinding(this.deps.db, row.botId);
    return b && b.status === 'active' && b.epoch === row.epoch && b.chatId === row.chatId ? b : undefined;
  }

  /** Every unfinished row the current binding does not cover: all of them while it is waiting or suspended. */
  private async dropStale(botId: string): Promise<void> {
    const stale = listFeishuMessages(this.deps.db, botId, ['received', 'submitted', 'ready']).filter((row) => !this.bindingFor(row));
    for (const row of stale) await this.drop(row);
  }

  /** The rows stay open until this succeeded, and the delivery lane tries again. */
  private async dropStaleOrLater(botId: string): Promise<void> {
    this.retry.clear(botId);
    await this.dropStale(botId).catch((error) => {
      log.warn('feishu could not withdraw every queued message; retrying', errorMessage(error));
      this.kick(botId);
    });
  }

  /**
   * Withdrawn first, marked afterwards: a crash in between leaves an open row, which the next start drops again. An
   * ACP wake stops being actionable with the binding. A running turn finishes, but its reply is not sent.
   */
  private async drop(row: FeishuMessageRecord): Promise<void> {
    if (row.status === 'submitted' && row.engine === 'native') {
      const { rec } = await this.submission(row);
      if (rec?.status === 'queued') await this.deps.harness().abortSubmission(rec.id, ctx);
    }
    updateFeishuMessage(this.deps.db, row, { status: row.status }, { status: 'dropped' });
  }

  /**
   * A new owner means a new topic: the history holds messages labelled `role="主人"` for somebody who no longer is,
   * and approvals they gave. A prompt line declaring them void would be advisory; a fresh context is not. The mark
   * was written together with the owner; until it is cleared here, nothing of the new owner runs.
   */
  private async openPendingTopic(botId: string): Promise<void> {
    const binding = getFeishuBinding(this.deps.db, botId);
    if (!binding?.topicPending || binding.status !== 'active') return;
    this.retry.opening(botId, this.now());
    await this.dropStale(botId);
    const dm = await this.deps.ensureDmThread(botId);
    await this.deps.resetThread(String(dm.id));
    clearFeishuTopicPending(this.deps.db, botId, binding.epoch, FEISHU_TOPIC_OVERDUE_TEXT);
    this.retry.clear(botId);
  }

  // ---------------------------------------------------------------- inbound

  /** A bot in the trash keeps its binding and its rows, and nothing touches them until it is restored or purged. */
  private botExists(botId: string): boolean {
    return this.deps.store.getBot(botId) !== undefined;
  }

  private kick(botId: string): void {
    if (!this.botExists(botId)) {
      this.retry.clear(botId);
      return;
    }
    this.lane(`in:${botId}`, botId, () => this.intake(botId));
    this.lane(`out:${botId}`, botId, () => this.deliver(botId));
  }

  private lane(key: string, botId: string, pass: () => Promise<void>): void {
    if (this.stopping) return;
    const running = this.lanes.get(key);
    if (running) {
      running.dirty = true;
      return;
    }
    const lane = { running: Promise.resolve(), dirty: false };
    this.lanes.set(key, lane);
    lane.running = (async () => {
      do {
        lane.dirty = false;
        await pass().catch((error) => {
          if (!this.stopping && this.botExists(botId)) log.warn(`lane ${key} failed`, errorMessage(error));
        });
      } while (lane.dirty && !this.stopping);
      this.lanes.delete(key);
    })();
  }

  /**
   * Strictly one message at a time: slow enrichment of the first must not let the second overtake it. A failed
   * submission goes back to `received` and is retried with the same request id; later messages wait behind it.
   */
  private async intake(botId: string): Promise<void> {
    const later = (what: string, error: unknown) => {
      if (!this.boundBots.has(botId) || !this.botExists(botId)) return;
      const message = errorMessage(error);
      if (this.retry.failed(botId, this.now(), message)) log.warn(what, message);
    };
    for (;;) {
      if (this.stopping || !this.botExists(botId) || this.retry.waiting(botId, this.now())) return;
      try {
        await this.openPendingTopic(botId);
      } catch (error) {
        return later('feishu could not open the new topic for a new owner; retrying before anything runs', error);
      }
      const row = listFeishuMessages(this.deps.db, botId, ['received'])[0];
      if (!row) return;
      const binding = this.bindingFor(row);
      if (!binding) {
        await this.drop(row);
        continue;
      }
      if (binding.topicPending) continue;
      if (this.expireReceived(row)) continue;
      const name = await this.memberName(binding.appId, row.chatId, row.senderOpenId);
      if (name) updateFeishuOwnerName(this.deps.db, botId, row.senderOpenId, name);
      const bot = this.deps.store.getBot(botId);
      if (this.stopping || !bot) return;
      // The engine is fixed here: switching the bot between native and ACP later does not change how this row is read.
      const engine = bot.acpAgentId?.trim() ? 'acp' : 'native';
      if (!updateFeishuMessage(this.deps.db, row, { status: 'received' }, { status: 'submitted', submittedAt: this.now(), engine, senderName: name })) continue;
      const fresh = getFeishuMessage(this.deps.db, botId, row.messageId);
      if (!fresh) continue;
      try {
        await this.submit(fresh);
        this.retry.clear(botId);
      } catch (error) {
        updateFeishuMessage(this.deps.db, fresh, { status: 'submitted', gen: fresh.gen }, { status: 'received' });
        return later('feishu submit failed; retrying with the same request id', error);
      }
    }
  }

  /** The binding this row may still run under; read after every wait, right before the row is handed over. */
  private runnable(row: FeishuMessageRecord) {
    const now = getFeishuMessage(this.deps.db, row.botId, row.messageId);
    const binding = this.bindingFor(row);
    return now?.status === 'submitted' && now.gen === row.gen && binding && !binding.topicPending ? binding : undefined;
  }

  /**
   * Idempotent: the request id comes from bot, message and generation, so a repeat finds the first submission. Does
   * nothing for a row that was dropped or replaced meanwhile.
   */
  private async submit(row: FeishuMessageRecord): Promise<void> {
    const key = feishuRequestId(row);
    this.submitting.add(key);
    try {
      const dm = await this.deps.ensureDmThread(row.botId);
      const dmId = String(dm.id);
      this.deps.subscribe(dmId);
      await this.deps.refreshBeforeDispatch(dmId);
      const binding = this.runnable(row);
      const bot = this.deps.store.getBot(row.botId);
      if (!binding || !bot) return;
      const { role, sender, content } = renderFeishuMessage({
        senderOpenId: row.senderOpenId,
        ownerOpenId: binding.ownerOpenId,
        ownerName: binding.ownerName,
        name: row.senderName,
        text: row.body,
      });
      const data = { messageId: row.messageId, sender, role, text: row.body, at: this.now() };
      if (row.engine === 'acp') {
        await this.deps.deliverAcpFeishuMessage({
          sourceId: feishuSourceId(row.botId, row.messageId),
          conversation: dm,
          conversationId: dmId,
          bot,
          modelPrompt: content,
          displayText: `飞书 · ${sender}：${row.body}`,
          deferredEntry: { kind: ENTRY_KIND, requestId: key, data },
        });
      } else {
        await dm.submit({ type: 'input', whenBusy: 'followUp', requestId: key, content, entry: { kind: ENTRY_KIND, data } }, ctx);
        // Rebound while the submission was being written: its queue entry may have been missed by the clean-up.
        if (!this.bindingFor(row)) await this.drop(row);
      }
    } finally {
      this.submitting.delete(key);
    }
  }

  // ---------------------------------------------------------------- system withdrawal (the receipt ports)

  /** Written before the platform withdraws a queued input. A person cancelling one never comes through here. */
  markWithdrawn(requestId: string): void {
    this.setWithdrawn(requestId, this.now());
  }

  clearWithdrawn(requestId: string): void {
    this.setWithdrawn(requestId, 0);
  }

  async recoverWithdrawn(requestId: string): Promise<'handled' | 'not_receipt'> {
    const row = this.byRequest(requestId);
    if (!row) return 'not_receipt';
    if (feishuRequestId(row) === requestId && row.status === 'submitted') await this.nextGeneration(row);
    return 'handled';
  }

  private byRequest(requestId: string): FeishuMessageRecord | undefined {
    if (!isFeishuRequestId(requestId)) return undefined;
    const key = splitFeishuSourceId(requestId.slice(REQUEST_PREFIX.length).replace(/:r\d+$/, ''));
    return key ? getFeishuMessage(this.deps.db, ...key) : undefined;
  }

  private setWithdrawn(requestId: string, at: number): void {
    const row = this.byRequest(requestId);
    if (row && feishuRequestId(row) === requestId) setFeishuWithdrawn(this.deps.db, row.botId, row.messageId, row.gen, at);
  }

  private async nextGeneration(row: FeishuMessageRecord): Promise<void> {
    if (!this.runnable(row) || !updateFeishuMessage(this.deps.db, row, { status: 'submitted', gen: row.gen }, { gen: row.gen + 1, withdrawnAt: 0 })) return;
    const fresh = getFeishuMessage(this.deps.db, row.botId, row.messageId);
    if (fresh) await this.submit(fresh);
  }

  /** Boot: decide every `submitted` row whose submission may have been cut off by the restart. */
  private async recoverSubmitted(row: FeishuMessageRecord): Promise<void> {
    try {
      const { rec } = await this.submission(row);
      const pendingWake = row.engine === 'acp' && hasAcpPendingWake(this.deps.db, 'feishu', feishuSourceId(row.botId, row.messageId));
      const neverRan = rec?.type === 'input' && rec.status === 'unanswered' && rec.reason === 'aborted' && rec.entry === undefined;
      if (!rec && !pendingWake) await this.submit(row); // died between the row update and the submission
      else if (row.withdrawnAt > 0 && neverRan) await this.nextGeneration(row);
      // The mark is written before the withdrawal, so a mark without one means the withdrawal never happened.
      else if (row.withdrawnAt > 0) this.clearWithdrawn(feishuRequestId(row));
    } catch (error) {
      log.warn('feishu boot recovery failed for one message', errorMessage(error));
    }
  }

  // ---------------------------------------------------------------- outcome

  private async submission(row: FeishuMessageRecord): Promise<{ dm: Conversation; rec: SubmissionRecord | undefined }> {
    const dm = await this.deps.ensureDmThread(row.botId);
    const rec = await dm.commit(async (tx) => tx.submissionByRequest(dm.id, feishuRequestId(row)), ctx);
    return { dm, rec };
  }

  private async outcomeOf(row: FeishuMessageRecord): Promise<FeishuSettled | undefined> {
    const { dm, rec } = await this.submission(row);
    const acp = row.engine === 'acp';
    if (acp ? rec?.entry === undefined : rec === undefined || rec.status === 'queued') return await this.whileQueued(row, rec, dm);
    if (!rec) return undefined;
    if (acp) {
      const settled = await readAcpTurn(dm, rec.entry!, feishuRequestId(row));
      if (settled) return settled;
      if (!this.deps.hasActiveAcpRun(String(dm.id))) return { outcome: 'interrupted', text: '' };
      await this.approvalNotice(row, dm, rec);
      return undefined;
    }
    const settled = await readNativeOutcome(dm, rec);
    if (!settled) await this.approvalNotice(row, dm, rec);
    if (settled !== 'withdrawn') return settled;
    // Only a system mark allows another try; without one a person cancelled it.
    const fresh = getFeishuMessage(this.deps.db, row.botId, row.messageId);
    if (!fresh || fresh.gen !== row.gen) return undefined;
    if (fresh.withdrawnAt === 0) return { outcome: 'cancelled', text: '' };
    if (this.staleMark(fresh, dm)) await this.nextGeneration(fresh);
    return undefined;
  }

  private staleMark(row: FeishuMessageRecord, dm: Conversation): boolean {
    return row.withdrawnAt > 0 && this.now() - row.withdrawnAt > this.limits.withdrawGraceMs && !this.deps.isRecovering(String(dm.id));
  }

  /** The running message itself has been parked on an approval card of its own for a while. */
  private async approvalNotice(row: FeishuMessageRecord, dm: Conversation, rec: SubmissionRecord): Promise<void> {
    if (row.noticeAt !== 0 || rec.entry === undefined || this.now() - row.submittedAt <= this.limits.noticeMs) return;
    const since = await parkedOnApprovalSince(this.deps.db, dm, rec.entry, row.engine === 'acp' ? 'acp' : 'native');
    if (since !== undefined && this.now() - since > this.limits.noticeMs) await this.notice(row, FEISHU_APPROVAL_NOTICE);
  }

  /** At most one notice per message, one attempt: a lost notice is not worth a retry. */
  private async notice(row: FeishuMessageRecord, text: string): Promise<void> {
    const binding = this.bindingFor(row);
    if (!binding || !this.transport) return;
    if (!updateFeishuMessage(this.deps.db, row, { status: row.status, gen: row.gen }, { noticeAt: this.now() })) return;
    const uuid = feishuUuid(row.botId, row.messageId, 'w');
    await within(this.transport.send({ appId: binding.appId, chatId: row.chatId, replyTo: row.messageId, uuid, markdown: text }), this.limits.sendMs)
      .catch((error) => log.warn('feishu notice not sent', errorMessage(error)));
  }

  /** A blocked head (long run, approval card) must not leave later messages silent for ever. */
  private async whileQueued(row: FeishuMessageRecord, rec: SubmissionRecord | undefined, dm: Conversation): Promise<FeishuSettled | undefined> {
    const acp = row.engine === 'acp';
    if (row.withdrawnAt > 0 && this.staleMark(row, dm)) this.clearWithdrawn(feishuRequestId(row));
    // Nothing anywhere for this request: submit again with the same id (idempotent).
    const missing =
      rec === undefined &&
      !this.submitting.has(feishuRequestId(row)) &&
      (!acp || !hasAcpPendingWake(this.deps.db, 'feishu', feishuSourceId(row.botId, row.messageId)));
    if (missing && row.withdrawnAt === 0) {
      await this.submit(row);
      return undefined;
    }
    if (this.waited(row) > this.limits.queueMaxMs) {
      // ACP: leaving `submitted` makes the persisted wake non-actionable, so it is dropped instead of run.
      if (acp) return { outcome: 'expired', text: '' };
      if (rec && (await this.deps.harness().abortSubmission(rec.id, ctx)) === 'aborted') return { outcome: 'expired', text: '' };
      return undefined;
    }
    await this.queuedNotice(row);
    return undefined;
  }

  /** Counted from the arrival, whether the wait is before or after the submission. */
  private waited(row: FeishuMessageRecord): number {
    return this.now() - row.createdAt;
  }

  private async queuedNotice(row: FeishuMessageRecord): Promise<void> {
    if (row.noticeAt === 0 && this.waited(row) > this.limits.noticeMs) await this.notice(row, FEISHU_QUEUED_NOTICE);
  }

  /** Not submitted in time (no new topic, failing submissions, bot in the trash): it is answered, never run. */
  private expireReceived(row: FeishuMessageRecord): boolean {
    if (this.waited(row) <= this.limits.queueMaxMs) return false;
    return updateFeishuMessage(this.deps.db, row, { status: 'received' }, { status: 'ready', outcome: 'expired', readyAt: this.now() });
  }

  /** The new owner's messages are waiting for a topic that does not open: say so on the web. */
  private noteTopicOverdue(botId: string): void {
    const since = this.retry.openingSince(botId);
    if (since === undefined || this.now() - since < this.limits.topicOverdueMs) return;
    setFeishuTopicError(this.deps.db, botId, FEISHU_TOPIC_OVERDUE_TEXT);
  }

  // ---------------------------------------------------------------- outbound

  private async deliver(botId: string): Promise<void> {
    this.noteTopicOverdue(botId);
    let earlierOpen = false;
    for (const listed of listFeishuMessages(this.deps.db, botId, ['received', 'submitted', 'ready'])) {
      if (this.stopping || !this.botExists(botId)) return;
      let row = getFeishuMessage(this.deps.db, botId, listed.messageId);
      if (!row) continue;
      if (!this.bindingFor(row)) {
        await this.drop(row);
        continue;
      }
      if (row.status === 'received') {
        // The intake lane submits it; here it is only told about the wait, or given up.
        if (!this.expireReceived(row)) {
          await this.queuedNotice(row);
          continue;
        }
        row = getFeishuMessage(this.deps.db, botId, row.messageId);
        if (!row) continue;
      }
      if (row.status === 'submitted') {
        const settled = await this.outcomeOf(row);
        if (settled) {
          updateFeishuMessage(this.deps.db, row, { status: 'submitted', gen: row.gen }, {
            status: 'ready', outcome: settled.outcome, replyText: settled.text, readyAt: this.now(),
          });
        }
        row = getFeishuMessage(this.deps.db, botId, row.messageId);
        if (!row) continue;
      }
      const mayPass = !earlierOpen || this.now() - row.readyAt >= this.limits.orderGraceMs;
      // Parts of one reply go out back to back.
      while (this.transport && row.status === 'ready' && row.nextAttemptAt <= this.now() && mayPass && !this.stopping) {
        const before = `${row.partsSent}:${row.asNewMessage}:${row.attempts}:${row.status}`;
        await this.sendPart(row, this.transport);
        const next = getFeishuMessage(this.deps.db, botId, row.messageId);
        if (!next || `${next.partsSent}:${next.asNewMessage}:${next.attempts}:${next.status}` === before) break;
        row = next;
      }
      if (row.status === 'submitted' || row.status === 'ready') earlierOpen = true;
    }
  }

  private async sendPart(claimedFrom: FeishuMessageRecord, transport: FeishuTransport): Promise<void> {
    const db = this.deps.db;
    const windowClosed = claimedFrom.firstSentAt > 0 && this.now() - claimedFrom.firstSentAt >= this.limits.uuidWindowMs;
    if (claimedFrom.ambiguous && windowClosed) {
      updateFeishuMessage(db, claimedFrom, { status: 'ready' }, { status: 'unknown' });
      return;
    }
    const claimed = updateFeishuMessage(db, claimedFrom, { status: 'ready' }, {
      status: 'sending',
      attempts: claimedFrom.attempts + 1,
      firstSentAt: claimedFrom.firstSentAt || this.now(),
    });
    if (!claimed) return;
    const row = getFeishuMessage(db, claimedFrom.botId, claimedFrom.messageId)!;
    const binding = this.bindingFor(row);
    if (!binding) {
      updateFeishuMessage(db, row, { status: 'sending' }, { status: 'dropped' });
      return;
    }
    const parts = renderFeishuReply(row, { openId: binding.ownerOpenId, name: binding.ownerName }, this.limits);
    const index = Math.min(row.partsSent, parts.length - 1);
    const asNew = row.asNewMessage;
    const markdown = asNew
      ? `回复 ${feishuDisplayName(row.senderName, '群成员')} 的消息（原消息已撤回）：\n${parts[index]}`
      : parts[index]!;
    try {
      await within(transport.send({
        appId: binding.appId,
        chatId: row.chatId,
        ...(asNew ? {} : { replyTo: row.messageId }),
        uuid: feishuUuid(row.botId, row.messageId, `${index}${asNew ? ':n' : ''}`),
        markdown,
      }), this.limits.sendMs);
      if (index + 1 < parts.length) {
        updateFeishuMessage(db, row, { status: 'sending' }, {
          status: 'ready', partsSent: index + 1, attempts: 0, ambiguous: false, firstSentAt: 0, nextAttemptAt: 0,
        });
      } else {
        updateFeishuMessage(db, row, { status: 'sending' }, { status: 'sent', partsSent: parts.length });
      }
    } catch (error) {
      const message = errorMessage(error);
      const rejected = error instanceof FeishuSendRejected ? error : undefined;
      if (rejected?.kind === 'withdrawn' && !asNew) {
        // The original message is gone: the rest goes out as ordinary messages that say whom they answer.
        updateFeishuMessage(db, row, { status: 'sending' }, {
          status: 'ready', asNewMessage: true, attempts: 0, ambiguous: false, firstSentAt: 0, nextAttemptAt: 0,
        });
        return;
      }
      const ambiguous = row.ambiguous || !rejected;
      const wait = this.limits.backoffMs[row.attempts - 1];
      if ((rejected && rejected.kind !== 'retry') || wait === undefined) {
        updateFeishuMessage(db, row, { status: 'sending' }, { status: ambiguous ? 'unknown' : 'failed', error: message });
        if (rejected && rejected.kind !== 'retry') await this.checkGroupStillThere(row, binding.appId, transport);
        return;
      }
      updateFeishuMessage(db, row, { status: 'sending' }, { status: 'ready', ambiguous, nextAttemptAt: this.now() + wait, error: message });
    }
  }

  /** Feishu refused for good: ask once whether the group was disbanded, in case that event was missed. */
  private async checkGroupStillThere(row: FeishuMessageRecord, appId: string, transport: FeishuTransport): Promise<void> {
    const chat = await within(transport.chatInfo(appId, row.chatId), this.limits.sendMs).catch(() => undefined);
    if (chat?.chatStatus?.startsWith('dissolved') && this.bindingFor(row)) this.onGroupLost(row.botId, row.chatId, 'chat_disbanded');
  }

  // ---------------------------------------------------------------- helpers

  private requireTransport(): FeishuTransport {
    if (!this.transport) throw new Error('feishu transport is not connected');
    return this.transport;
  }

  private async memberName(appId: string, chatId: string, openId: string): Promise<string> {
    if (!this.transport) return '';
    return await within(this.transport.memberName(appId, chatId, openId), this.limits.memberNameMs).catch(() => '');
  }
}

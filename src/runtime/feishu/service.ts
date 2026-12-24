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
import { hasPendingApprovalsForConversation } from '../../db/approvals.js';
import {
  deleteFeishuBot,
  deleteFeishuCandidate,
  feishuSourceId,
  getFeishuBinding,
  getFeishuMessage,
  insertFeishuMessage,
  listFeishuBindings,
  listFeishuBotsWithOpenMessages,
  listFeishuMessages,
  resetFeishuSendingOnBoot,
  setFeishuWithdrawn,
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
  candidateViews,
  confirmCandidate,
  FEISHU_GROUP_LOST_TEXT,
  judgeFeishuMessage,
  recordCandidate,
  type FeishuBindResult,
  type FeishuCandidateView,
  type FeishuGroupLost,
  type FeishuIgnoreReason,
} from './binding.js';
import { readAcpTurn, readNativeOutcome, type FeishuSettled } from './outcome.js';
import { FEISHU_APPROVAL_NOTICE, FEISHU_QUEUED_NOTICE, feishuUuid, renderFeishuReply } from './reply.js';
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
  intakeRetryMs: 2_000,
  partChars: 4_000,
  maxParts: 5,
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
  return `${REQUEST_PREFIX}${row.botId}:${row.messageId}${row.gen > 0 ? `:r${row.gen}` : ''}`;
}

/** Message ids never contain `:`, bot ids might: split at the last one. */
function parseRequestId(requestId: string): { botId: string; messageId: string } | undefined {
  if (!requestId.startsWith(REQUEST_PREFIX)) return undefined;
  const body = requestId.slice(REQUEST_PREFIX.length).replace(/:r\d+$/, '');
  const at = body.lastIndexOf(':');
  return at > 0 ? { botId: body.slice(0, at), messageId: body.slice(at + 1) } : undefined;
}

export function isFeishuRequestId(requestId: string): boolean {
  return requestId.startsWith(REQUEST_PREFIX);
}

type Preset = 'bound' | 'empty' | 'unsupported';

export class FeishuService {
  readonly limits: FeishuLimits;
  private readonly now: () => number;
  private transport?: FeishuTransport;
  private readonly lanes = new Map<string, { running?: Promise<void>; dirty: boolean }>();
  private readonly submitting = new Set<string>();
  private readonly intakeRetryAt = new Map<string, number>();
  private readonly boundBots = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private started = false;
  private stopping = false;
  /** Ignored mentions by reason. Another group only ever counts here. */
  readonly ignored = new Map<FeishuIgnoreReason, number>();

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
   * Before the HTTP listener opens, after ACP wakes were recovered. Without any binding this reads one table and
   * returns: no timer, nothing else.
   */
  async start(): Promise<void> {
    this.started = true;
    for (const b of listFeishuBindings(this.deps.db)) this.boundBots.add(b.botId);
    if (this.boundBots.size === 0) return;
    resetFeishuSendingOnBoot(this.deps.db);
    for (const botId of this.boundBots) {
      for (const row of listFeishuMessages(this.deps.db, botId, ['submitted'])) await this.recoverSubmitted(row);
    }
    this.arm();
    for (const botId of listFeishuBotsWithOpenMessages(this.deps.db)) this.kick(botId);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await Promise.all([...this.lanes.values()].map((lane) => lane.running));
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
    if (verdict.kind === 'ignore') {
      this.ignored.set(verdict.reason, (this.ignored.get(verdict.reason) ?? 0) + 1);
      return verdict.reason;
    }
    // An accepted message is stored before anything is awaited, so concurrent events keep their arrival order;
    // its sender's name is looked up by the intake lane.
    const chatInfo = () => this.requireTransport().chatInfo(binding.appId, msg.chatId);
    if (verdict.kind === 'candidate') {
      const name = await this.memberName(binding.appId, msg.chatId, msg.senderOpenId);
      return await recordCandidate(this.deps.db, botId, msg, name, this.now, chatInfo);
    }
    if (verdict.kind === 'bind') {
      const name = await this.memberName(binding.appId, msg.chatId, msg.senderOpenId);
      const res = await bindAsOwner(this.deps.db, botId, msg, name, this.now, chatInfo);
      if (res.kind !== 'bound') return res.kind === 'refused' ? res.refusal : res.kind;
      await this.afterBound(botId, res);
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
    const fresh = this.ingest(botId, { messageId: msg.messageId, chatId: msg.chatId, senderOpenId: msg.senderOpenId, body, preset });
    if (verdict.kind === 'bind') return 'bound';
    return fresh ? 'accepted' : 'duplicate';
  }

  candidates(botId: string): FeishuCandidateView[] {
    return candidateViews(this.deps.db, botId, this.now());
  }

  /**
   * Web: the logged-in user picked a candidate ("this is me" / "make owner"). The group gets a short confirmation
   * on that message; its words are not run, because the pick may come a while later.
   */
  async confirmCandidate(botId: string, messageId: string): Promise<FeishuBindResult['kind'] | 'external_group' | 'chat_unreadable'> {
    const binding = getFeishuBinding(this.deps.db, botId);
    if (!binding) return 'gone';
    const res = await confirmCandidate(this.deps.db, botId, messageId, this.now, (chatId) =>
      this.requireTransport().chatInfo(binding.appId, chatId),
    );
    if (res.kind === 'refused') return res.refusal;
    if (res.kind !== 'bound' || !res.candidate) return res.kind;
    await this.afterBound(botId, res);
    const c = res.candidate;
    this.ingest(botId, { messageId, chatId: c.chatId, senderOpenId: c.senderOpenId, body: '', preset: 'bound' });
    return 'bound';
  }

  rejectCandidate(botId: string, messageId: string): boolean {
    return deleteFeishuCandidate(this.deps.db, botId, messageId);
  }

  /**
   * The bot was removed from the bound group, or the group was disbanded (1c calls this from the two chat events).
   * Another group never suspends anything. Replies still waiting are dropped when their turn comes; the web can
   * rebind to a new group from here without a new app.
   */
  onGroupLost(botId: string, chatId: string, reason: FeishuGroupLost): boolean {
    const suspended = suspendFeishuBinding(this.deps.db, botId, chatId, FEISHU_GROUP_LOST_TEXT[reason], this.now());
    if (suspended) this.kick(botId);
    return suspended;
  }

  /**
   * Web: change group, or change owner; allowed from `active` and from `suspended`. Nothing accepted under the old
   * binding runs or is sent afterwards.
   */
  async rebind(botId: string, changeOwner: boolean): Promise<boolean> {
    if (!startFeishuRebind(this.deps.db, botId, changeOwner, this.now())) return false;
    await this.dropUnfinished(botId);
    return true;
  }

  /** Web: unbind. The caller (1c) closes the connection and deletes the app secret. */
  async unbind(botId: string): Promise<void> {
    await this.dropUnfinished(botId);
    deleteFeishuBot(this.deps.db, botId);
    this.boundBots.delete(botId);
  }

  /** The bot is being deleted: its conversations go anyway, so only the rows. */
  forgetBot(botId: string): void {
    deleteFeishuBot(this.deps.db, botId);
    this.boundBots.delete(botId);
  }

  /**
   * A new owner means a new topic: the history holds messages labelled `role="主人"` for somebody who no longer is,
   * and approvals they gave. A prompt line declaring them void would be advisory; a fresh context is not.
   */
  private async afterBound(botId: string, res: Extract<FeishuBindResult, { kind: 'bound' }>): Promise<void> {
    await this.dropUnfinished(botId, res.epoch);
    const owner = getFeishuBinding(this.deps.db, botId)?.ownerOpenId ?? '';
    if (res.previousOwner && res.previousOwner !== owner) {
      const dm = await this.deps.ensureDmThread(botId);
      await this.deps.resetThread(String(dm.id));
    }
  }

  /** Rows of other epochs (all, while waiting) never run and are never sent. Queued native inputs are withdrawn. */
  private async dropUnfinished(botId: string, keepEpoch?: number): Promise<void> {
    for (const row of listFeishuMessages(this.deps.db, botId, ['received', 'submitted', 'ready'])) {
      if (row.epoch === keepEpoch) continue;
      if (!updateFeishuMessage(this.deps.db, row, { status: row.status }, { status: 'dropped' })) continue;
      // An ACP wake stops being actionable with the status; a running turn finishes, but its reply is not sent.
      if (row.status !== 'submitted' || row.engine !== 'native') continue;
      const { rec } = await this.submission(row);
      if (rec?.status === 'queued') await this.deps.harness().abortSubmission(rec.id, ctx);
    }
  }

  // ---------------------------------------------------------------- inbound

  /** `false` = Feishu delivered this message before (it re-pushes until acked). */
  private ingest(botId: string, msg: { messageId: string; chatId: string; senderOpenId: string; body: string; preset?: Preset }): boolean {
    const epoch = getFeishuBinding(this.deps.db, botId)?.epoch ?? 0;
    const fresh = insertFeishuMessage(this.deps.db, { botId, ...msg, epoch, now: this.now() });
    this.kick(botId);
    return fresh;
  }

  private kick(botId: string): void {
    this.lane(`in:${botId}`, () => this.intake(botId));
    this.lane(`out:${botId}`, () => this.deliver(botId));
  }

  private lane(key: string, pass: () => Promise<void>): void {
    if (this.stopping) return;
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { dirty: false };
      this.lanes.set(key, lane);
    }
    if (lane.running) {
      lane.dirty = true;
      return;
    }
    const current = lane;
    current.running = (async () => {
      do {
        current.dirty = false;
        await pass().catch((error) => {
          if (!this.stopping) log.warn(`lane ${key} failed`, errorMessage(error));
        });
      } while (current.dirty && !this.stopping);
      current.running = undefined;
    })();
  }

  /**
   * Strictly one message at a time: slow enrichment of the first must not let the second overtake it. A failed
   * submission goes back to `received` and is retried with the same request id; later messages wait behind it.
   */
  private async intake(botId: string): Promise<void> {
    for (;;) {
      if (this.stopping || this.now() < (this.intakeRetryAt.get(botId) ?? 0)) return;
      const row = listFeishuMessages(this.deps.db, botId, ['received'])[0];
      if (!row) return;
      const binding = getFeishuBinding(this.deps.db, botId);
      const name = binding ? await this.memberName(binding.appId, row.chatId, row.senderOpenId) : '';
      if (name) updateFeishuOwnerName(this.deps.db, botId, row.senderOpenId, name);
      if (this.stopping) return;
      const bot = this.deps.store.getBot(botId);
      if (!bot) {
        updateFeishuMessage(this.deps.db, row, { status: 'received' }, { status: 'dropped' });
        continue;
      }
      // The engine is fixed here: switching the bot between native and ACP later does not change how this row is read.
      const engine = bot.acpAgentId?.trim() ? 'acp' : 'native';
      if (!updateFeishuMessage(this.deps.db, row, { status: 'received' }, { status: 'submitted', submittedAt: this.now(), engine, senderName: name })) continue;
      const fresh = getFeishuMessage(this.deps.db, botId, row.messageId);
      if (!fresh) continue;
      try {
        await this.submit(fresh);
      } catch (error) {
        updateFeishuMessage(this.deps.db, fresh, { status: 'submitted', gen: fresh.gen }, { status: 'received' });
        this.intakeRetryAt.set(botId, this.now() + this.limits.intakeRetryMs);
        log.warn('feishu submit failed; retrying with the same request id', errorMessage(error));
        return;
      }
    }
  }

  /** Idempotent: the request id comes from bot, message and generation, so a repeat finds the first submission. */
  private async submit(row: FeishuMessageRecord): Promise<void> {
    const key = feishuRequestId(row);
    this.submitting.add(key);
    try {
      const binding = getFeishuBinding(this.deps.db, row.botId);
      const bot = this.deps.store.getBot(row.botId);
      if (!binding || !bot) throw new Error('feishu binding or bot is gone');
      const { role, sender, content } = renderFeishuMessage({
        senderOpenId: row.senderOpenId,
        ownerOpenId: binding.ownerOpenId,
        ownerName: binding.ownerName,
        name: row.senderName,
        text: row.body,
      });
      const data = { messageId: row.messageId, sender, role, text: row.body, at: this.now() };
      const dm = await this.deps.ensureDmThread(row.botId);
      const dmId = String(dm.id);
      this.deps.subscribe(dmId);
      await this.deps.refreshBeforeDispatch(dmId);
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
    const key = parseRequestId(requestId);
    return key ? getFeishuMessage(this.deps.db, key.botId, key.messageId) : undefined;
  }

  private setWithdrawn(requestId: string, at: number): void {
    const row = this.byRequest(requestId);
    if (row && feishuRequestId(row) === requestId) setFeishuWithdrawn(this.deps.db, row.botId, row.messageId, row.gen, at);
  }

  private async nextGeneration(row: FeishuMessageRecord): Promise<void> {
    if (!updateFeishuMessage(this.deps.db, row, { status: 'submitted', gen: row.gen }, { gen: row.gen + 1, withdrawnAt: 0 })) return;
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
    await this.approvalNotice(row, dm);
    if (!rec) return undefined;
    if (acp) {
      const settled = await readAcpTurn(dm, rec.entry!, feishuRequestId(row));
      if (settled) return settled;
      return this.deps.hasActiveAcpRun(String(dm.id)) ? undefined : { outcome: 'interrupted', text: '' };
    }
    const settled = await readNativeOutcome(dm, rec);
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

  /** The running message itself is parked on an approval card. */
  private async approvalNotice(row: FeishuMessageRecord, dm: Conversation): Promise<void> {
    if (row.noticeAt !== 0 || this.now() - row.submittedAt <= this.limits.noticeMs) return;
    if (!hasPendingApprovalsForConversation(this.deps.db, String(dm.id))) return;
    await this.notice(row, FEISHU_APPROVAL_NOTICE);
  }

  /** At most one notice per message, one attempt: a lost notice is not worth a retry. */
  private async notice(row: FeishuMessageRecord, text: string): Promise<void> {
    const binding = this.bindingFor(row);
    if (!binding || !this.transport) return;
    if (!updateFeishuMessage(this.deps.db, row, { status: 'submitted', gen: row.gen }, { noticeAt: this.now() })) return;
    await this.transport
      .send({ appId: binding.appId, chatId: row.chatId, replyTo: row.messageId, uuid: feishuUuid(row.botId, row.messageId, 'w'), markdown: text })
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
    const waited = this.now() - row.submittedAt;
    if (waited > this.limits.queueMaxMs) {
      // ACP: leaving `submitted` makes the persisted wake non-actionable, so it is dropped instead of run.
      if (acp) return { outcome: 'expired', text: '' };
      if (rec && (await this.deps.harness().abortSubmission(rec.id, ctx)) === 'aborted') return { outcome: 'expired', text: '' };
      return undefined;
    }
    if (waited > this.limits.noticeMs && row.noticeAt === 0) await this.notice(row, FEISHU_QUEUED_NOTICE);
    return undefined;
  }

  // ---------------------------------------------------------------- outbound

  /** Replies go only to the group, owner and epoch the message was accepted under. */
  private bindingFor(row: FeishuMessageRecord) {
    const b = getFeishuBinding(this.deps.db, row.botId);
    return b && b.status === 'active' && b.epoch === row.epoch && b.chatId === row.chatId ? b : undefined;
  }

  private async deliver(botId: string): Promise<void> {
    let earlierOpen = false;
    for (const listed of listFeishuMessages(this.deps.db, botId, ['submitted', 'ready'])) {
      if (this.stopping) return;
      let row = getFeishuMessage(this.deps.db, botId, listed.messageId);
      if (!row) continue;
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
      await transport.send({
        appId: binding.appId,
        chatId: row.chatId,
        ...(asNew ? {} : { replyTo: row.messageId }),
        uuid: feishuUuid(row.botId, row.messageId, `${index}${asNew ? ':n' : ''}`),
        markdown,
      });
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
        return;
      }
      updateFeishuMessage(db, row, { status: 'sending' }, { status: 'ready', ambiguous, nextAttemptAt: this.now() + wait, error: message });
    }
  }

  // ---------------------------------------------------------------- helpers

  private requireTransport(): FeishuTransport {
    if (!this.transport) throw new Error('feishu transport is not connected');
    return this.transport;
  }

  private async memberName(appId: string, chatId: string, openId: string): Promise<string> {
    if (!this.transport) return '';
    return await this.transport.memberName(appId, chatId, openId).catch(() => '');
  }
}

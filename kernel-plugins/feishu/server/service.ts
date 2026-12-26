/**
 * Feishu group messages in and replies out, one bot per app.
 *
 * Own tables inside `feishu.db` and submissions via `ctx.channels`; the webhook inbox is not involved.
 * Per bot there is one intake lane (strictly one message at a time, in arrival order) and one delivery lane
 * (settle and send in arrival order). A row moves `received -> submitted -> ready -> sending -> sent | failed | unknown`,
 * or to `dropped` once the binding it was accepted under is gone.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { KernelChannelService, KernelPersistedAcpWakeInput } from 'pi-bot/kernel';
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
  startFeishuRebind,
  suspendFeishuBinding,
  updateFeishuMessage,
  updateFeishuOwnerName,
  type FeishuBindingRecord,
  type FeishuMessageRecord,
} from './db.js';
import { checkBeforeSubmit, isAllowed } from './access.js';
import {
  bindAsOwner,
  CANDIDATE_TTL_MS,
  candidateViews,
  confirmCandidate,
  FEISHU_GROUP_LOST_TEXT,
  FEISHU_TOPIC_OVERDUE_TEXT,
  judgeFeishuMessage,
  recordCandidate,
  sameFeishuBinding,
  type FeishuBindResult,
  type FeishuCandidateView,
  type FeishuGroupLost,
} from './binding.js';
import { FeishuDelivery } from './delivery.js';
import type { FeishuHookContext, FeishuMediaPort, FeishuUploadsPort } from './hooks.js';
import { isStoredImage, nativeContent, savedImageLink, savedImagePath } from './images.js';
import { intakeOf } from './inbound.js';
import { FEISHU_LIMITS, type FeishuLimits } from './limits.js';
import { prepareImages } from './media-in.js';
import { sendToGroup, type FeishuGroupSendInput, type FeishuGroupSendResult } from './outbox.js';
import { renderFeishuMessage } from './prompt.js';
import { quoteOf } from './quote.js';
import { FEISHU_APPROVAL_NOTICE, FEISHU_QUEUED_NOTICE, type FeishuOutcome } from './reply.js';
import { feishuRequestId, parseFeishuRequestId } from './request-id.js';
import { FeishuIntakeRetry, within } from './retry.js';
import type { FeishuInboundMessage, FeishuTransport } from './transport.js';
import {
  errorMessage,
  FEISHU_ENTRY_KIND,
  FEISHU_LEGACY_WAKE_SOURCE_KIND,
  FEISHU_WAKE_SOURCE_KIND,
  noopLogger,
  type FeishuBotLookup,
  type FeishuLogger,
} from './types.js';

export { FEISHU_LIMITS, type FeishuLimits } from './limits.js';
export { feishuRequestId, isFeishuRequestId } from './request-id.js';

type Conversation = KernelPersistedAcpWakeInput['conversation'];
type SubmissionRec = NonNullable<Awaited<ReturnType<KernelChannelService['inspectSubmission']>>>['rec'];
type FeishuSettled = { outcome: FeishuOutcome; text: string };
type AcpBot = KernelPersistedAcpWakeInput['bot'];

export interface FeishuServiceDeps {
  db: DatabaseSync;
  store: FeishuBotLookup;
  uploads: FeishuUploadsPort;
  media: FeishuMediaPort;
  ensureDmThread: (botId: string) => Promise<Conversation>;
  subscribe: (conversationId: string) => void;
  refreshBeforeDispatch: (conversationId: string) => Promise<void>;
  submitNativeInput: KernelChannelService['submitNativeInput'];
  enqueuePersistedAcpWake: (input: KernelPersistedAcpWakeInput) => Promise<void>;
  hasPersistedAcpWake: (sourceKind: string, sourceId: string) => boolean;
  inspectSubmission: KernelChannelService['inspectSubmission'];
  readNativeOutcome: KernelChannelService['readNativeOutcome'];
  readAcpTurn: KernelChannelService['readAcpTurn'];
  abortSubmission: KernelChannelService['abortSubmission'];
  parkedOnApprovalSince: KernelChannelService['parkedOnApprovalSince'];
  hasActiveAcpRun: (conversationId: string) => boolean;
  isRecovering: (conversationId: string) => boolean;
  /** New topic for the main conversation (the owner changed). */
  resetThread: (conversationId: string) => Promise<void>;
  now?: () => number;
  limits?: Partial<FeishuLimits>;
  log?: FeishuLogger;
}

export class FeishuService {
  readonly limits: FeishuLimits;
  private readonly now: () => number;
  private readonly log: FeishuLogger;
  private transport?: FeishuTransport;
  /** Only lanes that are running right now. */
  private readonly lanes = new Map<string, { running: Promise<void>; dirty: boolean }>();
  private readonly submitting = new Set<string>();
  private readonly retry = new FeishuIntakeRetry(() => this.limits.intakeBackoffMs);
  private readonly boundBots = new Set<string>();
  private readonly hooks: FeishuHookContext;
  private readonly delivery: FeishuDelivery;
  private timer?: ReturnType<typeof setInterval>;
  private started = false;
  private stopping = false;
  /** Boot's `dropStaleOnBoot` already ran for this instance, so `start()` must not reset `sending` rows again. */
  private bootCleaned = false;

  private readonly deps: FeishuServiceDeps;

  constructor(deps: FeishuServiceDeps) {
    this.deps = deps;
    this.limits = { ...FEISHU_LIMITS, ...deps.limits };
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? noopLogger;
    this.hooks = {
      db: deps.db,
      store: deps.store,
      uploads: deps.uploads,
      media: deps.media,
      log: this.log,
      limits: this.limits,
      now: () => this.now(),
      transport: () => this.transport,
      stopping: () => this.stopping,
      bindingFor: (row) => this.bindingFor(row),
    };
    this.delivery = new FeishuDelivery({
      ...this.hooks,
      onGroupLost: (botId, chatId, reason) => void this.onGroupLost(botId, chatId, reason),
    });
  }

  /** Attaches the SDK-backed transport once a connection is up; until then nothing is sent. */
  attachTransport(transport: FeishuTransport | undefined): void {
    this.transport = transport;
    for (const botId of this.boundBots) {
      if (transport) this.retry.clear(botId);
      this.kick(botId);
    }
  }

  // ---------------------------------------------------------------- lifecycle

  /**
   * Before the harness resumes: what a crash left of an earlier owner or group is dropped, and its queued native
   * inputs are withdrawn, before anything can run them. Without any binding this reads one table and returns.
   */
  async dropStaleOnBoot(): Promise<void> {
    // Boot has done its stale-work pass on this instance. Whatever moves to `sending` between `onBeforeResume` and
    // `onReady` is genuinely in flight; `start()` must not reset it again (that would send the message twice).
    this.bootCleaned = true;
    const bindings = listFeishuBindings(this.deps.db);
    if (bindings.length === 0) return;
    resetFeishuSendingOnBoot(this.deps.db);
    for (const b of bindings.filter((x) => this.botExists(x.botId))) {
      await this.dropUnwanted(b.botId).catch((error) => this.log.warn('feishu boot cleanup failed', errorMessage(error)));
    }
  }

  /**
   * After ACP wakes were recovered. Without any binding this reads one table and returns: no timer, nothing else.
   */
  async start(): Promise<void> {
    this.started = true;
    // A disable→enable or hot reload builds a fresh service without a process restart, so `dropStaleOnBoot`
    // (`onBeforeResume`, boot only) never ran for this instance. Any row still marked `sending` belongs to a send
    // promise of the previous instance that no longer exists: reset it here exactly like boot does. At boot
    // (`bootCleaned`) the stale rows were already reset before the harness resumed; resetting again here would
    // clobber rows that legitimately moved to `sending` since (double-send).
    if (!this.bootCleaned) resetFeishuSendingOnBoot(this.deps.db);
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
      this.log.warn('feishu stopped while a call was still open; its message is recovered on the next start'));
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
    const verdict = judgeFeishuMessage(binding, msg, (openId) => isAllowed(this.deps.db, binding, openId));
    if (verdict.kind === 'ignore') return verdict.reason;
    const memberName = () => this.memberName(binding.appId, msg.chatId, msg.senderOpenId);
    const chatInfo = () => this.requireTransport().chatInfo(binding.appId, msg.chatId);
    if (verdict.kind === 'candidate') {
      return await recordCandidate(this.deps.db, botId, msg, this.now, memberName, chatInfo);
    }
    const first = intakeOf(msg, verdict.kind === 'bind');
    if (verdict.kind === 'bind') {
      const same = sameFeishuBinding(this.deps.db, botId);
      const name = await memberName();
      if (!same()) return this.acceptAfterBindRace(botId, binding, msg);
      const res = await bindAsOwner(this.deps.db, botId, msg, name, this.now, chatInfo, first);
      if (res.kind === 'bound') this.kick(botId);
      if (res.kind === 'lost') return this.acceptAfterBindRace(botId, binding, msg);
      return res.kind === 'refused' ? res.refusal : res.kind;
    }
    const fresh = insertFeishuMessage(this.deps.db, { ...first, botId, chatId: msg.chatId, epoch: binding.epoch, now: this.now() });
    this.kick(botId);
    return fresh ? 'accepted' : 'duplicate';
  }

  private acceptAfterBindRace(botId: string, initial: FeishuBindingRecord, msg: FeishuInboundMessage): string {
    const current = getFeishuBinding(this.deps.db, botId);
    if (
      !current ||
      current.status !== 'active' ||
      current.appId !== initial.appId ||
      current.epoch !== initial.epoch + 1 ||
      current.ownerOpenId !== initial.expectedOwnerOpenId
    ) {
      return 'lost';
    }
    const next = judgeFeishuMessage(current, msg, (openId) => isAllowed(this.deps.db, current, openId));
    if (next.kind !== 'accept') return 'lost';
    const fresh = insertFeishuMessage(this.deps.db, {
      ...intakeOf(msg, false),
      botId,
      chatId: msg.chatId,
      epoch: current.epoch,
      now: this.now(),
    });
    if (fresh) this.kick(botId);
    return fresh ? 'accepted' : 'duplicate';
  }

  /** `feishu_send`: a message of the bot's own, not a reply. */
  sendToGroup(input: FeishuGroupSendInput): Promise<FeishuGroupSendResult> {
    return sendToGroup(this.hooks, input);
  }

  candidates(botId: string): FeishuCandidateView[] {
    return candidateViews(this.deps.db, botId, this.now());
  }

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

  onGroupLost(botId: string, chatId: string, reason: FeishuGroupLost): boolean {
    const suspended = suspendFeishuBinding(this.deps.db, botId, chatId, FEISHU_GROUP_LOST_TEXT[reason], this.now());
    if (suspended) void this.dropStaleOrLater(botId);
    return suspended;
  }

  async rebind(botId: string, changeOwner: boolean): Promise<boolean> {
    if (startFeishuRebind(this.deps.db, botId, changeOwner, this.now())) await this.dropStaleOrLater(botId);
    return getFeishuBinding(this.deps.db, botId) !== undefined;
  }

  async unbind(botId: string): Promise<void> {
    const binding = getFeishuBinding(this.deps.db, botId);
    if (binding) suspendFeishuBinding(this.deps.db, botId, binding.chatId, '', this.now());
    await this.dropStale(botId);
    this.forgetBot(botId);
  }

  forgetBot(botId: string): void {
    deleteFeishuBot(this.deps.db, botId);
    this.boundBots.delete(botId);
    this.retry.clear(botId);
    if (this.boundBots.size > 0 || !this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  // ---------------------------------------------------------------- work of an earlier owner or group

  private bindingFor(row: FeishuMessageRecord) {
    const b = getFeishuBinding(this.deps.db, row.botId);
    return b && b.status === 'active' && b.epoch === row.epoch && b.chatId === row.chatId ? b : undefined;
  }

  private async dropStale(botId: string): Promise<void> {
    const stale = listFeishuMessages(this.deps.db, botId, ['received', 'submitted', 'ready']).filter((row) => !this.bindingFor(row));
    for (const row of stale) await this.drop(row);
  }

  async accessChanged(botId: string): Promise<void> {
    await this.dropUnwanted(botId).catch((error) => {
      this.log.warn('feishu could not withdraw every message after the access changed; retrying', errorMessage(error));
      this.kick(botId);
    });
  }

  private async dropUnwanted(botId: string): Promise<void> {
    await this.dropStale(botId);
    for (const row of listFeishuMessages(this.deps.db, botId, ['received', 'submitted'])) await this.dropIfDisallowed(row);
  }

  private async dropIfDisallowed(row: FeishuMessageRecord): Promise<boolean> {
    const binding = this.bindingFor(row);
    if (!binding || isAllowed(this.deps.db, binding, row.senderOpenId)) return false;
    if (row.engine !== '' && !(await this.withdrawUnstarted(row))) return false;
    return updateFeishuMessage(this.deps.db, row, { status: row.status, gen: row.gen }, { status: 'dropped' });
  }

  private async withdrawUnstarted(row: FeishuMessageRecord): Promise<boolean> {
    const { rec } = await this.submission(row);
    if (row.engine === 'acp') return rec?.entry === undefined;
    if (!rec) return !this.submitting.has(feishuRequestId(row));
    return rec.status === 'queued' && (await this.deps.abortSubmission(rec.id)) === 'aborted';
  }

  private async dropStaleOrLater(botId: string): Promise<void> {
    this.retry.clear(botId);
    await this.dropStale(botId).catch((error) => {
      this.log.warn('feishu could not withdraw every queued message; retrying', errorMessage(error));
      this.kick(botId);
    });
  }

  private async drop(row: FeishuMessageRecord): Promise<void> {
    if (row.status === 'submitted' && row.engine === 'native') {
      const { rec } = await this.submission(row);
      if (rec?.status === 'queued') await this.deps.abortSubmission(rec.id);
    }
    updateFeishuMessage(this.deps.db, row, { status: row.status }, { status: 'dropped' });
  }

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
          if (!this.stopping && this.botExists(botId)) this.log.warn(`lane ${key} failed`, errorMessage(error));
        });
      } while (lane.dirty && !this.stopping);
      this.lanes.delete(key);
    })();
  }

  private async intake(botId: string): Promise<void> {
    const later = (what: string, error: unknown) => {
      if (!this.boundBots.has(botId) || !this.botExists(botId)) return;
      const message = errorMessage(error);
      if (this.retry.failed(botId, this.now(), message)) this.log.warn(what, message);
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
      if (await this.dropIfDisallowed(row)) continue;
      try {
        const check = await checkBeforeSubmit(this.hooks, row, binding);
        if (check === 'later') return later('feishu group check is waiting for the connection', 'no transport');
        if (check !== 'run') {
          if (check === 'unreadable') {
            updateFeishuMessage(this.deps.db, row, { status: 'received' }, { status: 'ready', outcome: 'unreadable', readyAt: this.now() });
          } else {
            updateFeishuMessage(this.deps.db, row, { status: 'received' }, { status: 'dropped' });
          }
          continue;
        }
        if ((await prepareImages(this.hooks, row)) === 'later') return later('feishu images are not available yet', 'images');
      } catch (error) {
        return later('feishu message could not be prepared; retrying', error);
      }
      const name = await this.memberName(binding.appId, row.chatId, row.senderOpenId);
      if (name) updateFeishuOwnerName(this.deps.db, botId, row.senderOpenId, name);
      const bot = this.deps.store.getBot(botId);
      if (this.stopping || !bot) return;
      // The engine is fixed here: switching the bot between native and ACP later does not change how this row is read.
      const engine = bot.acpAgentId?.trim() ? 'acp' : 'native';
      if (!updateFeishuMessage(this.deps.db, row, { status: 'received' }, { status: 'submitted', submittedAt: this.now(), engine, senderName: name })) {
        continue;
      }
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

  private runnable(row: FeishuMessageRecord) {
    const now = getFeishuMessage(this.deps.db, row.botId, row.messageId);
    const binding = this.bindingFor(row);
    return now?.status === 'submitted' && now.gen === row.gen && binding && !binding.topicPending && isAllowed(this.deps.db, binding, row.senderOpenId)
      ? binding
      : undefined;
  }

  private async submit(row: FeishuMessageRecord): Promise<void> {
    const key = feishuRequestId(row);
    this.submitting.add(key);
    let handedOver = false;
    try {
      const dm = await this.deps.ensureDmThread(row.botId);
      const dmId = String(dm.id);
      this.deps.subscribe(dmId);
      await this.deps.refreshBeforeDispatch(dmId);
      const binding = this.runnable(row);
      const bot = this.deps.store.getBot(row.botId);
      if (!binding || !bot) return;
      const images = row.savedImages.filter(isStoredImage);
      const imagePaths =
        row.engine === 'acp'
          ? images
              .map((image) => savedImagePath(this.deps.uploads, row.botId, image))
              .filter((p): p is string => Boolean(p))
          : [];
      const { role, sender, content } = renderFeishuMessage({
        senderOpenId: row.senderOpenId,
        ownerOpenId: binding.ownerOpenId,
        ownerName: binding.ownerName,
        name: row.senderName,
        text: row.body,
        quote: quoteOf(this.hooks, row),
        imagesMissing: row.savedImages.length - images.length,
        ...(row.engine === 'acp' ? { imagePaths } : {}),
      });
      const attachments = images.map((image) => savedImageLink(this.deps.uploads, row.botId, image));
      const data = {
        messageId: row.messageId,
        sender,
        role,
        text: row.body,
        at: this.now(),
        ...(attachments.length > 0 ? { attachments } : {}),
      };
      if (row.engine === 'acp') {
        await this.deps.enqueuePersistedAcpWake({
          sourceKind: FEISHU_WAKE_SOURCE_KIND,
          sourceId: feishuSourceId(row.botId, row.messageId),
          conversation: dm,
          conversationId: dmId,
          bot: bot as AcpBot,
          modelPrompt: content,
          displayText: `飞书 · ${sender}：${row.body}`,
          deferredEntry: { kind: FEISHU_ENTRY_KIND, requestId: key, data },
          sessionKind: 'dm',
        });
      } else {
        await this.deps.submitNativeInput({
          conversation: dm,
          conversationId: dmId,
          requestId: key,
          whenBusy: 'followUp',
          content: nativeContent(this.deps.uploads, row.botId, content, images),
          entry: { kind: FEISHU_ENTRY_KIND, data },
        });
        if (!this.bindingFor(row)) await this.drop(row);
      }
      handedOver = true;
    } finally {
      this.submitting.delete(key);
    }
    if (handedOver) await this.dropIfDisallowed(row).catch((error) => this.log.warn('feishu could not withdraw a message', errorMessage(error)));
  }

  // ---------------------------------------------------------------- system withdrawal (the receipt ports)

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
    const key = parseFeishuRequestId(requestId);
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

  private hasPendingWake(sourceId: string): boolean {
    return (
      this.deps.hasPersistedAcpWake(FEISHU_WAKE_SOURCE_KIND, sourceId) ||
      this.deps.hasPersistedAcpWake(FEISHU_LEGACY_WAKE_SOURCE_KIND, sourceId)
    );
  }

  private async recoverSubmitted(row: FeishuMessageRecord): Promise<void> {
    try {
      const { rec } = await this.submission(row);
      const pendingWake = row.engine === 'acp' && this.hasPendingWake(feishuSourceId(row.botId, row.messageId));
      const neverRan = rec?.type === 'input' && rec.status === 'unanswered' && rec.reason === 'aborted' && rec.entry === undefined;
      if (!rec && !pendingWake) await this.submit(row);
      else if (row.withdrawnAt > 0 && neverRan) await this.nextGeneration(row);
      else if (row.withdrawnAt > 0) this.clearWithdrawn(feishuRequestId(row));
    } catch (error) {
      this.log.warn('feishu boot recovery failed for one message', errorMessage(error));
    }
  }

  // ---------------------------------------------------------------- outcome

  private async submission(row: FeishuMessageRecord): Promise<{ dm: Conversation; rec: SubmissionRec }> {
    const dm = await this.deps.ensureDmThread(row.botId);
    const inspected = await this.deps.inspectSubmission(String(dm.id), feishuRequestId(row));
    return { dm, rec: inspected?.rec };
  }

  private async outcomeOf(row: FeishuMessageRecord): Promise<FeishuSettled | undefined> {
    const { dm, rec } = await this.submission(row);
    const acp = row.engine === 'acp';
    if (acp ? rec?.entry === undefined : rec === undefined || rec.status === 'queued') return await this.whileQueued(row, rec, dm);
    if (!rec) return undefined;
    if (acp) {
      const settled = await this.deps.readAcpTurn(dm, rec.entry!, feishuRequestId(row));
      if (settled) return settled;
      if (!this.deps.hasActiveAcpRun(String(dm.id))) return { outcome: 'interrupted', text: '' };
      await this.approvalNotice(row, dm, rec);
      return undefined;
    }
    const settled = await this.deps.readNativeOutcome(dm, rec);
    if (!settled) await this.approvalNotice(row, dm, rec);
    if (settled !== 'withdrawn') return settled;
    const fresh = getFeishuMessage(this.deps.db, row.botId, row.messageId);
    if (!fresh || fresh.gen !== row.gen) return undefined;
    if (fresh.withdrawnAt === 0) return { outcome: 'cancelled', text: '' };
    if (this.staleMark(fresh, dm)) await this.nextGeneration(fresh);
    return undefined;
  }

  private staleMark(row: FeishuMessageRecord, dm: Conversation): boolean {
    return row.withdrawnAt > 0 && this.now() - row.withdrawnAt > this.limits.withdrawGraceMs && !this.deps.isRecovering(String(dm.id));
  }

  private async approvalNotice(row: FeishuMessageRecord, dm: Conversation, rec: NonNullable<SubmissionRec>): Promise<void> {
    if (row.noticeAt !== 0 || rec.entry === undefined || this.now() - row.submittedAt <= this.limits.noticeMs) return;
    const since = await this.deps.parkedOnApprovalSince(dm, rec.entry, row.engine === 'acp' ? 'acp' : 'native');
    if (since !== undefined && this.now() - since > this.limits.noticeMs) await this.delivery.notice(row, FEISHU_APPROVAL_NOTICE);
  }

  private async whileQueued(row: FeishuMessageRecord, rec: SubmissionRec, dm: Conversation): Promise<FeishuSettled | undefined> {
    const acp = row.engine === 'acp';
    if (row.withdrawnAt > 0 && this.staleMark(row, dm)) this.clearWithdrawn(feishuRequestId(row));
    const missing =
      rec === undefined &&
      !this.submitting.has(feishuRequestId(row)) &&
      (!acp || !this.hasPendingWake(feishuSourceId(row.botId, row.messageId)));
    if (missing && row.withdrawnAt === 0) {
      await this.submit(row);
      return undefined;
    }
    if (this.waited(row) > this.limits.queueMaxMs) {
      if (acp) return { outcome: 'expired', text: '' };
      if (rec && (await this.deps.abortSubmission(rec.id)) === 'aborted') return { outcome: 'expired', text: '' };
      return undefined;
    }
    await this.queuedNotice(row);
    return undefined;
  }

  private waited(row: FeishuMessageRecord): number {
    return this.now() - row.createdAt;
  }

  private async queuedNotice(row: FeishuMessageRecord): Promise<void> {
    if (row.noticeAt === 0 && this.waited(row) > this.limits.noticeMs) await this.delivery.notice(row, FEISHU_QUEUED_NOTICE);
  }

  private expireReceived(row: FeishuMessageRecord): boolean {
    if (this.waited(row) <= this.limits.queueMaxMs) return false;
    return updateFeishuMessage(this.deps.db, row, { status: 'received' }, { status: 'ready', outcome: 'expired', readyAt: this.now() });
  }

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
      if (await this.dropIfDisallowed(row)) continue;
      if (row.status === 'received') {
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
      if (row.status === 'ready' && mayPass) row = await this.delivery.sendReady(row);
      if (row.status === 'submitted' || row.status === 'ready') earlierOpen = true;
    }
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

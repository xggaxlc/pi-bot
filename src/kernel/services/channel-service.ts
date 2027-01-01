import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Conversation, EntryId, SubmissionRecord } from '@earendil-works/pi-durable';
import { isPluginOwnedEntryKind } from '../../contracts/bot-transfer.js';
import { createLogger } from '../../log.js';
import { prepareChannelIngest } from './channel-ingest.js';
import {
  parkedOnApprovalSince as parkedOnApprovalSinceImpl,
  readAcpTurn as readAcpTurnImpl,
  readNativeOutcome as readNativeOutcomeImpl,
  type KernelPendingApprovalLike,
  type KernelTurnOutcome,
} from './channel-outcome.js';
import {
  BUILTIN_WAKE_SOURCE_KINDS,
  DEFAULT_CHANNEL_ENTRY_SPEC,
  KERNEL_CHANNEL_ENTRY_KIND,
  MAX_CHANNEL_ID_CHARS,
  MAX_DEDUP_KEYS,
  MAX_PENDING_INGESTS,
  PROTECTED_ENTRY_KINDS,
  assertPluginId,
  sanitizeInline,
  type KernelChannelAcpSendInput,
  type KernelChannelAdapter,
  type KernelChannelAdapterInfo,
  type KernelChannelDelivery,
  type KernelChannelDeliveryResult,
  type KernelChannelIngestInput,
  type KernelChannelIngestResult,
  type KernelChannelMessageEntryData,
  type KernelChannelNativeSendInput,
  type KernelChannelRuntimeDeps,
  type KernelEntryKindProjection,
  type KernelEntryKindSpec,
  type KernelPersistedAcpWakeInput,
  type KernelReceiptHandler,
  type KernelSubmitNativeInput,
  type KernelWakeSourceHandler,
  type PendingIngestRecord,
  type StoredAdapter,
  type StoredEntryKind,
  type StoredReceiptHandler,
  type StoredWakeSource,
} from './channel-types.js';

export { KERNEL_CHANNEL_ENTRY_KIND };
export type {
  KernelChannelAcpSendInput,
  KernelChannelAdapter,
  KernelChannelAdapterInfo,
  KernelChannelDelivery,
  KernelChannelDeliveryResult,
  KernelChannelIngestInput,
  KernelChannelIngestResult,
  KernelChannelMessageEntryData,
  KernelChannelNativeSendInput,
  KernelChannelRuntimeDeps,
  KernelEntryKindProjection,
  KernelEntryKindSpec,
  KernelPendingApprovalLike,
  KernelPersistedAcpWakeInput,
  KernelReceiptHandler,
  KernelSubmitNativeInput,
  KernelTurnOutcome,
  KernelWakeSourceHandler,
};

const channelLog = createLogger('kernel:channels');

/**
 * Unified external channel ingestion, delivery, wake-source, receipt, entry-kind,
 * and reliable submission primitive for Cordis Kernel Plugins (`ctx.channels`).
 */
export class KernelChannelService {
  private deps?: KernelChannelRuntimeDeps;
  private readonly adapters = new Map<string, Set<StoredAdapter>>();
  private readonly wakeSources = new Map<string, StoredWakeSource>();
  private readonly receiptHandlers = new Set<StoredReceiptHandler>();
  private readonly entryKinds = new Map<string, StoredEntryKind>();
  private readonly dedup = new Map<string, string | undefined>();
  private readonly inFlight = new Map<string, Promise<KernelChannelIngestResult>>();
  private readonly pendingIngests = new Map<string, PendingIngestRecord>();
  private readonly pendingByConv = new Map<string, Set<string>>();
  private readonly settlingIngests = new Set<string>();

  bindRuntime(deps: KernelChannelRuntimeDeps): void {
    this.deps = deps;
  }

  private rememberDedup(key: string, conversationId: string | undefined): void {
    if (this.dedup.has(key)) {
      this.dedup.set(key, conversationId);
      return;
    }
    while (this.dedup.size >= MAX_DEDUP_KEYS) {
      const oldest = this.dedup.keys().next().value;
      if (oldest === undefined) break;
      this.dedup.delete(oldest);
    }
    this.dedup.set(key, conversationId);
  }

  private hasDeliverAdapter(channelId: string): boolean {
    const set = this.adapters.get(channelId);
    if (!set) return false;
    for (const adapter of set) {
      if (typeof adapter.onDeliver === 'function') return true;
    }
    return false;
  }

  private trackPendingIngest(record: PendingIngestRecord): void {
    if (!this.hasDeliverAdapter(record.channelId)) return;
    while (this.pendingIngests.size >= MAX_PENDING_INGESTS) {
      const oldestKey = this.pendingIngests.keys().next().value;
      if (oldestKey === undefined) break;
      this.dropPendingIngest(oldestKey);
    }
    this.pendingIngests.set(record.requestId, record);
    let set = this.pendingByConv.get(record.conversationId);
    if (!set) {
      set = new Set();
      this.pendingByConv.set(record.conversationId, set);
    }
    set.add(record.requestId);
  }

  private dropPendingIngest(requestId: string): void {
    const existing = this.pendingIngests.get(requestId);
    if (!existing) return;
    this.pendingIngests.delete(requestId);
    const set = this.pendingByConv.get(existing.conversationId);
    if (set) {
      set.delete(requestId);
      if (set.size === 0) this.pendingByConv.delete(existing.conversationId);
    }
  }

  async ingest(input: KernelChannelIngestInput): Promise<KernelChannelIngestResult> {
    const deps = this.deps;
    const outcome = prepareChannelIngest(input, deps, this.entryKinds);
    if (!outcome.ok) return outcome.result;
    const {
      pluginId,
      channelId,
      botId,
      bot,
      entryKind,
      entryData,
      wrappedText,
      summary,
      requestId,
      externalMessageId,
      dedupKey,
    } = outcome.prepared;
    const boundDeps = deps!;

    if (dedupKey && this.dedup.has(dedupKey)) {
      return { ok: true, deduplicated: true, conversationId: this.dedup.get(dedupKey) };
    }
    if (dedupKey) {
      const existingFlight = this.inFlight.get(dedupKey);
      if (existingFlight) {
        const res = await existingFlight;
        return {
          ok: res.ok,
          deduplicated: true,
          ...(res.conversationId ? { conversationId: res.conversationId } : {}),
        };
      }
    }

    const deliver = async (): Promise<KernelChannelIngestResult> => {
      const dm = await boundDeps.ensureDmThread(botId);
      const conversationId = String(dm.id);

      if (bot.acpAgentId?.trim() && boundDeps.sendAcp) {
        const acpResult: unknown = await boundDeps.sendAcp({
          conversation: dm,
          conversationId,
          bot,
          modelPrompt: wrappedText,
          displayText: summary,
          requestId,
          deferredEntry: { kind: entryKind, requestId, data: entryData },
        });
        if (acpResult && typeof acpResult === 'object' && (acpResult as { accepted?: unknown }).accepted === false) {
          return {
            ok: false,
            code: 'acp_not_accepted',
            route: 'acp',
            conversationId,
            error: 'ACP runtime did not accept the channel message',
          };
        }
        if (dedupKey) this.rememberDedup(dedupKey, conversationId);
        this.trackPendingIngest({
          pluginId,
          channelId,
          botId,
          conversationId,
          requestId,
          route: 'acp',
          ...(externalMessageId ? { externalMessageId } : {}),
        });
        return { ok: true, route: 'acp', conversationId, requestId };
      }

      await boundDeps.sendNative({
        conversation: dm,
        conversationId,
        bot,
        content: wrappedText,
        requestId,
        whenBusy: 'followUp',
        entry: { kind: entryKind, data: entryData },
      });
      if (dedupKey) this.rememberDedup(dedupKey, conversationId);
      this.trackPendingIngest({
        pluginId,
        channelId,
        botId,
        conversationId,
        requestId,
        route: 'native',
        ...(externalMessageId ? { externalMessageId } : {}),
      });
      return { ok: true, route: 'native', conversationId, requestId };
    };

    if (!dedupKey) return await deliver();

    const promise = deliver();
    this.inFlight.set(dedupKey, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(dedupKey) === promise) this.inFlight.delete(dedupKey);
    }
  }

  /**
   * Called by `ConversationService` when a conversation leaves the running state.
   * Inspects pending standard `ingest` submissions on that conversation and automatically
   * delivers completed assistant replies via `notifyDelivery`.
   */
  handleConversationRunEnded(info: { conversationId: string; botId?: string }): void {
    const requestIds = this.pendingByConv.get(info.conversationId);
    if (!requestIds || requestIds.size === 0 || !this.deps?.inspectSubmission) return;
    for (const requestId of Array.from(requestIds)) {
      if (this.settlingIngests.has(requestId)) continue;
      const record = this.pendingIngests.get(requestId);
      if (!record) continue;
      this.settlingIngests.add(requestId);
      void this.settlePendingIngest(record)
        .catch((error) => {
          channelLog.warn(`settling pending channel ingest '${requestId}' failed:`, error);
        })
        .finally(() => {
          this.settlingIngests.delete(requestId);
        });
    }
  }

  private async settlePendingIngest(record: PendingIngestRecord): Promise<void> {
    const found = await this.inspectSubmission(record.conversationId, record.requestId);
    if (!found?.rec) return;
    const { conversation, rec } = found;
    let settled: KernelTurnOutcome | 'withdrawn' | undefined;
    if (record.route === 'acp') {
      if (rec.entry === undefined) return;
      settled = await this.readAcpTurn(conversation, rec.entry, record.requestId);
    } else {
      if (rec.status === 'queued' || rec.status === 'placed') return;
      settled = await this.readNativeOutcome(conversation, rec);
    }
    if (!settled) return;
    this.dropPendingIngest(record.requestId);
    if (settled === 'withdrawn' || settled.outcome !== 'answer' || !settled.text) return;
    await this.notifyDelivery(record.channelId, {
      botId: record.botId,
      conversationId: record.conversationId,
      text: settled.text,
      channelId: record.channelId,
      ...(record.externalMessageId ? { externalMessageId: record.externalMessageId, replyToMessageId: record.externalMessageId } : {}),
      metadata: { requestId: record.requestId, route: record.route, outcome: settled.outcome },
    });
  }

  registerAdapter(pluginId: string, adapter: KernelChannelAdapter): () => void {
    assertPluginId(pluginId, 'channel adapter');
    const channelId = sanitizeInline(adapter.channelId, MAX_CHANNEL_ID_CHARS);
    if (!channelId) {
      throw new Error(`Kernel plugin '${pluginId}' cannot register a channel adapter with an empty channelId`);
    }
    const stored: StoredAdapter = { pluginId, channelId, onDeliver: adapter.onDeliver };
    let set = this.adapters.get(channelId);
    if (!set) {
      set = new Set();
      this.adapters.set(channelId, set);
    }
    set.add(stored);
    return () => {
      const current = this.adapters.get(channelId);
      if (!current) return;
      current.delete(stored);
      if (current.size === 0) this.adapters.delete(channelId);
    };
  }

  async notifyDelivery(channelId: string, reply: KernelChannelDelivery): Promise<KernelChannelDeliveryResult> {
    const cleanChannelId = sanitizeInline(channelId, MAX_CHANNEL_ID_CHARS);
    const set = this.adapters.get(cleanChannelId);
    if (!set || set.size === 0) return { delivered: 0, errors: [] };

    const payload: KernelChannelDelivery = {
      ...reply,
      channelId: reply.channelId ?? cleanChannelId,
      at: reply.at ?? this.deps?.now?.() ?? Date.now(),
    };
    let delivered = 0;
    const errors: Array<{ pluginId: string; error: string }> = [];
    for (const adapter of Array.from(set)) {
      if (!adapter.onDeliver) continue;
      try {
        await adapter.onDeliver(payload);
        delivered += 1;
      } catch (error) {
        errors.push({ pluginId: adapter.pluginId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { delivered, errors };
  }

  listAdapters(): KernelChannelAdapterInfo[] {
    const out: KernelChannelAdapterInfo[] = [];
    for (const set of this.adapters.values()) {
      for (const adapter of set) {
        out.push({
          pluginId: adapter.pluginId,
          channelId: adapter.channelId,
          hasOnDeliver: typeof adapter.onDeliver === 'function',
        });
      }
    }
    return out.sort((a, b) => a.channelId.localeCompare(b.channelId) || a.pluginId.localeCompare(b.pluginId));
  }

  // ------------------------------------------------------- wake sources
  registerWakeSource(pluginId: string, sourceKind: string, handler: KernelWakeSourceHandler): () => void {
    assertPluginId(pluginId, 'wake source');
    const cleanKind = sanitizeInline(sourceKind, MAX_CHANNEL_ID_CHARS);
    if (!cleanKind || BUILTIN_WAKE_SOURCE_KINDS.has(cleanKind)) {
      throw new Error(`Invalid or reserved wake sourceKind: '${sourceKind}'`);
    }
    const existing = this.wakeSources.get(cleanKind);
    if (existing && existing.pluginId !== pluginId) {
      throw new Error(`Wake sourceKind '${cleanKind}' is already registered by plugin '${existing.pluginId}'`);
    }
    const stored: StoredWakeSource = { pluginId, sourceKind: cleanKind, handler };
    this.wakeSources.set(cleanKind, stored);
    return () => {
      if (this.wakeSources.get(cleanKind) === stored) this.wakeSources.delete(cleanKind);
    };
  }

  getWakeSourceHandler(sourceKind: string): KernelWakeSourceHandler | undefined {
    return this.wakeSources.get(sourceKind)?.handler;
  }

  isImmutableWakeSource(sourceKind: string): boolean {
    return this.wakeSources.get(sourceKind)?.handler.immutable === true;
  }

  async enqueuePersistedAcpWake(pluginId: string, input: KernelPersistedAcpWakeInput): Promise<void> {
    assertPluginId(pluginId, 'persisted ACP wake');
    const deps = this.deps;
    if (!deps?.enqueuePersistedAcpWake) {
      throw new Error('KernelChannelService ACP wake runtime is not bound yet');
    }
    if (!deps.isEnabledForBot(pluginId, input.bot.id)) {
      throw new Error(`Plugin '${pluginId}' is not enabled for bot '${input.bot.id}'`);
    }
    const owner = this.wakeSources.get(input.sourceKind);
    if (!owner || owner.pluginId !== pluginId) {
      throw new Error(`Plugin '${pluginId}' does not own wake sourceKind '${input.sourceKind}'`);
    }
    await deps.enqueuePersistedAcpWake(input);
  }

  hasPersistedAcpWake(sourceKind: string, sourceId: string): boolean {
    return this.deps?.hasPersistedAcpWake?.(sourceKind, sourceId) ?? false;
  }

  // ------------------------------------------------------- receipt handlers
  registerReceiptHandler(pluginId: string, handler: KernelReceiptHandler): () => void {
    assertPluginId(pluginId, 'receipt handler');
    const stored: StoredReceiptHandler = { pluginId, handler };
    this.receiptHandlers.add(stored);
    return () => {
      this.receiptHandlers.delete(stored);
    };
  }

  private ownedReceiptHandler(requestId: string): StoredReceiptHandler | undefined {
    for (const stored of this.receiptHandlers) {
      if (requestId.startsWith(`${stored.pluginId}:`) && stored.handler.matchRequestId(requestId)) return stored;
    }
    return undefined;
  }

  markWithdrawnReceipt(requestId: string): boolean {
    const stored = this.ownedReceiptHandler(requestId);
    stored?.handler.markWithdrawn(requestId);
    return stored !== undefined;
  }

  clearWithdrawnReceipt(requestId: string): boolean {
    const stored = this.ownedReceiptHandler(requestId);
    stored?.handler.clearWithdrawn(requestId);
    return stored !== undefined;
  }

  async recoverWithdrawnReceipt(requestId: string): Promise<'handled' | 'not_receipt'> {
    for (const stored of Array.from(this.receiptHandlers)) {
      if (!requestId.startsWith(`${stored.pluginId}:`) || !stored.handler.matchRequestId(requestId)) continue;
      const outcome = await stored.handler.recoverWithdrawn(requestId);
      if (outcome === 'handled') return 'handled';
    }
    return 'not_receipt';
  }

  // ------------------------------------------------------- entry kinds
  registerEntryKind(pluginId: string, kind: string, spec: KernelEntryKindSpec): () => void {
    assertPluginId(pluginId, 'entry kind');
    const cleanKind = typeof kind === 'string' ? kind.trim() : '';
    if (!cleanKind || PROTECTED_ENTRY_KINDS.has(cleanKind)) {
      throw new Error(`Invalid or protected entry kind: '${kind}'`);
    }
    if (!isPluginOwnedEntryKind(cleanKind, pluginId)) {
      throw new Error(
        `Entry kind '${cleanKind}' is outside plugin '${pluginId}' namespace (expected app.${pluginId}-message or plugin.${pluginId}.*)`,
      );
    }
    const existing = this.entryKinds.get(cleanKind);
    if (existing && existing.pluginId !== pluginId) {
      throw new Error(`Entry kind '${cleanKind}' is already registered by plugin '${existing.pluginId}'`);
    }
    const stored: StoredEntryKind = { pluginId, kind: cleanKind, spec };
    this.entryKinds.set(cleanKind, stored);
    return () => {
      if (this.entryKinds.get(cleanKind) === stored) this.entryKinds.delete(cleanKind);
    };
  }

  getEntryKindSpec(kind: string): KernelEntryKindSpec | undefined {
    if (kind === KERNEL_CHANNEL_ENTRY_KIND) return DEFAULT_CHANNEL_ENTRY_SPEC;
    return this.entryKinds.get(kind)?.spec;
  }

  isImmutableEntryKind(kind: string): boolean {
    return this.getEntryKindSpec(kind)?.immutable === true;
  }

  // ------------------------------------------- low-level submission helpers
  async submitNativeInput(input: KernelSubmitNativeInput, pluginId?: string): Promise<unknown> {
    if (
      pluginId !== undefined &&
      input.entry.kind !== KERNEL_CHANNEL_ENTRY_KIND &&
      this.entryKinds.get(input.entry.kind)?.pluginId !== pluginId
    ) {
      throw new Error(`Kernel plugin '${pluginId}' cannot submit entry kind '${input.entry.kind}'`);
    }
    if (this.deps?.submitNativeInput) return await this.deps.submitNativeInput(input);
    return await input.conversation.submit(
      {
        type: 'input',
        whenBusy: input.whenBusy ?? 'followUp',
        requestId: input.requestId,
        content: input.content,
        entry: input.entry,
      },
      BACKGROUND_CONTEXT,
    );
  }

  async inspectSubmission(
    conversationId: string,
    requestId: string,
  ): Promise<{ conversation: Conversation; rec: SubmissionRecord | undefined } | undefined> {
    if (!this.deps?.inspectSubmission) return undefined;
    return await this.deps.inspectSubmission(conversationId, requestId);
  }

  async readNativeOutcome(
    conversation: Conversation,
    rec: SubmissionRecord,
  ): Promise<KernelTurnOutcome | 'withdrawn' | undefined> {
    return await readNativeOutcomeImpl(conversation, rec, this.deps?.extractAssistantText);
  }

  async readAcpTurn(
    conversation: Conversation,
    inputEntry: EntryId,
    requestId: string,
  ): Promise<KernelTurnOutcome | undefined> {
    return await readAcpTurnImpl(conversation, inputEntry, requestId);
  }

  async abortSubmission(submissionId: SubmissionRecord['id']): Promise<string> {
    if (!this.deps?.abortSubmission) {
      throw new Error('KernelChannelService abortSubmission runtime is not bound yet');
    }
    return await this.deps.abortSubmission(submissionId);
  }

  async parkedOnApprovalSince(
    conversation: Conversation,
    inputEntry: EntryId,
    engine: 'native' | 'acp',
  ): Promise<number | undefined> {
    const listPending = this.deps?.listPendingApprovals;
    if (!listPending) return undefined;
    return await parkedOnApprovalSinceImpl(conversation, inputEntry, engine, listPending);
  }

  removePlugin(pluginId: string): void {
    for (const [channelId, set] of this.adapters.entries()) {
      for (const adapter of set) {
        if (adapter.pluginId === pluginId) set.delete(adapter);
      }
      if (set.size === 0) this.adapters.delete(channelId);
    }
    for (const [sourceKind, stored] of this.wakeSources.entries()) {
      if (stored.pluginId === pluginId) this.wakeSources.delete(sourceKind);
    }
    for (const stored of Array.from(this.receiptHandlers)) {
      if (stored.pluginId === pluginId) this.receiptHandlers.delete(stored);
    }
    for (const [kind, stored] of this.entryKinds.entries()) {
      if (stored.pluginId === pluginId) this.entryKinds.delete(kind);
    }
    for (const [requestId, record] of this.pendingIngests.entries()) {
      if (record.pluginId === pluginId) this.dropPendingIngest(requestId);
    }
  }
}

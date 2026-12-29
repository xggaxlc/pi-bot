import type { DatabaseSync } from 'node:sqlite';
import {
  AppThread,
  LiveDoc,
  conversationIdOf,
  type ApprovalRequester,
  type Context,
  type KernelChannelService,
} from 'pi-bot/kernel';
import { getFeishuBinding, getFeishuMessage, type FeishuBindingRecord, type FeishuMessageRecord } from './db.js';
import { feishuDisplayName } from './prompt.js';
import { feishuRequestId, parseFeishuRequestId } from './request-id.js';
import { FEISHU_ENTRY_KIND } from './types.js';

type Harness = ReturnType<Context['lifecycle']['harness']>;
type ChordCtx = Parameters<Harness['inspect']>[0];
type Conversation = NonNullable<Awaited<ReturnType<Harness['conversation']>>>;
type EntryRecord = Awaited<ReturnType<Conversation['entries']>>['items'][number];

const noop = () => {};
const NOOP_SPAN: ChordCtx['telemetry'] = {
  metrics: {
    counter: () => ({ add: noop }),
    histogram: () => ({ record: noop }),
    gauge: () => ({ record: noop }),
  },
  propagation: { inject: noop, extract: () => undefined },
  startSpan: (_opts: unknown, fn: (span: ChordCtx['telemetry']) => unknown) => fn(NOOP_SPAN),
  addLink: noop,
  addEvent: noop,
  setAttributes: noop,
  setStatus: noop,
} as unknown as ChordCtx['telemetry'];

// Minimal structural equivalent of chord's BACKGROUND_CONTEXT (avoids importing @earendil-works/chord directly).
const NOOP_CHORD_CTX: ChordCtx = {
  abortSignal: undefined,
  telemetry: NOOP_SPAN,
  value: () => undefined,
  toString: () => '[Context feishu-requester]',
};

export interface FeishuRequesterDeps {
  db: DatabaseSync;
  harness: () => Harness;
  hasActiveAcpRun: (conversationId: string) => boolean;
  inspectSubmission: KernelChannelService['inspectSubmission'];
}

/** Records that finish a queued ACP turn (the same boundary `readAcpTurn` uses). */
function isAcpTerminal(entry: EntryRecord): boolean {
  const data = (entry.data ?? {}) as { error?: unknown; stopReason?: unknown; durationMs?: unknown; turnCancelled?: unknown; wake?: unknown };
  return (
    (entry.kind === 'app.acp-reply' && (data.error !== undefined || data.stopReason !== undefined || data.durationMs !== undefined)) ||
    (entry.kind === 'app.note' && (data.turnCancelled === true || data.wake === true))
  );
}

/** Other inputs can replace or steer a turn; reaching one first means the Feishu origin is not certain. */
const ACP_TURN_INPUTS = new Set([
  'app.bot-message',
  'app.chat',
  'app.followup-wake',
  'app.swarm-kickoff',
  'app.swarm-wake',
  'app.work-answer',
  'app.secret-answer',
  'app.ext-action-reply',
  'app.webhooks-message',
  'app.bg-job-done',
]);

/** Display-only or in-turn ACP records that keep the turn's original input as its origin. */
const ACP_TURN_OUTPUTS = new Set([
  'app.acp-reply',
  'app.acp-tool',
  'app.approval-resume',
  'app.bot-file',
  'app.bot-file-removed',
  'app.ext-card',
  'app.note',
  'app.secret-request',
  'app.swarm-card',
  'app.task-card',
  'app.work-progress',
  'app.workspace-share',
]);

function parseConversationId(raw: string) {
  if (!/^[1-9]\d*$/.test(raw)) return undefined;
  const id = Number(raw);
  if (!Number.isSafeInteger(id)) return undefined;
  const branded = conversationIdOf(raw);
  return branded === id ? branded : undefined;
}

function requesterFor(
  row: FeishuMessageRecord,
  binding: FeishuBindingRecord | undefined,
): ApprovalRequester | null {
  if (
    !binding ||
    (binding.status !== 'active' && binding.status !== 'suspended') ||
    binding.ownerOpenId === '' ||
    binding.epoch !== row.epoch ||
    binding.chatId !== row.chatId ||
    row.senderOpenId === ''
  ) {
    return null;
  }
  const role = row.senderOpenId === binding.ownerOpenId ? 'owner' : 'member';
  return {
    source: 'feishu',
    sourceLabel: '飞书群',
    name: feishuDisplayName(row.senderName, role === 'owner' ? '主人' : '成员'),
    role,
  };
}

function currentFeishuRow(
  deps: FeishuRequesterDeps,
  botId: string,
  requestId: string,
  engine: 'native' | 'acp',
): FeishuMessageRecord | null {
  const source = parseFeishuRequestId(requestId);
  if (!source || source[0] !== botId) return null;
  const row = getFeishuMessage(deps.db, ...source);
  if (
    !row ||
    row.engine !== engine ||
    row.status !== 'submitted' ||
    row.withdrawnAt !== 0 ||
    feishuRequestId(row) !== requestId
  ) {
    return null;
  }
  return row;
}

function hasToolCall(entry: EntryRecord, callId: string): boolean {
  return (
    entry.model?.some(
      (message) =>
        message.role === 'assistant' &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === 'toolCall' && part.id === callId),
    ) ?? false
  );
}

async function nativeRequester(
  deps: FeishuRequesterDeps,
  harness: Harness,
  dm: Conversation,
  botId: string,
  callId: string | undefined,
): Promise<ApprovalRequester | null> {
  if (!callId) return null;
  const live = await harness.snapshot(LiveDoc, dm.id, NOOP_CHORD_CTX).catch(() => undefined);
  if (!live?.run || live.run.afterRun !== undefined || live.run.inputs.length !== 1) return null;

  const inspection = await harness.inspect(NOOP_CHORD_CTX);
  const inputs = inspection.submissions.filter(
    (submission) => submission.type === 'input' && submission.status === 'placed' && live.run!.inputs.includes(submission.id),
  );
  if (inputs.length !== 1) return null;
  const input = inputs[0]!;
  if (!input.requestId) return null;
  const row = currentFeishuRow(deps, botId, input.requestId, 'native');
  if (!row) return null;

  const inputEntry = await dm
    .entries({ minEntryId: input.entry, maxEntryId: input.entry }, 1, undefined, NOOP_CHORD_CTX)
    .then((page) => page.items[0]);
  const data = (inputEntry?.data ?? {}) as { messageId?: unknown };
  if (inputEntry?.kind !== FEISHU_ENTRY_KIND || data.messageId !== row.messageId) return null;

  let matched = false;
  let cursor: Parameters<Conversation['entries']>[2];
  do {
    const page = await dm.entries({ minEntryId: input.entry, order: 'ascending' }, 100, cursor, NOOP_CHORD_CTX);
    matched ||= page.items.some((entry) => hasToolCall(entry, callId));
    cursor = page.next;
  } while (cursor && !matched);
  if (!matched) return null;

  const fresh = currentFeishuRow(deps, botId, input.requestId, 'native');
  return fresh ? requesterFor(fresh, getFeishuBinding(deps.db, botId)) : null;
}

async function acpRequester(
  deps: FeishuRequesterDeps,
  dm: Conversation,
  botId: string,
): Promise<ApprovalRequester | null> {
  let cursor: Parameters<Conversation['entries']>[2];
  do {
    const page = await dm.entries({ order: 'descending' }, 100, cursor, NOOP_CHORD_CTX);
    for (const entry of page.items) {
      if (entry.kind === FEISHU_ENTRY_KIND) {
        const data = (entry.data ?? {}) as { messageId?: unknown };
        if (typeof data.messageId !== 'string' || data.messageId === '') return null;
        const row = getFeishuMessage(deps.db, botId, data.messageId);
        if (!row) return null;
        const requestId = feishuRequestId(row);
        const current = currentFeishuRow(deps, botId, requestId, 'acp');
        if (!current) return null;
        const inspected = await deps.inspectSubmission(String(dm.id), requestId);
        const written = inspected?.rec;
        if (written?.type !== 'write' || written.status !== 'done' || written.entry !== entry.id) {
          return null;
        }
        const fresh = currentFeishuRow(deps, botId, requestId, 'acp');
        return fresh ? requesterFor(fresh, getFeishuBinding(deps.db, botId)) : null;
      }
      if (isAcpTerminal(entry)) return null;
      if (ACP_TURN_INPUTS.has(entry.kind)) return null;
      if (entry.kind === 'app.scheduled-report') {
        const data = (entry.data ?? {}) as { wake?: unknown };
        if (data.wake === true) return null;
        continue;
      }
      if (ACP_TURN_OUTPUTS.has(entry.kind)) continue;
      return null;
    }
    cursor = page.next;
  } while (cursor);
  return null;
}

/**
 * Whose Feishu message caused the turn that is asking for approval, for display on the card only. `null` whenever
 * that is not certain.
 */
export async function requesterOf(
  deps: FeishuRequesterDeps,
  call: { conversationId: string; callId?: string },
): Promise<ApprovalRequester | null> {
  try {
    const conversationId = parseConversationId(call.conversationId);
    if (conversationId === undefined) return null;
    const harness = deps.harness();
    const [thread, dm] = await Promise.all([
      harness.snapshot(AppThread, conversationId, NOOP_CHORD_CTX),
      harness.conversation(conversationId, NOOP_CHORD_CTX),
    ]);
    if (!dm || !thread?.botId || thread.kind !== 'dm' || thread.taskId !== '') return null;

    const [live, acp] = await Promise.all([
      harness.snapshot(LiveDoc, conversationId, NOOP_CHORD_CTX),
      Promise.resolve(deps.hasActiveAcpRun(call.conversationId)),
    ]);
    if (Boolean(live?.run) === acp) return null;
    return live?.run
      ? await nativeRequester(deps, harness, dm, thread.botId, call.callId)
      : await acpRequester(deps, dm, thread.botId);
  } catch {
    return null;
  }
}

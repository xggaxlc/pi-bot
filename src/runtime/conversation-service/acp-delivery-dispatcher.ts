import type {
  AcpPersistedWakeInput,
  AcpSystemInput,
  AcpWakeSourceKind,
} from '../acp-direct-chat.js';
import type { AcpBridgeSessionKind } from '../acp-platform-bridge.js';
import type { ConversationServiceState } from './internal.js';

/**
 * F-2/F-3 窄口：11 个 ACP 投递入口的唯一核心。
 *
 * `ACP_DELIVERY_ROUTES` 是「kind → 固定 mode/origin/sessionKind + 唤醒源提取方式」的唯一映射表；
 * `acp-delivery.ts` 的 11 个公开入口保持原签名，只把入参转交给 `dispatchAcpDelivery`。
 * 行为与拆分前逐字一致（mode/origin/sessionKind、deferred 提取与 fallback、disposed 守卫、返回值）。
 */
export type AcpDeliveryKind =
  | 'workAnswer'
  | 'botMessage'
  | 'receipt'
  | 'taskMessage'
  | 'subagentMessage'
  | 'routineWake'
  | 'secretAnswer'
  | 'kernelChannelMessage'
  | 'webhookBatch'
  | 'persistedWake'
  | 'followUpWake';

export type AcpDeliveryOutcome = 'steered' | 'queued' | 'interrupted' | 'cancelled';

/**
 * sessionKind 规则：
 * - 字面量 = 固定值；
 * - `'input'` = 原样透传 input.sessionKind（不补默认）；
 * - `'input-default-dm'` = input.sessionKind ?? 'dm'。
 */
type AcpSessionKindRule = 'input' | 'input-default-dm' | AcpBridgeSessionKind;

export type AcpDeliveryRoute =
  | {
      readonly channel: 'enqueue';
      readonly mode: 'input' | AcpSystemInput['mode'];
      readonly origin: AcpSystemInput['origin'];
      readonly sessionKind: AcpSessionKindRule;
      /** runner 已 `stopAcpForShutdown` 时拒绝投递（kernel channel 入口返回 `{ accepted: false }`）。 */
      readonly guardDisposed?: boolean;
    }
  | {
      readonly channel: 'deliver';
      readonly sessionKind: AcpSessionKindRule;
    }
  | {
      readonly channel: 'wake';
      readonly sessionKind: AcpSessionKindRule;
      /** deferredEntry.data[sourceField] 命中（trim 非空且 deferredEntry.requestId 真值）才走持久化唤醒。 */
      readonly deferredWake?: { readonly sourceField: string; readonly sourceKind: AcpWakeSourceKind };
      /** 始终走持久化唤醒，sourceKind/sourceId 直接取 input。 */
      readonly directWake?: boolean;
    };

export const ACP_DELIVERY_ROUTES: Readonly<Record<AcpDeliveryKind, AcpDeliveryRoute>> = {
  workAnswer: { channel: 'enqueue', mode: 'followUp', origin: 'system', sessionKind: 'input' },
  botMessage: { channel: 'enqueue', mode: 'input', origin: 'bot', sessionKind: 'dm' },
  receipt: { channel: 'enqueue', mode: 'followUp', origin: 'system', sessionKind: 'dm' },
  taskMessage: { channel: 'deliver', sessionKind: 'assignment' },
  subagentMessage: { channel: 'deliver', sessionKind: 'subagent' },
  routineWake: { channel: 'enqueue', mode: 'followUp', origin: 'system', sessionKind: 'dm' },
  secretAnswer: {
    channel: 'wake',
    sessionKind: 'dm',
    deferredWake: { sourceField: 'requestId', sourceKind: 'secret_answer' },
  },
  kernelChannelMessage: {
    channel: 'enqueue',
    mode: 'followUp',
    origin: 'system',
    sessionKind: 'dm',
    guardDisposed: true,
  },
  webhookBatch: {
    channel: 'wake',
    sessionKind: 'dm',
    deferredWake: { sourceField: 'batchId', sourceKind: 'webhook_batch' },
  },
  persistedWake: { channel: 'wake', sessionKind: 'input-default-dm', directWake: true },
  followUpWake: {
    channel: 'wake',
    sessionKind: 'input-default-dm',
    deferredWake: { sourceField: 'followUpId', sourceKind: 'followup' },
  },
};

/** 实现侧读取的公共视图（11 个入口的公开入参类型都结构兼容；公开签名不放宽）。 */
type AcpDeliveryRuntimeInput = Pick<
  AcpSystemInput,
  'conversation' | 'conversationId' | 'bot' | 'modelPrompt' | 'displayText'
> &
  Partial<Pick<AcpSystemInput, 'fromBotId' | 'deferredEntry' | 'mode' | 'origin' | 'sessionKind'>> & {
    sourceKind?: string;
    sourceId?: string;
  };

const disposedRunners = new WeakSet<object>();

/** `stopAcpForShutdown` 置位；之后 kernel channel 投递返回 `{ accepted: false }`。 */
export function markAcpDirectDisposed(acpDirect: object): void {
  disposedRunners.add(acpDirect);
}

function readEntryString(data: unknown, key: string): string | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const val = (data as Record<string, unknown>)[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function deferredWakeSourceId(input: AcpDeliveryRuntimeInput, sourceField: string): string | undefined {
  const sourceId = readEntryString(input.deferredEntry?.data, sourceField);
  if (sourceId && input.deferredEntry?.requestId) return sourceId;
  return undefined;
}

function resolveSessionKind(
  rule: AcpSessionKindRule,
  input: AcpDeliveryRuntimeInput,
): AcpBridgeSessionKind | undefined {
  if (rule === 'input') return input.sessionKind;
  if (rule === 'input-default-dm') return input.sessionKind ?? 'dm';
  return rule;
}

type AcpEnqueueRoute = Extract<AcpDeliveryRoute, { channel: 'enqueue' }>;
type AcpDeliverRoute = Extract<AcpDeliveryRoute, { channel: 'deliver' }>;
type AcpWakeRoute = Extract<AcpDeliveryRoute, { channel: 'wake' }>;

function dispatchEnqueue(
  state: ConversationServiceState,
  route: AcpEnqueueRoute,
  input: AcpDeliveryRuntimeInput,
): { accepted: boolean } {
  if (route.guardDisposed && disposedRunners.has(state.acpDirect)) return { accepted: false };
  // 仅 botMessage 走 'input'（其入参 mode 必填）；`?? 'followUp'` 只兜住 JS 调用方省略 mode 的边角，与 enqueueTurn 语义一致。
  const mode = route.mode === 'input' ? (input.mode ?? 'followUp') : route.mode;
  const sessionKind = resolveSessionKind(route.sessionKind, input);
  const payload: AcpSystemInput = {
    ...input,
    mode,
    origin: route.origin,
    ...(sessionKind === undefined ? {} : { sessionKind }),
  };
  state.acpDirect.enqueueSystemInput(payload);
  return { accepted: true };
}

async function dispatchDeliver(
  state: ConversationServiceState,
  route: AcpDeliverRoute,
  input: AcpDeliveryRuntimeInput,
): Promise<AcpDeliveryOutcome> {
  const sessionKind = resolveSessionKind(route.sessionKind, input);
  const payload: AcpSystemInput = {
    ...input,
    mode: input.mode ?? 'followUp',
    origin: input.origin ?? 'bot',
    ...(sessionKind === undefined ? {} : { sessionKind }),
  };
  const res = await state.acpDirect.deliverSystemInput(payload);
  return res.delivery;
}

async function dispatchWake(
  state: ConversationServiceState,
  route: AcpWakeRoute,
  input: AcpDeliveryRuntimeInput,
): Promise<void> {
  const sessionKind = resolveSessionKind(route.sessionKind, input) ?? 'dm';
  if (route.directWake) {
    await state.acpDirect.enqueuePersistedWake({
      ...input,
      mode: 'followUp',
      origin: 'system',
      sessionKind,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
    } as AcpPersistedWakeInput);
    return;
  }
  const wake = route.deferredWake;
  const sourceId = wake ? deferredWakeSourceId(input, wake.sourceField) : undefined;
  if (wake && sourceId) {
    await state.acpDirect.enqueuePersistedWake({
      ...input,
      mode: 'followUp',
      origin: 'system',
      sessionKind,
      sourceKind: wake.sourceKind,
      sourceId,
    } as AcpPersistedWakeInput);
    return;
  }
  const payload: AcpSystemInput = {
    ...input,
    mode: 'followUp',
    origin: 'system',
    sessionKind,
  };
  state.acpDirect.enqueueSystemInput(payload);
}

export function dispatchAcpDelivery(
  state: ConversationServiceState,
  kind: 'workAnswer',
  input: Omit<AcpSystemInput, 'origin' | 'mode' | 'sessionKind'> & { sessionKind: AcpBridgeSessionKind },
): void;
export function dispatchAcpDelivery(
  state: ConversationServiceState,
  kind: 'botMessage',
  input: Omit<AcpSystemInput, 'origin' | 'sessionKind'>,
): void;
export function dispatchAcpDelivery(
  state: ConversationServiceState,
  kind: 'receipt' | 'routineWake',
  input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>,
): void;
export function dispatchAcpDelivery(
  state: ConversationServiceState,
  kind: 'taskMessage' | 'subagentMessage',
  input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' },
): Promise<AcpDeliveryOutcome>;
export function dispatchAcpDelivery(
  state: ConversationServiceState,
  kind: 'secretAnswer' | 'webhookBatch',
  input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>,
): Promise<void>;
export function dispatchAcpDelivery(
  state: ConversationServiceState,
  kind: 'kernelChannelMessage',
  input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>,
): { accepted: boolean };
export function dispatchAcpDelivery(
  state: ConversationServiceState,
  kind: 'persistedWake',
  input: Omit<AcpSystemInput, 'mode' | 'origin'> & { sourceKind: string; sourceId: string },
): Promise<void>;
export function dispatchAcpDelivery(
  state: ConversationServiceState,
  kind: 'followUpWake',
  input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'> & { sessionKind?: AcpBridgeSessionKind },
): Promise<void>;
export function dispatchAcpDelivery(
  state: ConversationServiceState,
  kind: AcpDeliveryKind,
  input: AcpDeliveryRuntimeInput,
): { accepted: boolean } | void | Promise<AcpDeliveryOutcome> | Promise<void> {
  const route = ACP_DELIVERY_ROUTES[kind];
  if (route.channel === 'enqueue') {
    return dispatchEnqueue(state, route, input);
  }
  if (route.channel === 'deliver') {
    return dispatchDeliver(state, route, input);
  }
  return dispatchWake(state, route, input);
}

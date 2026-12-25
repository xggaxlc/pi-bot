/** Who may reach the bot in the bound group: the owner always may, and everybody else only when `accessMode` is `everyone`. */
import type { DatabaseSync } from 'node:sqlite';
import { setFeishuWarning, type FeishuBindingRecord, type FeishuMessageRecord } from '../../db/feishu.js';
import { feishuChatRefusal, type FeishuRefusal } from './binding.js';
import type { FeishuHookContext } from './hooks.js';
import { within } from './retry.js';
import type { FeishuTransport } from './transport.js';

/** A confirmed internal or external group is remembered this long. */
export const GROUP_CHECK_TTL_MS = 10 * 60_000;

/**
 * One check in `checkBeforeSubmit`: up to `groupCheckAttempts` calls to Feishu inside `groupCheckTotalMs`, pausing
 * `groupCheckRetryMs` between them, so one network blip does not fail the message. A result that is still
 * `chat_unreadable` afterwards is remembered for `groupCheckFailureTtlMs` only, and the member is told it did not run.
 */
export const GROUP_CHECK_LIMITS = {
  groupCheckAttempts: 3,
  groupCheckTotalMs: 10_000,
  groupCheckRetryMs: [300, 700] as readonly number[],
  groupCheckFailureTtlMs: 30_000,
};
type GroupCheckLimits = typeof GROUP_CHECK_LIMITS;

const limitsOf = (ctx: FeishuHookContext): GroupCheckLimits => {
  const over = ctx.limits as Partial<GroupCheckLimits>;
  return {
    groupCheckAttempts: over.groupCheckAttempts ?? GROUP_CHECK_LIMITS.groupCheckAttempts,
    groupCheckTotalMs: over.groupCheckTotalMs ?? GROUP_CHECK_LIMITS.groupCheckTotalMs,
    groupCheckRetryMs: over.groupCheckRetryMs ?? GROUP_CHECK_LIMITS.groupCheckRetryMs,
    groupCheckFailureTtlMs: over.groupCheckFailureTtlMs ?? GROUP_CHECK_LIMITS.groupCheckFailureTtlMs,
  };
};

export const FEISHU_GROUP_WARNING_TEXT: Record<FeishuRefusal, string> = {
  external_group: '绑定的群已变为外部群，其他成员的 @ 已暂停；主人不受影响。',
  chat_unreadable: '暂时读不到绑定群的信息，无法确认是否为内部群，其他成员的 @ 已暂停；主人不受影响。',
};

/** `run`: execute it; `drop`: neither run nor answer; `unreadable`: do not run, answer with fixed words; `later`: keep it `received` and retry. */
export type FeishuSubmitCheck = 'run' | 'drop' | 'unreadable' | 'later';

interface CachedGroupCheck {
  refusal?: FeishuRefusal;
  checkedAt: number;
  ttlMs: number;
}

const groupCheckCaches = new WeakMap<DatabaseSync, Map<string, CachedGroupCheck>>();

function cacheFor(db: DatabaseSync): Map<string, CachedGroupCheck> {
  let cache = groupCheckCaches.get(db);
  if (!cache) {
    cache = new Map();
    groupCheckCaches.set(db, cache);
  }
  return cache;
}

function cacheKeyOf(binding: Pick<FeishuBindingRecord, 'botId' | 'appId' | 'epoch' | 'chatId'>): string {
  return `${binding.botId}\0${binding.appId}\0${binding.epoch}\0${binding.chatId}`;
}

function isOwnerOf(binding: FeishuBindingRecord, openId: string): boolean {
  return binding.ownerOpenId !== '' && openId === binding.ownerOpenId;
}

function applyGroupWarning(db: DatabaseSync, binding: FeishuBindingRecord, text: string): void {
  if ((binding.warnings.group ?? '') !== text) {
    setFeishuWarning(db, binding, 'group', text);
  }
}

function isFreshCache(entry: CachedGroupCheck | undefined, now: number): entry is CachedGroupCheck {
  return entry !== undefined && now >= entry.checkedAt && now - entry.checkedAt < entry.ttlMs;
}

function verdictOf(refusal: FeishuRefusal | undefined): FeishuSubmitCheck {
  if (refusal === undefined) return 'run';
  return refusal === 'external_group' ? 'drop' : 'unreadable';
}

/**
 * Asked when a message arrives, again right before it is submitted, and for queued messages after the access changed.
 * Synchronous, so that nothing can change between the answer and what is done with it. Decided by open_id only.
 */
export function isAllowed(_db: DatabaseSync, binding: FeishuBindingRecord, openId: string): boolean {
  if (!openId) return false;
  if (isOwnerOf(binding, openId)) return true;
  return binding.accessMode === 'everyone';
}

/** The binding the row may still run under: same app, epoch and group, and the sender is still allowed. */
function sameCurrentBinding(
  ctx: FeishuHookContext,
  row: FeishuMessageRecord,
  binding: FeishuBindingRecord,
): FeishuBindingRecord | undefined {
  const current = ctx.bindingFor(row);
  if (!current || current.appId !== binding.appId || current.epoch !== binding.epoch || current.chatId !== binding.chatId) return undefined;
  return isAllowed(ctx.db, current, row.senderOpenId) ? current : undefined;
}

/**
 * One group check: calls Feishu up to `groupCheckAttempts` times inside `groupCheckTotalMs`, retrying only
 * `chat_unreadable` (a blip); an internal or external group is final at once. `changed`: the binding, epoch or the
 * access switch changed while waiting, so this message must not run any more.
 */
async function checkGroup(
  ctx: FeishuHookContext,
  row: FeishuMessageRecord,
  binding: FeishuBindingRecord,
  transport: FeishuTransport,
): Promise<{ refusal?: FeishuRefusal } | 'changed' | 'stopped'> {
  const limits = limitsOf(ctx);
  const deadline = Date.now() + limits.groupCheckTotalMs;
  for (let attempt = 1; ; attempt += 1) {
    if (ctx.stopping()) return 'stopped';
    // Between tries (after the pause): the binding or the switch may have changed while waiting.
    if (attempt > 1 && !sameCurrentBinding(ctx, row, binding)) return 'changed';
    const left = deadline - Date.now();
    if (left <= 0) return { refusal: 'chat_unreadable' };
    const chat = await feishuChatRefusal(() => within(transport.chatInfo(binding.appId, binding.chatId), left));
    if (ctx.stopping()) return 'stopped';
    if (!sameCurrentBinding(ctx, row, binding)) return 'changed';
    if (chat.refusal !== 'chat_unreadable' || attempt >= limits.groupCheckAttempts) return chat;
    const pause = Math.min(limits.groupCheckRetryMs[Math.min(attempt, limits.groupCheckRetryMs.length) - 1] ?? 0, deadline - Date.now());
    if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
  }
}

/**
 * Runs in the intake lane before a stored message is submitted, so it may ask Feishu without delaying the
 * acknowledgement. Non-owner messages require confirming the bound group is still internal: a confirmed internal or
 * external group is cached for 10 minutes, a still-unreadable check for 30 seconds only; owner messages are unaffected.
 * `later`: no transport is attached yet (or the platform is stopping), the row stays `received` and the intake lane
 * retries it with its usual back-off. `unreadable`: do not run it, but answer the member with the fixed words.
 */
export async function checkBeforeSubmit(
  ctx: FeishuHookContext,
  row: FeishuMessageRecord,
  binding: FeishuBindingRecord,
): Promise<FeishuSubmitCheck> {
  if (isOwnerOf(binding, row.senderOpenId)) return 'run';
  if (!isAllowed(ctx.db, binding, row.senderOpenId)) return 'drop';

  const key = cacheKeyOf(binding);
  const cache = cacheFor(ctx.db);
  const now = ctx.now();
  const cached = cache.get(key);
  if (isFreshCache(cached, now)) {
    applyGroupWarning(ctx.db, binding, cached.refusal ? FEISHU_GROUP_WARNING_TEXT[cached.refusal] : '');
    return verdictOf(cached.refusal);
  }

  const transport = ctx.transport();
  // Right after a start the connection may not be attached yet: keep the message and let the intake lane retry it.
  if (!transport) return 'later';

  const chat = await checkGroup(ctx, row, binding, transport);
  if (chat === 'stopped') return 'later';
  if (chat === 'changed') return 'drop';

  const current = sameCurrentBinding(ctx, row, binding);
  if (!current) return 'drop';

  const ttlMs = chat.refusal === 'chat_unreadable' ? limitsOf(ctx).groupCheckFailureTtlMs : GROUP_CHECK_TTL_MS;
  cache.set(key, { ...(chat.refusal ? { refusal: chat.refusal } : {}), checkedAt: ctx.now(), ttlMs });
  applyGroupWarning(ctx.db, current, chat.refusal ? FEISHU_GROUP_WARNING_TEXT[chat.refusal] : '');
  return verdictOf(chat.refusal);
}

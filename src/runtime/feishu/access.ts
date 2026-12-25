/** Who may reach the bot in the bound group: the owner always may, and everybody else only when `accessMode` is `everyone`. */
import type { DatabaseSync } from 'node:sqlite';
import { setFeishuWarning, type FeishuBindingRecord, type FeishuMessageRecord } from '../../db/feishu.js';
import { feishuChatRefusal, type FeishuRefusal } from './binding.js';
import type { FeishuHookContext } from './hooks.js';
import { within } from './retry.js';

export const GROUP_CHECK_TTL_MS = 10 * 60_000;
const GROUP_CHECK_TIMEOUT_MS = 10_000;

export const FEISHU_GROUP_WARNING_TEXT: Record<FeishuRefusal, string> = {
  external_group: '绑定的群已变为外部群，其他成员的 @ 已暂停；主人不受影响。',
  chat_unreadable: '暂时读不到绑定群的信息，无法确认是否为内部群，其他成员的 @ 已暂停；主人不受影响。',
};

interface CachedGroupCheck {
  refusal?: FeishuRefusal;
  checkedAt: number;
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
  return entry !== undefined && now >= entry.checkedAt && now - entry.checkedAt < GROUP_CHECK_TTL_MS;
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

/**
 * Runs in the intake lane before a stored message is submitted, so it may ask Feishu without delaying the
 * acknowledgement. Non-owner messages require confirming the bound group is still internal (cached for 10 minutes);
 * owner messages are unaffected. `drop`: the message is neither run nor answered.
 */
export async function checkBeforeSubmit(
  ctx: FeishuHookContext,
  row: FeishuMessageRecord,
  binding: FeishuBindingRecord,
): Promise<'run' | 'drop'> {
  if (isOwnerOf(binding, row.senderOpenId)) return 'run';
  if (!isAllowed(ctx.db, binding, row.senderOpenId)) return 'drop';

  const key = cacheKeyOf(binding);
  const cache = cacheFor(ctx.db);
  const now = ctx.now();
  const cached = cache.get(key);
  if (isFreshCache(cached, now)) {
    applyGroupWarning(ctx.db, binding, cached.refusal ? FEISHU_GROUP_WARNING_TEXT[cached.refusal] : '');
    return cached.refusal ? 'drop' : 'run';
  }

  const transport = ctx.transport();
  if (!transport) {
    applyGroupWarning(ctx.db, binding, FEISHU_GROUP_WARNING_TEXT.chat_unreadable);
    return 'drop';
  }

  const chat = await feishuChatRefusal(() => within(transport.chatInfo(binding.appId, binding.chatId), GROUP_CHECK_TIMEOUT_MS));
  if (ctx.stopping()) return 'drop';

  const current = ctx.bindingFor(row);
  if (!current || current.appId !== binding.appId || current.epoch !== binding.epoch || current.chatId !== binding.chatId) {
    return 'drop';
  }
  if (!isAllowed(ctx.db, current, row.senderOpenId)) return 'drop';

  cache.set(key, { ...(chat.refusal ? { refusal: chat.refusal } : {}), checkedAt: ctx.now() });
  applyGroupWarning(ctx.db, current, chat.refusal ? FEISHU_GROUP_WARNING_TEXT[chat.refusal] : '');
  return chat.refusal ? 'drop' : 'run';
}

/**
 * Binding without codes, and who may reach the bot.
 *
 * The open_id returned by the scan is the expected owner; the expected owner's first qualifying @ binds that group.
 * Anybody else's @ while waiting never binds and never reaches the bot: it is kept as a short-lived candidate the
 * logged-in web user can confirm ("this is me" / "make owner"). That covers a scan without open_id, an id that
 * differs between scan and group, and changing the owner.
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  activateFeishuBinding,
  describeFeishuCandidate,
  getFeishuBinding,
  getFeishuCandidate,
  listFeishuCandidates,
  putFeishuCandidate,
  setFeishuWaitingError,
  type FeishuBindingRecord,
  type FeishuFirstMessage,
} from '../../db/feishu.js';
import type { FeishuChatInfo, FeishuInboundMessage } from './transport.js';

export const CANDIDATE_TTL_MS = 30 * 60_000;
export const CANDIDATE_MAX = 10;
const PREVIEW_CHARS = 20;

export type FeishuIgnoreReason = 'no_id' | 'not_group' | 'not_user' | 'not_mentioned' | 'other_chat' | 'not_allowed' | 'suspended';
export type FeishuVerdict = { kind: 'accept' } | { kind: 'bind' } | { kind: 'candidate' } | { kind: 'ignore'; reason: FeishuIgnoreReason };
/** Same codes as the web contract (`FeishuCandidate.refusal`), also stored in the candidate's `refusal` column. */
export type FeishuRefusal = 'external_group' | 'chat_unreadable';
const isRefusal = (raw: string): raw is FeishuRefusal => raw === 'external_group' || raw === 'chat_unreadable';

/**
 * `last_error` is shown to the user as is: plain Chinese, no codes, no English, no ids. The candidate list keeps the
 * refusal codes (the web contract maps them itself).
 */
export const FEISHU_REFUSAL_TEXT: Record<FeishuRefusal, string> = {
  external_group: '这是外部群（有公司以外的成员），不能绑定。请换一个只有本公司成员的群，再 @ 机器人一次。',
  chat_unreadable: '读不到这个群的信息，暂时不能绑定。请确认机器人还在群里，过一会儿再 @ 它一次。',
};
export type FeishuGroupLost = 'bot_removed' | 'chat_disbanded';
export const FEISHU_GROUP_LOST_TEXT: Record<FeishuGroupLost, string> = {
  bot_removed: '机器人已被移出绑定的群，群里的消息收不到了。可以在这里换一个群。',
  chat_disbanded: '绑定的群已解散。可以在这里换一个群。',
};

export const FEISHU_TOPIC_OVERDUE_TEXT = '新主人的话题还没开好，消息会先排着，正在重试。';

/** Pure decision on ids delivered by Feishu. Once bound, only whom `allowed` names gets through. */
export function judgeFeishuMessage(
  b: FeishuBindingRecord,
  msg: FeishuInboundMessage,
  allowed: (openId: string) => boolean = (openId) => openId === b.ownerOpenId,
): FeishuVerdict {
  if (!msg.messageId || !msg.chatId) return { kind: 'ignore', reason: 'no_id' };
  if (msg.chatType !== 'group') return { kind: 'ignore', reason: 'not_group' };
  if (msg.senderType !== 'user' || !msg.senderOpenId) return { kind: 'ignore', reason: 'not_user' };
  if (!b.botOpenId || !msg.mentionedBot) return { kind: 'ignore', reason: 'not_mentioned' };
  if (b.status === 'waiting_group') {
    return b.expectedOwnerOpenId !== '' && msg.senderOpenId === b.expectedOwnerOpenId ? { kind: 'bind' } : { kind: 'candidate' };
  }
  // Another group is only ever ignored: anybody can add a bot to a group, so it must not affect this binding.
  if (msg.chatId !== b.chatId) return { kind: 'ignore', reason: 'other_chat' };
  if (b.status !== 'active') return { kind: 'ignore', reason: 'suspended' };
  return allowed(msg.senderOpenId) ? { kind: 'accept' } : { kind: 'ignore', reason: 'not_allowed' };
}

/** Fail closed: only an explicit `external: false` on a group whose status is missing or `normal` may be bound. */
export async function feishuChatRefusal(
  chatInfo: () => Promise<FeishuChatInfo>,
): Promise<{ refusal?: FeishuRefusal; name: string }> {
  let info: FeishuChatInfo;
  try {
    info = await chatInfo();
  } catch {
    return { refusal: 'chat_unreadable', name: '' };
  }
  const name = info.name ?? '';
  if (info.external === true) return { refusal: 'external_group', name };
  if (info.external !== false || (info.chatStatus !== undefined && info.chatStatus !== 'normal')) return { refusal: 'chat_unreadable', name };
  return { name };
}

export type FeishuBindResult =
  | { kind: 'bound'; epoch: number }
  | { kind: 'refused'; refusal: FeishuRefusal }
  | { kind: 'lost' }
  | { kind: 'gone' };

/**
 * Taken before asking Feishu something and called afterwards, right before writing: whether the bot still has the
 * very binding the question was about. It may have been unbound meanwhile, or unbound and scanned into a new app.
 */
export function sameFeishuBinding(db: DatabaseSync, botId: string): () => boolean {
  const before = getFeishuBinding(db, botId);
  return () => {
    const now = getFeishuBinding(db, botId);
    return before !== undefined && now?.appId === before.appId && now.epoch === before.epoch;
  };
}

/** The expected owner mentioned the bot in a group while waiting. A refused group leaves the binding waiting. */
export async function bindAsOwner(
  db: DatabaseSync,
  botId: string,
  msg: FeishuInboundMessage,
  name: string,
  now: () => number,
  chatInfo: () => Promise<FeishuChatInfo>,
  first?: FeishuFirstMessage,
): Promise<FeishuBindResult> {
  const same = sameFeishuBinding(db, botId);
  const chat = await feishuChatRefusal(chatInfo);
  if (!same()) return { kind: 'lost' };
  if (chat.refusal) {
    setFeishuWaitingError(db, botId, FEISHU_REFUSAL_TEXT[chat.refusal], now());
    return { kind: 'refused', refusal: chat.refusal };
  }
  return activateFeishuBinding(db, botId, { openId: msg.senderOpenId, name }, { id: msg.chatId, name: chat.name }, now(), first);
}

/**
 * Somebody else mentioned the bot while waiting: remembered for the web only, one per person, bounded in number and
 * age. Listed before Feishu is asked anything; the names follow. A repeat in the same group reuses what is known, so
 * one person cannot cause a stream of lookups either.
 */
export async function recordCandidate(
  db: DatabaseSync,
  botId: string,
  msg: FeishuInboundMessage,
  now: () => number,
  memberName: () => Promise<string>,
  chatInfo: () => Promise<FeishuChatInfo>,
): Promise<'recorded' | 'duplicate'> {
  const known = listFeishuCandidates(db, botId, now() - CANDIDATE_TTL_MS).find(
    (c) => c.senderOpenId === msg.senderOpenId && c.chatId === msg.chatId && c.refusal === '' && c.senderName !== '' && c.chatName !== '',
  );
  const listed = putFeishuCandidate(db, {
    botId,
    messageId: msg.messageId,
    chatId: msg.chatId,
    chatName: known?.chatName ?? '',
    refusal: '',
    senderOpenId: msg.senderOpenId,
    senderName: known?.senderName ?? '',
    preview: Array.from(msg.text.replace(/\s+/g, ' ').trim()).slice(0, PREVIEW_CHARS).join(''),
    createdAt: now(),
  }, CANDIDATE_MAX);
  if (!listed) return 'duplicate';
  if (known) return 'recorded';
  const same = sameFeishuBinding(db, botId);
  const [senderName, chat] = await Promise.all([memberName(), feishuChatRefusal(chatInfo)]);
  if (same()) describeFeishuCandidate(db, { botId, messageId: msg.messageId, senderName, chatName: chat.name, refusal: chat.refusal ?? '' });
  return 'recorded';
}

/**
 * What the web shows (same shape as the web contract's `FeishuCandidate`). Two people with one nickname are told
 * apart by group, time, the words typed and the id tail.
 */
export interface FeishuCandidateView {
  messageId: string;
  senderName: string;
  senderIdTail: string;
  chatName: string;
  preview: string;
  createdAt: number;
  refusal?: FeishuRefusal;
}

export function candidateViews(db: DatabaseSync, botId: string, now: number): FeishuCandidateView[] {
  return listFeishuCandidates(db, botId, now - CANDIDATE_TTL_MS).map((c) => ({
    messageId: c.messageId,
    senderName: c.senderName,
    senderIdTail: c.senderOpenId.slice(-4),
    chatName: c.chatName,
    preview: c.preview,
    createdAt: c.createdAt,
    ...(isRefusal(c.refusal) ? { refusal: c.refusal } : {}),
  }));
}

/**
 * The logged-in web user picked a candidate. The group is checked again: it may have changed since. The group gets a
 * short confirmation on that message; its words are not run, because the pick may come a while later.
 */
export async function confirmCandidate(
  db: DatabaseSync,
  botId: string,
  messageId: string,
  now: () => number,
  chatInfo: (chatId: string) => Promise<FeishuChatInfo>,
): Promise<FeishuBindResult> {
  const c = getFeishuCandidate(db, botId, messageId, now() - CANDIDATE_TTL_MS);
  if (!c) return { kind: 'gone' };
  const same = sameFeishuBinding(db, botId);
  const chat = await feishuChatRefusal(() => chatInfo(c.chatId));
  if (!same()) return { kind: 'gone' };
  if (chat.refusal) return { kind: 'refused', refusal: chat.refusal };
  return activateFeishuBinding(
    db,
    botId,
    { openId: c.senderOpenId, name: c.senderName },
    { id: c.chatId, name: chat.name || c.chatName },
    now(),
    { messageId, senderOpenId: c.senderOpenId, body: '', preset: 'bound' },
  );
}

/**
 * 排队中的回执行抬头：**不许**把自己写给自己的回执画成「收到 <这只 Bot> 的消息（排队中）」。
 *
 * 生产现场（2026-11-24，豆见 会话 494，分身 `samwupnaf3qqc3`）：回执排队十几分钟，界面上同时挂着
 * 「任务 #samwupnaf3qqc3 的回执没能送到」和一行「收到 豆见 的消息（排队中）［分身 #samwupnaf3qqc3 完成] …」。
 * 后半句来自 `QueuedMessageRow` 的通用分支——它只看到 `origin: 'bot'` + `from`，看不出这是一条自投递的平台通知：
 * `workspace` 侧（`live-view.ts`）的队列投影当时只带了 `from`，把 `entry.data` 里的 `notice` / `to` 丢了。
 *
 * 落地行（`ChatMessageList` 的 `describeBotMessage`）早就按 `notice` / `from === to` 分类了（D123 / D222），
 * 队列这一侧补齐同一套判据。措辞写在 `lib/botMessageKind`，本用例在 Node 里直接 import 它。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb } from './helpers/web.js';

const { isSelfAddressed, queuedNoticeLead, queuedRowLead, PLATFORM_NOTICE_LEAD, SUBAGENT_DONE_LEAD } = await importWeb(
  'lib/botMessageKind',
);

const SELF = 'bot-dj7z';
const PEER = 'bot-other';

/** 队列里的一条（`QueuedSubmission` 里与抬头有关的那几个字段，服务端投影后的那份）。 */
interface QueuedItem {
  id?: string;
  text?: string;
  mode?: 'steer' | 'followUp';
  origin?: 'user' | 'bot' | 'system';
  from?: string;
  to?: string;
  notice?: 'worker-round' | 'subagent-done' | 'work-batch';
}

const queued = (over: Partial<QueuedItem>): QueuedItem => ({
  id: '396372',
  text: '［分身 #samwupnaf3qqc3 完成] 修好了\n\n## 结论\n…',
  mode: 'followUp',
  origin: 'bot',
  from: SELF,
  ...over,
});

test('分身回执排队时：抬头是「分身完成」，不是「收到 <这只 Bot> 的消息」', () => {
  const item = queued({ notice: 'subagent-done', to: SELF });
  assert.equal(queuedRowLead(item, '豆见'), SUBAGENT_DONE_LEAD);
  assert.equal(queuedRowLead(item, '豆见').includes('收到'), false, '不出现「收到 … 的消息」抬头');
});

test('自投递但 notice 这一版不认识：退成「平台通知」，也不点名自己', () => {
  const item = queued({ to: SELF });
  assert.equal(queuedRowLead(item, '豆见'), PLATFORM_NOTICE_LEAD);
  assert.equal(queuedRowLead(item, '豆见').includes('豆见'), false, '不把某只 Bot 的名字放在两端');
});

test('真·别的 Bot 发来的消息：照旧「收到 <对方> 的消息」', () => {
  const item = queued({ from: PEER, to: SELF });
  assert.equal(isSelfAddressed(item.from, item.to), false);
  assert.equal(queuedRowLead(item, '国贸'), '收到 国贸 的消息');
});

test('空 id 是「不知道对方是谁」，不是「自己」：不许误判成平台通知', () => {
  assert.equal(isSelfAddressed(undefined, SELF), false);
  assert.equal(isSelfAddressed('', ''), false);
  assert.equal(queuedRowLead(queued({ from: '' }), '未知发送方'), '收到 未知发送方 的消息');
});

test('合并回执窗口 / 后台回合结束：同一套判据（notice 白名单）', () => {
  assert.equal(queuedNoticeLead('work-batch'), '收到任务回执');
  assert.equal(queuedNoticeLead('worker-round'), '后台回合结束');
  assert.equal(queuedNoticeLead(undefined), undefined, '没有标记就交给调用方的通用分支');
});

import assert from 'node:assert/strict';
import test from 'node:test';

import { countsAsUnread, type ThreadEntry } from '../src/contracts/thread.js';
import { h, importWeb, renderUi } from './helpers/web.js';

const {
  USER_IDLE_TIMEOUT_MS,
  RESUME_CATCHUP_GRACE_MS,
  UNREAD_DIVIDER_TOP_PADDING,
  isValidEntrySeq,
  maxUnreadEntrySeq,
  maxLoadedEntrySeq,
  resolveConfirmableReadSeq,
  isTranscriptBehindUnread,
  countUnreadEntries,
  isUserIdle,
  isResumeGraceActive,
  canAutoMarkRead,
  shouldFreezeAutoScroll,
  resolveAwayAnchorSeq,
  isStaleBotSwitchFrame,
  resolveRemoteReadDividerAnchor,
  findUnreadDividerTarget,
  computeUnreadScrollPlan,
  formatScrollBottomLabel,
} = await importWeb<any>('lib/unreadAnchor');

const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');

const BOT = {
  id: 'bot-a',
  name: '测试助手',
  avatar: { emoji: '🤖', color: '#6366f1' },
};

function makeEntry(partial: Partial<ThreadEntry> & { id: string; seq: number; role: ThreadEntry['role'] }): ThreadEntry {
  return {
    conversationId: 'conv-1',
    kind: partial.role === 'user' ? 'app.chat' : 'pi.message',
    text: '',
    ts: 1700000000000 + partial.seq * 1000,
    ...partial,
  };
}

test('工作区卡片算未读（Bot 主动交付的入口），半截 entry 不算可渲染未读', () => {
  const card = makeEntry({
    id: 'w1',
    seq: 20,
    role: 'workspace-card',
    text: '/srv/app',
    workspace: { botId: 'bot-a', envId: 'local', path: '/srv/app' },
  });
  // 只有一条卡片时侧栏也要亮：与 bot-file / secret-request 同一类「Bot 主动交付」。
  assert.equal(countsAsUnread(card), true);
  assert.equal(countUnreadEntries([card], 0), 1, '已读水线在 0 → 窗口里这一条算 1 个未读');
  assert.equal(maxUnreadEntrySeq([card]), 20);

  // 半截 entry（旧数据 / 投影缺字段）画不出卡片：不占未读锚点，但仍是「服务端说过的最后一句」。
  const half = makeEntry({ id: 'w2', seq: 21, role: 'workspace-card', text: '' });
  const reply = makeEntry({ id: 'a1', seq: 22, role: 'assistant', text: '改完了' });
  assert.equal(maxLoadedEntrySeq([card, half, reply]), 22);
  assert.equal(maxLoadedEntrySeq([half]), 0, '只有半截卡片 → 没有可渲染的未读行');
  assert.equal(maxUnreadEntrySeq([half]), 21);
});

// ------------------------------------------------------------------ 1. countsAsUnread & seq helpers

test('countsAsUnread 与 maxUnreadEntrySeq / countUnreadEntries 共享同一未读口径并忽略临时占位条', () => {
  const entries: ThreadEntry[] = [
    makeEntry({ id: 'e1', seq: 1, role: 'user', text: '问题 1' }),
    makeEntry({ id: 'e2', seq: 2, role: 'assistant', text: '', thinking: '思考中' }),
    makeEntry({ id: 'e3', seq: 3, role: 'tool', toolName: 'bash', text: 'ok' }),
    makeEntry({ id: 'e4', seq: 4, role: 'assistant', text: '回答 1' }),
    makeEntry({ id: 'e5', seq: 5, role: 'bot-file', text: '', attachments: [{ name: 'a.png', kind: 'image', url: '/u/a.png' }] }),
    makeEntry({ id: 'e6', seq: 6, role: 'scheduled-report', text: '定时报告' }),
    makeEntry({ id: 'temp-1', seq: Number.MAX_SAFE_INTEGER, role: 'user', text: '刚发的消息' }),
  ];

  assert.equal(countsAsUnread(entries[0]), false);
  assert.equal(countsAsUnread(entries[1]), false);
  assert.equal(countsAsUnread(entries[2]), false);
  assert.equal(countsAsUnread(entries[3]), true);
  assert.equal(countsAsUnread(entries[4]), true);
  assert.equal(countsAsUnread(entries[5]), true);

  assert.equal(isValidEntrySeq(4), true);
  assert.equal(isValidEntrySeq(Number.MAX_SAFE_INTEGER), false);
  assert.equal(isValidEntrySeq(0), false);

  assert.equal(maxUnreadEntrySeq(entries), 6);
  assert.equal(maxLoadedEntrySeq(entries), 6);
  // 正文尚未加载（entries 为空）时，可确认水线为 0，且判定落后于服务端未读快照（#467）
  assert.equal(resolveConfirmableReadSeq([], 14), 0);
  assert.equal(isTranscriptBehindUnread([], 14), true);
  assert.equal(isTranscriptBehindUnread([], 0), false);
  // 正文只加载到 seq=6，服务端最新未读到了 10：可确认水线不越过 6，且判定仍在追赶
  assert.equal(resolveConfirmableReadSeq(entries, 10), 6);
  assert.equal(isTranscriptBehindUnread(entries, 10), true);
  assert.equal(isTranscriptBehindUnread(entries, 6), false);
  // /reset 后新话题只有 pi.reset 分隔条（seq=15），旧话题最后一条未读为 14：可确认到 14 且不越界到 15
  const resetOnly: ThreadEntry[] = [
    makeEntry({ id: 'r15', seq: 15, role: 'system', kind: 'pi.reset', text: '' }),
  ];
  assert.equal(resolveConfirmableReadSeq(resetOnly, 14), 14);
  assert.equal(isTranscriptBehindUnread(resetOnly, 14), false);
  assert.equal(isTranscriptBehindUnread(resetOnly, 18), true);

  assert.equal(countUnreadEntries(entries, 4), 2);
  assert.equal(countUnreadEntries(entries, 6), 0);
  assert.equal(countUnreadEntries(entries, 0), 3);
  // 截断窗口兜底：取窗口内计数与服务端未读数的较大值
  assert.equal(countUnreadEntries(entries, 4, 12), 12);
});

// ------------------------------------------------------------------ 2. 多端活跃度门控与唤醒保护窗（注入时钟，零真钟依赖）

test('canAutoMarkRead 要求六条件同时满足：可见 + 聚焦 + 非挂机 + 在底 + 已初始定位 + 不在唤醒补拉窗（含正文追赶期）', () => {
  const t0 = 1_000_000;
  const base = {
    visible: true,
    focused: true,
    lastInteractionAt: t0,
    now: t0 + 10_000,
    atBottom: true,
    initialized: true,
    resumeGraceActive: false,
    transcriptLagging: false,
  };

  assert.equal(canAutoMarkRead(base), true);
  assert.equal(canAutoMarkRead({ ...base, visible: false }), false, '退到后台绝不自动已读');
  assert.equal(canAutoMarkRead({ ...base, focused: false }), false, '失焦窗口绝不自动推跨端已读');
  assert.equal(
    canAutoMarkRead({ ...base, now: t0 + USER_IDLE_TIMEOUT_MS }),
    false,
    '挂机达 30s 绝不自动推跨端已读',
  );
  assert.equal(canAutoMarkRead({ ...base, atBottom: false }), false, '未滑到底部绝不自动已读');
  assert.equal(canAutoMarkRead({ ...base, initialized: false }), false, '切 Bot 定位完成前绝不自动已读');
  assert.equal(
    canAutoMarkRead({ ...base, resumeGraceActive: true }),
    false,
    '唤醒补拉保护窗内绝不提前开闸（防 /api/unread 早于 catchUpTranscript 吞未读）',
  );
  assert.equal(
    canAutoMarkRead({ ...base, transcriptLagging: true }),
    false,
    '本地已加载正文尚落后于服务端最新未读 seq 时绝不自动开闸（#467）',
  );

  const grace = { anchorSeq: 10, until: t0 + RESUME_CATCHUP_GRACE_MS, allowAutoPosition: true };
  assert.equal(isResumeGraceActive(grace, t0 + RESUME_CATCHUP_GRACE_MS - 1), true);
  assert.equal(isResumeGraceActive(grace, t0 + RESUME_CATCHUP_GRACE_MS), false);
  assert.equal(
    isResumeGraceActive(grace, t0 + RESUME_CATCHUP_GRACE_MS + 5_000, { transcriptLagging: true }),
    true,
    '慢网重连超过 1.5s 但正文尚未追平服务端未读时，唤醒保护窗保持生效（#467）',
  );
  assert.equal(isResumeGraceActive(null, t0, { transcriptLagging: true }), false);
});

test('shouldFreezeAutoScroll：退后台与挂机冻结贴底，桌面分屏未挂机时保持流式跟底', () => {
  const t0 = 1_000_000;
  assert.equal(isUserIdle(t0, t0 + USER_IDLE_TIMEOUT_MS - 1), false);
  assert.equal(isUserIdle(t0, t0 + USER_IDLE_TIMEOUT_MS), true);

  assert.equal(
    shouldFreezeAutoScroll({ visible: false, lastInteractionAt: t0, now: t0 + 500 }),
    true,
    '退到后台立刻冻结贴底',
  );
  assert.equal(
    shouldFreezeAutoScroll({ visible: true, lastInteractionAt: t0, now: t0 + 10_000 }),
    false,
    '前台活跃不冻结贴底（包括分屏失焦但未挂机）',
  );
  assert.equal(
    shouldFreezeAutoScroll({ visible: true, lastInteractionAt: t0, now: t0 + USER_IDLE_TIMEOUT_MS }),
    true,
    '挂机超时冻结贴底，防止长回复滚过头',
  );
});

test('resolveAwayAnchorSeq：分屏失焦转挂机/后台保留未确认水线，不把未读消息吞进基线', () => {
  // 分屏失焦期间（autoReadAllowed=false）来了 seq=12，而 currentMark=10：基线必须停在 10
  assert.equal(
    resolveAwayAnchorSeq({ currentMark: 10, prevMaxUnreadSeq: 12, autoReadAllowed: false }),
    10,
  );
  // 正常前台已读（autoReadAllowed=true）离开时：取两者较大值 12
  assert.equal(
    resolveAwayAnchorSeq({ currentMark: 10, prevMaxUnreadSeq: 12, autoReadAllowed: true }),
    12,
  );
  // 本地尚无水线时退回 prevMaxUnreadSeq
  assert.equal(
    resolveAwayAnchorSeq({ currentMark: undefined, prevMaxUnreadSeq: 8, autoReadAllowed: false }),
    8,
  );
});

test('isStaleBotSwitchFrame：覆盖普通切 Bot 与从空/报错 Bot(conversationId=null)切出的首帧竞态', () => {
  // 从 Bot A (conv-a) 切到 Bot B，首帧数据仍停留在 A
  assert.equal(
    isStaleBotSwitchFrame({
      botChanged: true,
      botId: 'bot-b',
      transcriptLoading: false,
      conversationId: 'conv-a',
      prevConversationId: 'conv-a',
      entriesChanged: false,
    }),
    true,
  );
  // 从无会话/加载失败 Bot (null) 切到 Bot B，首帧仍为空
  assert.equal(
    isStaleBotSwitchFrame({
      botChanged: true,
      botId: 'bot-b',
      transcriptLoading: false,
      conversationId: null,
      prevConversationId: null,
      entriesChanged: false,
    }),
    true,
  );
  // 同步替换了 conversationId 或 entries 的情况不是过期首帧
  assert.equal(
    isStaleBotSwitchFrame({
      botChanged: true,
      botId: 'bot-b',
      transcriptLoading: false,
      conversationId: 'conv-b',
      prevConversationId: 'conv-a',
      entriesChanged: true,
    }),
    false,
  );
});

test('resolveRemoteReadDividerAnchor：他端已读清理过期红线，本端自己确认已读则保留红线防跳动', () => {
  // 本端自己刚确认读到 15（lastSelfConfirmedMark=15）：保留分割线 10，避免 28px 布局跳动
  assert.equal(
    resolveRemoteReadDividerAnchor({
      currentAnchorSeq: 10,
      activeReadMark: 15,
      lastSelfConfirmedMark: 15,
      maxUnreadSeq: 15,
    }),
    10,
  );
  // 手机端看完推来 SSE read=15（> lastSelfConfirmedMark=10 且 >= maxUnreadSeq=15）：清掉过期红线
  assert.equal(
    resolveRemoteReadDividerAnchor({
      currentAnchorSeq: 10,
      activeReadMark: 15,
      lastSelfConfirmedMark: 10,
      maxUnreadSeq: 15,
    }),
    null,
  );
  // 手机端读了一半（12 < maxUnreadSeq=15）：前移锚点到 12
  assert.equal(
    resolveRemoteReadDividerAnchor({
      currentAnchorSeq: 10,
      activeReadMark: 12,
      lastSelfConfirmedMark: 10,
      maxUnreadSeq: 15,
    }),
    12,
  );
});

// ------------------------------------------------------------------ 3. 分割线定位与折叠行映射

test('findUnreadDividerTarget 跳过用户/工具/空思考/空 bot-file 行，精准命中首条有效未读可见行', () => {
  const entries: ThreadEntry[] = [
    makeEntry({ id: 'u1', seq: 10, role: 'user', text: '旧问题' }),
    makeEntry({ id: 'a1', seq: 11, role: 'assistant', text: '旧回答' }),
    makeEntry({ id: 'u2', seq: 12, role: 'user', text: '新问题' }),
    makeEntry({ id: 't1', seq: 13, role: 'tool', toolName: 'read', text: 'file' }),
    makeEntry({ id: 'bf-empty', seq: 13.5, role: 'bot-file', text: '' }),
    makeEntry({ id: 'a2', seq: 14, role: 'assistant', text: '第一条未读回答' }),
    makeEntry({ id: 'a3', seq: 15, role: 'assistant', text: '第二条未读回答' }),
  ];
  const rows = entries.map((entry, index) => ({
    entry,
    rowKey: `${entry.id}\u0000${entry.seq}`,
    index,
    hidden: false,
  }));

  const target = findUnreadDividerTarget({ rows, entries, anchorSeq: 11 });
  assert.deepEqual(target, {
    rowKey: 'a2\u000014',
    firstUnreadSeq: 14,
    truncatedBeforeWindow: false,
  });

  // 已读到最新或 anchorSeq=null 时不显示分割线
  assert.equal(findUnreadDividerTarget({ rows, entries, anchorSeq: 15 }), null);
  assert.equal(findUnreadDividerTarget({ rows, entries, anchorSeq: null }), null);

  // 新建空 Bot 离开后来了首条回复（anchorSeq=0）也能命中
  const firstReplyTarget = findUnreadDividerTarget({ rows, entries, anchorSeq: 0 });
  assert.equal(firstReplyTarget?.rowKey, 'a1\u000011');
});

test('findUnreadDividerTarget 将带过程组的无头正文（hideBubbleHeader）对齐到同轮 showTurnHeader 正上方', () => {
  const entries: ThreadEntry[] = [
    makeEntry({ id: 'u1', seq: 10, role: 'user', text: '帮我查一下' }),
    makeEntry({ id: 'p1', seq: 11, role: 'tool', toolName: 'grep', text: 'result' }),
    makeEntry({ id: 'a1', seq: 12, role: 'assistant', text: '查到了结果' }),
  ];
  const rows = [
    { entry: entries[0], rowKey: 'u1\u000010', index: 0, hidden: false },
    {
      entry: entries[1],
      rowKey: 'p1\u000011',
      index: 1,
      hidden: false,
      showTurnHeader: true,
      processGroup: { steps: [] },
    },
    {
      entry: entries[2],
      rowKey: 'a1\u000012',
      index: 2,
      hidden: false,
      hideBubbleHeader: true,
    },
  ];

  const target = findUnreadDividerTarget({ rows, entries, anchorSeq: 9 });
  assert.deepEqual(target, {
    rowKey: 'p1\u000011',
    firstUnreadSeq: 12,
    truncatedBeforeWindow: false,
  });
});

test('findUnreadDividerTarget：旧 workCard 回执不倒挂到几十条已读消息之前，无更新未读行时才兜底指向旧卡', () => {
  const oldDispatch = makeEntry({ id: 'd1', seq: 10, role: 'task-card', taskId: 'task-1', text: '很久前派单' });
  const oldReply = makeEntry({ id: 'a50', seq: 50, role: 'assistant', text: '已读到第 50 条' });
  const newReply = makeEntry({ id: 'a55', seq: 55, role: 'assistant', text: '新的未读回复' });
  const lateTaskDone = makeEntry({
    id: 'r60',
    seq: 60,
    role: 'bot-message',
    taskId: 'task-1',
    direction: 'reply',
    text: '旧任务完成了',
  });
  const entries = [oldDispatch, oldReply, newReply, lateTaskDone];

  const rows = [
    {
      entry: oldDispatch,
      rowKey: 'd1\u000010',
      index: 0,
      hidden: false,
      workCard: { taskId: 'task-1', stages: [{ entryId: 'd1' }, { entryId: 'r60' }] },
    },
    { entry: oldReply, rowKey: 'a50\u000050', index: 1, hidden: false },
    { entry: newReply, rowKey: 'a55\u000055', index: 2, hidden: false },
    { entry: lateTaskDone, rowKey: 'r60\u000060', index: 3, hidden: true },
  ];

  // 水线在 50：虽然 d1 的工作卡里折进了 seq=60，但存在真实的新未读行 a55，优先挂在 a55 之前
  assert.deepEqual(findUnreadDividerTarget({ rows, entries, anchorSeq: 50 }), {
    rowKey: 'a55\u000055',
    firstUnreadSeq: 55,
    truncatedBeforeWindow: false,
  });

  // 水线在 55：只有旧工作卡的 seq=60 回执未读，此时兜底指向旧工作卡行 d1
  assert.deepEqual(findUnreadDividerTarget({ rows, entries, anchorSeq: 55 }), {
    rowKey: 'd1\u000010',
    firstUnreadSeq: 60,
    truncatedBeforeWindow: false,
  });
});

test('findUnreadDividerTarget 支持 reportStack 与截断窗口标记', () => {
  const olderReport = makeEntry({ id: 's1', seq: 20, role: 'scheduled-report', scheduleId: 'sch-1', text: '汇报 1' });
  const newerReport = makeEntry({ id: 's2', seq: 22, role: 'scheduled-report', scheduleId: 'sch-1', text: '汇报 2' });
  const entries = [olderReport, newerReport];
  const rows = [
    { entry: olderReport, rowKey: 's1\u000020', index: 0, hidden: true },
    {
      entry: newerReport,
      rowKey: 's2\u000022',
      index: 1,
      hidden: false,
      reportStack: { head: newerReport, older: [olderReport] },
    },
  ];

  assert.deepEqual(findUnreadDividerTarget({ rows, entries, anchorSeq: 19 }), {
    rowKey: 's2\u000022',
    firstUnreadSeq: 20,
    truncatedBeforeWindow: false,
  });

  assert.deepEqual(findUnreadDividerTarget({ rows, entries, anchorSeq: 10, truncated: true }), {
    rowKey: 's2\u000022',
    firstUnreadSeq: 20,
    truncatedBeforeWindow: true,
  });
});

// ------------------------------------------------------------------ 4. 滚动落点规划 & 底部胶囊文案

test('computeUnreadScrollPlan：超一屏停在分割线顶部，一屏内直接贴底', () => {
  const anchorPlan = computeUnreadScrollPlan({
    dividerOffsetTop: 1500,
    scrollHeight: 2500,
    clientHeight: 600,
    followThreshold: 60,
  });
  assert.deepEqual(anchorPlan, {
    mode: 'anchor',
    targetTop: 1500 - UNREAD_DIVIDER_TOP_PADDING,
  });

  const bottomPlan = computeUnreadScrollPlan({
    dividerOffsetTop: 1500,
    scrollHeight: 2000,
    clientHeight: 600,
    followThreshold: 60,
  });
  assert.deepEqual(bottomPlan, {
    mode: 'bottom',
    targetTop: 2000,
  });

  const shortPlan = computeUnreadScrollPlan({
    dividerOffsetTop: 120,
    scrollHeight: 350,
    clientHeight: 600,
    followThreshold: 60,
  });
  assert.deepEqual(shortPlan, {
    mode: 'bottom',
    targetTop: 350,
  });
});

test('formatScrollBottomLabel 覆盖未读数、99+、流式生成中与普通回到底部', () => {
  assert.equal(formatScrollBottomLabel(3, false), '3 条未读');
  assert.equal(formatScrollBottomLabel(120, true), '99+ 条未读');
  assert.equal(formatScrollBottomLabel(0, true), '新回复生成中');
  assert.equal(formatScrollBottomLabel(0, false), '回到底部');
});

// ------------------------------------------------------------------ 5. ChatMessageList SSR 渲染验证

test('ChatMessageList 在默认 showTools=false 下带思考+隐藏工具过程组的未读回合正上方渲染分割线，不割裂 Bot 头像与正文', async () => {
  const entries: ThreadEntry[] = [
    makeEntry({ id: 'u1', seq: 10, role: 'user', text: '旧问题' }),
    makeEntry({ id: 'a1', seq: 11, role: 'assistant', text: '旧回答正文' }),
    makeEntry({ id: 'u2', seq: 12, role: 'user', text: '新问题正文' }),
    makeEntry({ id: 'a-think', seq: 13, role: 'assistant', text: '', thinking: '先读取文件排查' }),
    makeEntry({ id: 't1', seq: 14, role: 'tool', toolName: 'read', text: 'file content' }),
    makeEntry({ id: 'a2', seq: 15, role: 'assistant', text: '首条未读正文', thinking: '整理最终结论' }),
  ];

  const html = await renderUi(
    h(ChatMessageList, {
      entries,
      activeBot: BOT,
      allBots: [BOT],
      tasks: [],
      showThinking: true,
      showTools: false,
      unreadAnchorSeq: 11,
      onSelectBot: () => {},
    }),
  );
  const newQuestionIdx = html.indexOf('新问题正文');
  const dividerIdx = html.indexOf('data-unread-divider="true"');
  const firstUnreadIdx = html.indexOf('首条未读正文');
  const secondTurnHeaderIdx = html.indexOf(BOT.name, newQuestionIdx);
  assert.ok(dividerIdx > 0, '应当渲染未读分割线');
  assert.ok(html.includes('以下为未读消息'));
  assert.ok(
    newQuestionIdx < dividerIdx && dividerIdx < secondTurnHeaderIdx && secondTurnHeaderIdx < firstUnreadIdx,
    '分割线必须位于新回合 Bot 头部与过程组正上方，不得被中间隐藏 tool 截断而把头像和正文拦腰切开',
  );

  const htmlTruncated = await renderUi(
    h(ChatMessageList, {
      entries,
      activeBot: BOT,
      allBots: [BOT],
      tasks: [],
      transcriptTruncated: true,
      unreadAnchorSeq: 5,
      onSelectBot: () => {},
    }),
  );
  assert.ok(htmlTruncated.includes('更早还有未读消息 · 以下为最近未读'));

  const htmlNoUnread = await renderUi(
    h(ChatMessageList, {
      entries,
      activeBot: BOT,
      allBots: [BOT],
      tasks: [],
      unreadAnchorSeq: 15,
      onSelectBot: () => {},
    }),
  );
  assert.ok(!htmlNoUnread.includes('data-unread-divider'), '全部已读时不得渲染未读分割线');
});

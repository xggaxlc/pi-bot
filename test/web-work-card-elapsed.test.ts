/**
 * 聊天「任务卡片」与详情头的耗时文案。
 *
 * 进行中显示已进行时长（分钟级，不满 1 分钟说「不到 1 分钟」），已结束显示总耗时并附结束时间。
 * 没有可靠起点不写「0 分钟」。看板行缺席时，用阶段里最早的一条时间兜底。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const { formatTime, formatWorkDurationParts, formatWorkElapsedLabel, resolveWorkElapsedStart, resolveWorkTimestamps } = await importWeb<{
  formatTime: (ts?: number) => string;
  formatWorkDurationParts: (ms: number) => string;
  formatWorkElapsedLabel: (input: {
    status?: string;
    createdAt?: number | null;
    startedAt?: number | null;
    updatedAt?: number | null;
    completedAt?: number | null;
    now?: number;
  }) => string;
  resolveWorkElapsedStart: (
    row?: { status?: string; createdAt?: number | null; startedAt?: number | null } | null,
    stageTimes?: readonly number[],
  ) => number | undefined;
  resolveWorkTimestamps: (input: {
    status?: string;
    createdAt?: number | null;
    startedAt?: number | null;
    updatedAt?: number | null;
    completedAt?: number | null;
  }) => { start: number | null; end: number | null; active: boolean; ended: boolean };
}>('features/chat/handoff/handoffDescribe');

const { WorkCard } = await importWeb<{ WorkCard: any }>('features/board/WorkCard');
const { BotHandoffDialog } = await importWeb<{ BotHandoffDialog: any }>('features/chat/BotHandoffDialog');

const BOT = { id: 'bot-a', name: '热文采集' };
const PEER = { id: 'bot-b', name: '豆贝' };
const NOW = 1_732_694_400_000; // 2024-11-27 00:00:00 UTC，固定避免「今天」随跑测日期抖动

const boardTask = (over: Record<string, unknown> = {}): any => ({
  id: 't-hot',
  title: '9 平台热门文章抓取（品牌方/工厂/供应链）',
  spec: '',
  priority: 'normal',
  status: 'running',
  fromBotId: PEER.id,
  fromConversationId: 'conv-peer',
  toBotId: BOT.id,
  conversationId: 'conv-1',
  taskConversationId: 'conv-work',
  runtimeTaskId: null,
  depth: 1,
  progress: '',
  result: '',
  error: '',
  createdAt: NOW - 8 * 60 * 1000,
  updatedAt: NOW,
  completedAt: null,
  failureReason: '',
  resumeRound: 0,
  ...over,
});

const workCard = (over: Record<string, unknown> = {}): any => ({
  taskId: 't-hot',
  title: '9 平台热门文章抓取（品牌方/工厂/供应链）',
  direction: 'inbound',
  peerBotId: PEER.id,
  status: 'running',
  latest: '',
  stages: [{ entryId: 'e1', at: NOW - 8 * 60 * 1000, kind: 'card', label: '已派出', text: '', summary: '' }],
  decisions: [],
  ...over,
});

test('formatWorkDurationParts：分钟级，不满 1 分钟不写 0', () => {
  assert.equal(formatWorkDurationParts(0), '不到 1 分钟');
  assert.equal(formatWorkDurationParts(59_999), '不到 1 分钟');
  assert.equal(formatWorkDurationParts(60_000), '1 分钟');
  assert.equal(formatWorkDurationParts(8 * 60 * 1000), '8 分钟');
  assert.equal(formatWorkDurationParts(60 * 60 * 1000), '1 小时');
  assert.equal(formatWorkDurationParts((60 + 8) * 60 * 1000), '1 小时 8 分钟');
  assert.equal(formatWorkDurationParts(24 * 60 * 60 * 1000), '1 天');
  assert.equal(formatWorkDurationParts((24 + 3) * 60 * 60 * 1000), '1 天 3 小时');
});

test('formatWorkElapsedLabel：进行中 / 排队 / 已结束 / 缺字段', () => {
  assert.equal(
    formatWorkElapsedLabel({ status: 'running', createdAt: NOW - 8 * 60 * 1000, now: NOW }),
    '已进行 8 分钟',
  );
  assert.equal(
    formatWorkElapsedLabel({ status: 'running', createdAt: NOW - 30 * 1000, now: NOW }),
    '已进行不到 1 分钟',
  );
  assert.equal(
    formatWorkElapsedLabel({ status: 'queued', createdAt: NOW - 3 * 60 * 1000, now: NOW }),
    '已等待 3 分钟',
  );
  assert.equal(formatWorkElapsedLabel({ status: 'running', createdAt: 0, now: NOW }), '');
  assert.equal(formatWorkElapsedLabel({ status: 'running', createdAt: undefined, now: NOW }), '');
  assert.equal(formatWorkElapsedLabel({ status: 'running', createdAt: NOW + 60_000, now: NOW }), '');

  const ended = NOW;
  const started = NOW - 12 * 60 * 1000;
  assert.equal(
    formatWorkElapsedLabel({
      status: 'completed',
      createdAt: started,
      completedAt: ended,
      now: NOW + 60_000,
    }),
    `耗时 12 分钟 · ${formatTime(ended)}`,
  );
  assert.equal(
    formatWorkElapsedLabel({
      status: 'failed',
      createdAt: started,
      updatedAt: ended,
      completedAt: null,
      now: NOW + 60_000,
    }),
    `耗时 12 分钟 · ${formatTime(ended)}`,
  );
  assert.equal(
    formatWorkElapsedLabel({ status: 'timeout', createdAt: started, completedAt: started - 1, now: NOW }),
    formatTime(started),
  );
  assert.equal(
    formatWorkElapsedLabel({ status: undefined, createdAt: started, now: NOW }),
    formatTime(started),
  );

  // 进行中 / 终态优先 startedAt；排队仍用 createdAt（继续一轮后不应把排队等待算成已进行 25 小时）。
  assert.equal(
    formatWorkElapsedLabel({
      status: 'running',
      createdAt: NOW - 25 * 60 * 60 * 1000,
      startedAt: NOW - 2 * 60 * 1000,
      now: NOW,
    }),
    '已进行 2 分钟',
  );
  assert.equal(
    formatWorkElapsedLabel({
      status: 'queued',
      createdAt: NOW - 3 * 60 * 1000,
      startedAt: NOW - 2 * 60 * 1000,
      now: NOW,
    }),
    '已等待 3 分钟',
  );
  assert.equal(
    formatWorkElapsedLabel({
      status: 'completed',
      createdAt: NOW - 25 * 60 * 60 * 1000,
      startedAt: started,
      completedAt: ended,
      now: NOW + 60_000,
    }),
    `耗时 12 分钟 · ${formatTime(ended)}`,
  );
  // 缺起点时至少显示完成时刻，不丢 completedAt。
  assert.equal(
    formatWorkElapsedLabel({ status: 'completed', createdAt: 0, startedAt: null, completedAt: ended, now: NOW }),
    formatTime(ended),
  );
});

test('resolveWorkElapsedStart / resolveWorkTimestamps：排队用 createdAt，进行中/终态用 startedAt', () => {
  assert.equal(resolveWorkElapsedStart({ createdAt: 100 }, [50, 80]), 100);
  assert.equal(resolveWorkElapsedStart({ createdAt: 0 }, [80, 50]), 50);
  assert.equal(resolveWorkElapsedStart(undefined, [0, -1]), undefined);
  assert.equal(resolveWorkElapsedStart(null, []), undefined);
  assert.equal(resolveWorkElapsedStart({ status: 'running', createdAt: 100, startedAt: 200 }, [50]), 200);
  assert.equal(resolveWorkElapsedStart({ status: 'queued', createdAt: 100, startedAt: 200 }, [50]), 100);
  assert.equal(resolveWorkElapsedStart({ status: 'completed', createdAt: 100, startedAt: null }, []), 100);

  assert.deepEqual(resolveWorkTimestamps({ status: 'queued', createdAt: 100, startedAt: 200 }), {
    start: 100,
    end: null,
    active: true,
    ended: false,
  });
  assert.deepEqual(resolveWorkTimestamps({ status: 'running', createdAt: 100, startedAt: 200 }), {
    start: 200,
    end: null,
    active: true,
    ended: false,
  });
  assert.deepEqual(
    resolveWorkTimestamps({ status: 'failed', createdAt: 100, startedAt: 200, completedAt: 300, updatedAt: 290 }),
    { start: 200, end: 300, active: false, ended: true },
  );
});

test('工作卡进行中显示已进行时长，已结束显示总耗时', async () => {
  const running = await renderUi(
    h(WorkCard, {
      card: workCard(),
      task: boardTask(),
      peerBot: PEER,
      allBots: [BOT, PEER],
      nowMs: NOW,
    }),
  );
  assert.match(running, /data-testid="work-card-elapsed"/);
  assert.match(running, /已进行 8 分钟/);
  assert.match(running, /1 条记录/);
  assert.match(running, /来自/);
  assert.match(running, /豆贝/);

  const doneAt = NOW;
  const completed = await renderUi(
    h(WorkCard, {
      card: workCard({ status: 'completed' }),
      task: boardTask({
        status: 'completed',
        createdAt: NOW - 12 * 60 * 1000,
        completedAt: doneAt,
        updatedAt: doneAt,
      }),
      peerBot: PEER,
      allBots: [BOT, PEER],
      nowMs: NOW + 60_000,
    }),
  );
  assert.match(completed, /耗时 12 分钟/);
  assert.match(completed, new RegExp(formatTime(doneAt).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const noStart = await renderUi(
    h(WorkCard, {
      card: workCard({ stages: [] }),
      task: boardTask({ createdAt: 0, updatedAt: 0, completedAt: null }),
      peerBot: PEER,
      allBots: [BOT, PEER],
      nowMs: NOW,
    }),
  );
  assert.equal(noStart.includes('data-testid="work-card-elapsed"'), false);
  assert.equal(noStart.includes('0 分钟'), false);
});

test('没有看板行时，工作卡用阶段时间显示已进行时长', async () => {
  const html = await renderUi(
    h(WorkCard, {
      card: workCard({ stages: [{ entryId: 'e1', at: NOW - 5 * 60 * 1000, kind: 'card', label: '已派出', text: '', summary: '' }] }),
      peerBot: PEER,
      allBots: [BOT, PEER],
      nowMs: NOW,
    }),
  );
  assert.match(html, /已进行 5 分钟/);
});

test('详情头与卡片使用同一套耗时文案', async () => {
  const createdAt = Date.now() - 8 * 60 * 1000 - 15_000;
  const live = await renderUi(
    h(BotHandoffDialog, {
      open: true,
      onOpenChange: () => {},
      task: boardTask({ createdAt, updatedAt: Date.now() }),
      fromBot: PEER,
      toBot: BOT,
      allBots: [BOT, PEER],
    }),
  );
  assert.match(live, /data-testid="work-detail-elapsed"/);
  assert.match(live, /已进行 8 分钟/);
});

test('继续一轮后工作卡从 startedAt 起算，不把中间停着的时间算进去', async () => {
  const html = await renderUi(
    h(WorkCard, {
      card: workCard(),
      task: boardTask({
        createdAt: NOW - 25 * 60 * 60 * 1000,
        startedAt: NOW - 2 * 60 * 1000,
      }),
      peerBot: PEER,
      allBots: [BOT, PEER],
      nowMs: NOW,
    }),
  );
  assert.match(html, /已进行 2 分钟/);
  assert.equal(html.includes('25 小时') || html.includes('已进行 25'), false);
});

test('详情头终态不再显示耗时，结论卡用 startedAt 显示分秒，并保留完成时刻', async () => {
  const createdAt = NOW - 25 * 60 * 60 * 1000;
  const startedAt = NOW - 11 * 60 * 1000;
  const completedAt = NOW;
  const html = await renderUi(
    h(BotHandoffDialog, {
      open: true,
      onOpenChange: () => {},
      task: boardTask({
        status: 'completed',
        createdAt,
        startedAt,
        completedAt,
        updatedAt: completedAt,
        result: '已交付',
      }),
      fromBot: PEER,
      toBot: BOT,
      allBots: [BOT, PEER],
    }),
  );
  assert.equal(html.includes('data-testid="work-detail-elapsed"'), false, '头部终态不再重复耗时');
  assert.match(html, /任务执行结论/);
  assert.match(html, /耗时 11分0秒/);
  assert.match(html, new RegExp(formatTime(completedAt).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

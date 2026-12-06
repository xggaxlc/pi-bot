/**
 * 排队乐观态：mergeLiveState 双向 textsMatch + POST 成功用 submissionId 换 temp + 竞态防护 + 骨架渲染。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const {
  CLAIMED_QUEUE_GRACE_MS,
  claimTempQueueItem,
  mergeLiveState,
  noteClaimedQueueSubmission,
} = await importWeb<{
  CLAIMED_QUEUE_GRACE_MS: number;
  claimTempQueueItem: <T extends { id: string }>(queue: readonly T[], tempId: string, submissionId: string) => T[];
  mergeLiveState: (
    prev: { queue?: Array<{ id: string; text: string; mode?: string }> } | null,
    data: { queue?: Array<{ id: string; text: string; mode?: string }>; running?: boolean } | null | undefined,
    options?: { now?: number; claimedMap?: Map<string, number> },
  ) => { queue: Array<{ id: string; text: string; mode?: string }> } | null;
  noteClaimedQueueSubmission: (submissionId: string, now?: number, claimedMap?: Map<string, number>) => void;
}>('app/appEventHelpers');

const { textsMatch } = await importWeb<{
  textsMatch: (a: string, b: string) => boolean;
}>('store/reducers');

const { QueuedRowSkeleton } = await importWeb<{
  QueuedRowSkeleton: (props: { text?: string }) => unknown;
}>('features/chat/area/QueuedMessagesPanel');

test('textsMatch：远端是本地前缀 / 本地比远端更长 都算同一条', () => {
  assert.equal(textsMatch('你好世界', '你好'), true, '远端以本地为前缀');
  assert.equal(textsMatch('你好', '你好世界'), true, '本地比远端更长（旧单向 merge 会漏认）');
  assert.equal(textsMatch('你好\r\n世界', '你好 世界'), true);
  assert.equal(textsMatch('你好', '再见'), false);
});

test('mergeLiveState：同文 temp 被后端真项认领（含本地更长）', () => {
  const prev = {
    queue: [
      { id: 'temp-queue-1', text: '完整本地文案更长一点', mode: 'followUp' },
      { id: 'temp-queue-other', text: '另一条未匹配', mode: 'followUp' },
    ],
  };
  const data = {
    running: true,
    queue: [{ id: 'sub-1', text: '完整本地文案', mode: 'followUp' }],
  };
  const merged = mergeLiveState(prev as any, data as any);
  assert.ok(merged);
  assert.deepEqual(
    merged.queue.map((q) => q.id),
    ['sub-1', 'temp-queue-other'],
    '本地更长仍 textsMatch → temp-queue-1 被认走；另一条 temp 保留',
  );
});

test('mergeLiveState：远端是本地前缀时也认领 temp', () => {
  const prev = { queue: [{ id: 'temp-queue-2', text: '短', mode: 'followUp' }] };
  const data = { queue: [{ id: 'sub-2', text: '短，后端还带了尾巴', mode: 'followUp' }] };
  const merged = mergeLiveState(prev as any, data as any);
  assert.ok(merged);
  assert.deepEqual(merged.queue.map((q) => q.id), ['sub-2']);
});

test('mergeLiveState：文案不同的 temp 保留；双 temp 只去掉已匹配者', () => {
  const prev = {
    queue: [
      { id: 'temp-queue-a', text: '第一条', mode: 'followUp' },
      { id: 'temp-queue-b', text: '第二条', mode: 'followUp' },
    ],
  };
  const data = { queue: [{ id: 'sub-a', text: '第一条', mode: 'followUp' }] };
  const merged = mergeLiveState(prev as any, data as any);
  assert.ok(merged);
  assert.deepEqual(
    merged.queue.map((q) => q.id),
    ['sub-a', 'temp-queue-b'],
  );
});

test('claimTempQueueItem：用 submissionId 替换对应 temp-queue-*，已有同 id 时去重删掉 temp', () => {
  const queue = [
    { id: 'temp-queue-9', text: 'hello', mode: 'followUp' as const },
    { id: 'other', text: 'x', mode: 'followUp' as const },
  ];
  const next = claimTempQueueItem(queue, 'temp-queue-9', 'sub-real');
  assert.deepEqual(
    next.map((q) => q.id),
    ['sub-real', 'other'],
  );
  assert.equal(next[0]?.text, 'hello');
  assert.equal(next[0]?.mode, 'followUp');

  // SSE 先于 POST 响应带回 sub-real 且文本未命中去重：认领时不得制造两个 sub-real。
  const raceQueue = [
    { id: 'sub-real', text: 'hello (server)', mode: 'followUp' as const },
    { id: 'temp-queue-9', text: 'different local', mode: 'followUp' as const },
  ];
  const deduped = claimTempQueueItem(raceQueue, 'temp-queue-9', 'sub-real');
  assert.deepEqual(deduped.map((q) => q.id), ['sub-real']);
});

test('mergeLiveState：刚认领的 submissionId 在保护窗内不被在途旧 SSE 刷没，停跑或超窗后正常清理', () => {
  const claimedMap = new Map<string, number>();
  const t0 = 1_000_000;
  const prev = {
    queue: claimTempQueueItem([{ id: 'temp-queue-1', text: 'hello', mode: 'followUp' }], 'temp-queue-1', 'sub-1'),
  };
  noteClaimedQueueSubmission('sub-1', t0, claimedMap);

  // 1) 在途旧 SSE (running=true, queue=[]) 到达：保护窗内必须留住 sub-1，不能闪没
  const staleLive = mergeLiveState(prev as any, { running: true, queue: [] } as any, {
    now: t0 + 100,
    claimedMap,
  });
  assert.deepEqual(staleLive?.queue.map((q) => q.id), ['sub-1']);

  // 2) 后续 SSE 正常带回 sub-1：去重并清理 claimedMap
  const confirmed = mergeLiveState(staleLive as any, { running: true, queue: [{ id: 'sub-1', text: 'hello', mode: 'followUp' }] } as any, {
    now: t0 + 200,
    claimedMap,
  });
  assert.deepEqual(confirmed?.queue.map((q) => q.id), ['sub-1']);
  assert.equal(claimedMap.has('sub-1'), false);

  // 3) 超窗或 running=false 时不再保留未确认项
  noteClaimedQueueSubmission('sub-2', t0, claimedMap);
  const prev2 = { queue: [{ id: 'sub-2', text: 'world', mode: 'followUp' }] };
  assert.deepEqual(
    mergeLiveState(prev2 as any, { running: false, queue: [] } as any, { now: t0 + 50, claimedMap })?.queue,
    [],
  );
  noteClaimedQueueSubmission('sub-3', t0, claimedMap);
  const prev3 = { queue: [{ id: 'sub-3', text: 'expired', mode: 'followUp' }] };
  assert.deepEqual(
    mergeLiveState(prev3 as any, { running: true, queue: [] } as any, {
      now: t0 + CLAIMED_QUEUE_GRACE_MS + 1,
      claimedMap,
    })?.queue,
    [],
  );
});

test('claimTempQueueItem：temp 已被 merge 认走时原样，拒绝非 temp 前缀或空 submissionId', () => {
  const queue = [{ id: 'sub-real', text: 'hello' }];
  assert.deepEqual(claimTempQueueItem(queue, 'temp-queue-missing', 'sub-real'), queue);
  const tQueue = [{ id: 'temp-queue-1', text: 'a' }];
  assert.deepEqual(claimTempQueueItem(tQueue, 'real-1', 'sub'), tQueue);
  assert.deepEqual(claimTempQueueItem(tQueue, 'temp-queue-1', ''), tQueue);
});

test('QueuedRowSkeleton 弱网占位渲染截断原文与「排队中」胶囊，且 panel fallback 透传 text', async () => {
  const html = await renderUi(h(QueuedRowSkeleton as any, { text: '正在排队的一条消息' }));
  assert.ok(html.includes('正在排队的一条消息'));
  assert.ok(html.includes('排队中'));

  const panelSrc = readWebSource('features/chat/area/QueuedMessagesPanel.tsx');
  assert.match(panelSrc, /<QueuedRowSkeleton key=\{item\.id\} text=\{item\.text\} \/>/);
});

test('handleSendMessage 与 ChatInputBar 接线：认领 submissionId 并使用 sendingRef 同步防连点', () => {
  const actionsSrc = readWebSource('app/useThreadActions.ts');
  assert.match(actionsSrc, /claimTempQueueItem\(/);
  assert.match(actionsSrc, /noteClaimedQueueSubmission\(/);

  const barSrc = readWebSource('features/chat/ChatInputBar.tsx');
  assert.match(barSrc, /sendingRef = useRef\(false\)/);
  assert.match(barSrc, /sendingRef\.current \|\| !activeBot/);
  assert.match(barSrc, /sendingRef\.current = true/);
});

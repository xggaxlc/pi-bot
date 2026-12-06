/**
 * 排队乐观态：mergeLiveState 双向 textsMatch + POST 成功用 submissionId 换 temp。
 *
 * 覆盖定案四处里的 (2)(3)：弱网双卡 / temp 与 SSE 真项短暂并存的前端侧收口。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { importWeb } from './helpers/web.js';

const { mergeLiveState, claimTempQueueItem } = await importWeb<{
  mergeLiveState: (
    prev: { queue?: Array<{ id: string; text: string; mode?: string }> } | null,
    data: { queue?: Array<{ id: string; text: string; mode?: string }>; running?: boolean } | null | undefined,
  ) => { queue: Array<{ id: string; text: string; mode?: string }> } | null;
  claimTempQueueItem: <T extends { id: string }>(queue: readonly T[], tempId: string, submissionId: string) => T[];
}>('app/appEventHelpers');

const { textsMatch } = await importWeb<{
  textsMatch: (a: string, b: string) => boolean;
}>('store/reducers');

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

test('claimTempQueueItem：用 submissionId 替换对应 temp-queue-*', () => {
  const queue = [
    { id: 'temp-queue-9', text: 'hello', mode: 'followUp' as const },
    { id: 'other', text: 'x', mode: 'followUp' as const },
  ];
  const next = claimTempQueueItem(queue, 'temp-queue-9', 'sub-real');
  assert.deepEqual(
    next.map((q) => q.id),
    ['sub-real', 'other'],
  );
  assert.equal(next[0]?.text, 'hello', '保留 text/mode');
  assert.equal(next[0]?.mode, 'followUp');
});

test('claimTempQueueItem：temp 已被 merge 认走时原样（找不到 id）', () => {
  const queue = [{ id: 'sub-real', text: 'hello' }];
  const next = claimTempQueueItem(queue, 'temp-queue-missing', 'sub-real');
  assert.deepEqual(next, queue);
});

test('claimTempQueueItem：拒绝非 temp 前缀或空 submissionId', () => {
  const queue = [{ id: 'temp-queue-1', text: 'a' }];
  assert.deepEqual(claimTempQueueItem(queue, 'real-1', 'sub'), queue);
  assert.deepEqual(claimTempQueueItem(queue, 'temp-queue-1', ''), queue);
});

test('handleSendMessage 接线：成功路径用 res.submissionId + claimTempQueueItem 换 temp', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const src = fs.readFileSync(path.join(root, 'web/src/app/useThreadActions.ts'), 'utf8');
  assert.match(src, /claimTempQueueItem\(/);
  assert.match(src, /tempQueueId && res\?\.submissionId/);
});

test('QueuedRowSkeleton 弱网占位带截断原文（fallback 传 text）', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const src = fs.readFileSync(path.join(root, 'web/src/features/chat/area/QueuedMessagesPanel.tsx'), 'utf8');
  assert.match(src, /<QueuedRowSkeleton key=\{item\.id\} text=\{item\.text\} \/>/);
  assert.match(src, /text\?: string/);
  assert.match(src, /排队中/);
});

test('ChatInputBar 发送闸用 sendingRef 同步挡住同帧连点', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const src = fs.readFileSync(path.join(root, 'web/src/features/chat/ChatInputBar.tsx'), 'utf8');
  assert.match(src, /sendingRef = useRef\(false\)/);
  assert.match(src, /sendingRef\.current \|\| !activeBot/);
  assert.match(src, /sendingRef\.current = true/);
});

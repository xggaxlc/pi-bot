/**
 * 第 8 批：handoff 轨迹加载失败不得装成「没有轨迹」。
 * describeSpecPanel 的 error 优先于 missing；对话里展示可重试错误区，而不是「（本次执行未记录首条指令）」。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { importWeb, webSrcRoot } from './helpers/web.js';

const { describeSpecPanel } = await importWeb<{
  describeSpecPanel: (input: {
    source: string;
    loading: boolean;
    spec: string;
    error?: boolean;
  }) => string;
}>('lib/taskExecutionView');

test('加载失败是 error 态，不是 missing / 「没有轨迹」', () => {
  assert.equal(
    describeSpecPanel({ source: 'task-session', loading: false, spec: '', error: true }),
    'error',
  );
  assert.notEqual(
    describeSpecPanel({ source: 'task-session', loading: false, spec: '', error: true }),
    'missing',
  );
});

test('useBotHandoff 失败不清空轨迹列表，并暴露 entriesError / retryEntries', () => {
  const src = fs.readFileSync(path.join(webSrcRoot, 'features/chat/handoff/useBotHandoff.ts'), 'utf8');
  assert.match(src, /加载失败不得装成「没有轨迹」/);
  assert.match(src, /entriesError/);
  assert.match(src, /retryEntries/);
  assert.match(src, /执行轨迹加载失败，请稍后重试。/);
  // catch 里不能把成功态空列表写进去冒充「没有轨迹」
  const catchIdx = src.indexOf('加载失败不得装成');
  assert.ok(catchIdx > 0);
  const around = src.slice(catchIdx, catchIdx + 800);
  assert.doesNotMatch(around, /setEntries\(\[\]\)/);
  assert.doesNotMatch(around, /setQueue\(\[\]\)/);
});

test('BotHandoffDialog：error 面板可见可重试，不得渲染「未记录首条指令」空态', () => {
  const src = fs.readFileSync(path.join(webSrcRoot, 'features/chat/BotHandoffDialog.tsx'), 'utf8');
  assert.match(src, /data-testid="handoff-trace-error"/);
  assert.match(src, /specPanel === 'error'/);
  assert.match(src, /error: Boolean\(entriesError\)/);
  assert.match(src, /retryEntries/);
  assert.match(src, /重新加载轨迹/);
  // missing 空态仍保留给真正没有首条指令的情况，但 error 分支必须排在它前面
  const errorIdx = src.indexOf("specPanel === 'error'");
  const missingIdx = src.indexOf('本次执行未记录首条指令');
  assert.ok(errorIdx > 0 && missingIdx > errorIdx, 'error 分支必须先于 missing 空态');
});

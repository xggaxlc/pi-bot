import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb, readWebSource } from './helpers/web.js';
import type { CompactionHintItem } from './helpers/web-types.js';

// 压缩提示的「选哪条 + 说什么」是纯函数，根测试运行器能直接跑 `web/src/lib/compactionHint.ts`：
// 这个文件只有类型位置，不碰 React、不碰 DOM（先例：`test/update-badge.test.ts`）。
// 路径走 `helpers/web`（W-f PR1）：`web/src` 重排时只改那一处。
const { compactionHintText, pickCompactionHint } = await importWeb('lib/compactionHint');

const hint = (trigger: string, blocking?: boolean): CompactionHintItem => ({
  trigger,
  ...(blocking === undefined ? {} : { blocking }),
});

// ---------------------------------------------------------------- 选哪条压缩

test('running 时也要返回非 blocking 压缩（D128 的修复点：旧规则在这里返回 undefined）', () => {
  const live = { running: true, compactions: [hint('threshold', false)] };
  // 用户发消息的那一刻就是这个形状：run 在飞、后台压缩还在 summarize。旧规则把提示藏了，
  // 但压缩其实一直在跑（QA 报告 §2.2 S2：live.compactions 仍在、摘要最后正常落地）。
  assert.equal(pickCompactionHint(live), live.compactions[0]);
});

test('running 时不带 blocking 字段的压缩同样返回（默认就是非阻塞）', () => {
  const live = { running: true, compactions: [hint('threshold')] };
  assert.equal(pickCompactionHint(live), live.compactions[0]);
});

test('blocking 压缩优先：running 时必须返回它还选它（阻塞分支不许回退）', () => {
  const blocking = hint('threshold', true);
  const live = { running: true, compactions: [hint('overflow', false), blocking] };
  assert.equal(pickCompactionHint(live), blocking);
});

test('数组里同时有阻塞与非阻塞 → 选阻塞那条', () => {
  const blocking = hint('overflow', true);
  const live = { running: false, compactions: [hint('manual', false), blocking] };
  assert.equal(pickCompactionHint(live), blocking);
});

test('idle（running=false）时的非 blocking 压缩照旧返回', () => {
  const live = { running: false, compactions: [hint('threshold', false)] };
  assert.equal(pickCompactionHint(live), live.compactions[0]);
});

test('running 缺省（老 payload 没有这个字段）也不影响选取', () => {
  const live = { compactions: [hint('threshold', false)] };
  assert.equal(pickCompactionHint(live), live.compactions[0]);
});

test('没有压缩 → undefined；running 与否都一样', () => {
  assert.equal(pickCompactionHint({ running: true, compactions: [] }), undefined);
  assert.equal(pickCompactionHint({ running: false, compactions: [] }), undefined);
  assert.equal(pickCompactionHint({ running: true }), undefined);
  assert.equal(pickCompactionHint({}), undefined);
});

test('liveState 本身是 undefined / null（会话还没起来）→ undefined', () => {
  assert.equal(pickCompactionHint(undefined), undefined);
  assert.equal(pickCompactionHint(null), undefined);
});

// ---------------------------------------------------------------- 文案

test('running + 非 blocking → 「后台正在压缩上下文（不影响本轮回复）…」', () => {
  const text = compactionHintText(hint('threshold', false), { running: true });
  assert.match(text, /后台/, '这是后台压缩，用户要知道它不是本轮回复的一部分');
  assert.match(text, /不影响本轮回复/, '关键信息：压缩还在跑，但不会打断这一轮');
});

test('running + 非 blocking（trigger=overflow / manual）→ 同一句后台文案', () => {
  for (const trigger of ['overflow', 'manual', 'whatever']) {
    const text = compactionHintText(hint(trigger, false), { running: true });
    assert.match(text, /后台/);
    assert.match(text, /不影响本轮回复/);
  }
});

test('idle + 非 blocking → 文案只按 trigger（与 origin/master 逐字一致），不说「后台」', () => {
  // 后台 threshold 压缩在每轮 run 结束后（idle）就会显示这一条，是长会话里最常见的一条：
  // 本 bug 只要求「running 期间不要藏」，不顺带改它的文案（QA 报告 §2.2 S1/S3 的实测值就是这句）。
  assert.equal(compactionHintText(hint('threshold', false), { running: false }), '上下文达到阈值，正在压缩…');
  assert.equal(compactionHintText(hint('overflow', false), { running: false }), '上下文溢出，正在压缩…');
  assert.equal(compactionHintText(hint('manual', false), { running: false }), '正在压缩上下文…');
  for (const trigger of ['threshold', 'overflow', 'manual']) {
    assert.equal(compactionHintText(hint(trigger, false), { running: false }).includes('后台'), false);
  }
  // running 缺省与显式 false 等价（idle 走同一条分支）
  assert.equal(compactionHintText(hint('threshold', false), {}), '上下文达到阈值，正在压缩…');
  assert.equal(compactionHintText(hint('threshold', false), {}).includes('后台'), false);
  // 非阻塞与阻塞在 idle 时文案相同（文案只看 trigger），唯一区别是 running 时多一句「后台…」
  assert.equal(
    compactionHintText(hint('threshold', false), { running: false }),
    compactionHintText(hint('threshold', true), { running: false }),
  );
});

test('blocking + threshold / overflow → 沿用现有文案（阻塞压缩才是真的在等）', () => {
  assert.equal(
    compactionHintText(hint('threshold', true), { running: true }),
    '上下文达到阈值，正在压缩…',
  );
  assert.equal(compactionHintText(hint('threshold', true), { running: false }), '上下文达到阈值，正在压缩…');
  assert.equal(compactionHintText(hint('overflow', true), { running: true }), '上下文溢出，正在压缩…');
  assert.equal(compactionHintText(hint('overflow', true), { running: false }), '上下文溢出，正在压缩…');
});

test('blocking + 未知 trigger → 通用文案', () => {
  assert.equal(compactionHintText(hint('manual', true), { running: true }), '正在压缩上下文…');
  assert.equal(compactionHintText(hint('weird', true), {}), '正在压缩上下文…');
});

test('failed 最高优先级：失败重试文案不变，且压过 running 的后台文案', () => {
  assert.equal(compactionHintText(hint('threshold', true), { failed: true, running: false }), '压缩失败，正在重试…');
  assert.equal(compactionHintText(hint('threshold', false), { failed: true, running: true }), '压缩失败，正在重试…');
  assert.match(compactionHintText(hint('overflow', false), { failed: true }), /压缩失败/);
});

test('没有 hint → 空文案（组件据此不渲染提示条）', () => {
  assert.equal(compactionHintText(undefined, { running: true }), '');
  assert.equal(compactionHintText(null, {}), '');
});

// ---------------------------------------------------------------- 接线（源码级）
// 仓库没有 DOM 夹具，所以「组件真的用了这两个纯函数」按既有做法（`test/update-badge.test.ts`）在源码层面钉住。
// 读源码走 `readWebSource`（W-f PR1）：不用 `process.cwd()`，也不写死 `web/src`。

test('ChatMessageList 用纯函数选压缩、算文案，不再自带 running 门', () => {
  const list = readWebSource('features/chat/ChatMessageList.tsx');
  assert.match(list, /pickCompactionHint\(/, '选取必须走纯函数（否则纯函数与界面各有一套规则）');
  assert.match(list, /compactionHintText\(/, '文案必须走纯函数');
  // 旧形状：running 期间把非 blocking 压缩直接丢掉 —— 这就是用户看到提示消失的原因。
  assert.equal(
    list.includes('liveState?.running ? undefined : compactions[0]'),
    false,
    '旧的 running 门必须删掉（D128 的修复点）',
  );
  // 失败路径的现有逻辑（compactionFailed / 忽略按钮）保持不动。
  assert.match(list, /const compactionFailed = compaction !== undefined && compactionFailure != null;/);
  assert.match(list, /failed: compactionFailed/, 'failed 要传给纯函数，别在组件里另写一套判断');
});

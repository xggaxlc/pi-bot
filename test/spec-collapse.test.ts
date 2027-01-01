import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb, readWebSource } from './helpers/web.js';

const { SPEC_COLLAPSED_MAX_PX, specToggleVisible } = await importWeb('features/chat/lib/specCollapse');

/**
 * 折叠的那套东西跟着 Spec 一起搬进了 `HandoffDelegatorMessage`（执行控制台改成完整时间线后，Spec 不再是一张
 * 顶部大卡，而是时间线上那条带「本轮开始」标记的委派方消息）。判据一条都没变，只是落点换了文件 —— 所以这组
 * 用例读的是**新文件**，钉的仍是同一件事：折叠必须是真实高度上限，按钮只在真藏了东西时才出现。
 */
const specSource = readWebSource('features/chat/handoff/HandoffDelegatorMessage.tsx');

test('specToggleVisible: the toggle follows measured overflow, and never a character count', () => {
  // Nothing is hidden → a toggle would only change its own label (the reported bug).
  assert.equal(specToggleVisible(false), false);
  // Something is hidden → offer the reveal.
  assert.equal(specToggleVisible(true), true);
  // Not measured yet (first paint, no layout, no ResizeObserver): show it. A missing control that hides content is
  // worse than one extra click.
  assert.equal(specToggleVisible(null), true);
});

test('the collapsed Spec is a real height limit, not `line-clamp`', () => {
  // A positive, finite budget — and one that is smaller than a typical long spec so the clamp can be measured.
  assert.equal(Number.isFinite(SPEC_COLLAPSED_MAX_PX), true);
  assert.ok(SPEC_COLLAPSED_MAX_PX > 0);

  // `line-clamp-6` never applied here: markdown renders block elements, so Chromium blockifies the clamp box and the
  // collapsed body came out as tall as the expanded one (541.3px vs 541.3px — D124). The utility is gone from the
  // class names (it survives only in the comment explaining why it must not come back).
  assert.doesNotMatch(specSource, /className=[^\n]*line-clamp/, 'line-clamp must not come back for the spec body');

  // The limit is applied as an inline `maxHeight` while collapsed and dropped when expanded.
  assert.match(specSource, /style=\{collapsible && !expanded \? \{ maxHeight: SPEC_COLLAPSED_MAX_PX \} : undefined\}/);
  assert.match(specSource, /overflow-hidden/, 'the clamped body still needs overflow-hidden to actually cut');

  // The toggle no longer keys on `spec.length > 280`; it keys on the measured flag.
  assert.doesNotMatch(specSource, /\.length\s*>\s*280/, 'a character count is not a height');
  assert.match(specSource, /specToggleVisible\(overflows\)/);

  // Overflow is measured from the DOM (scrollHeight vs the clamped clientHeight), and only while collapsed.
  assert.match(specSource, /element\.scrollHeight > element\.clientHeight \+ 1/);
  assert.match(
    specSource,
    /if \(!collapsible \|\| expanded\) return;/,
    'once expanded the body is unclamped — measuring there would hide the collapse button',
  );

  // The measurement hook must sit above the `if (!content && attachments.length === 0) return null;` guard: a hook
  // after an early return changes the hook count between renders (React #310, caught in the browser pass).
  const hookIndex = specSource.indexOf('useLayoutEffect(');
  const guardIndex = specSource.indexOf('if (!content && attachments.length === 0) return null;');
  assert.ok(hookIndex > 0 && guardIndex > 0);
  assert.ok(hookIndex < guardIndex, 'the measuring hook must be declared before the early return');
});

test('the collapsed body has a visible "there is more" affordance', () => {
  // A gradient that does not swallow clicks: without pointer-events-none it would cover the last visible line.
  assert.match(specSource, /pointer-events-none absolute inset-x-0 bottom-0/);
  assert.match(specSource, /collapsible && !expanded && overflows/);
});

test('the Spec is drawn as a delegator-side message, once, with the 本轮开始 marker', () => {
  // 用户侧气泡（主对话同一套视觉变量），不是琥珀色系统告警卡。
  assert.match(specSource, /var\(--bg-user-bubble\)/);
  assert.doesNotMatch(specSource, /amber-500\/25/, '委派方消息不再画成「中途追加 / 纠偏指示」告警卡');
  // 只有 roundStart 那条画分隔线与标记。
  assert.match(specSource, /data-handoff-round-divider/);
  assert.match(specSource, /本轮开始/);
  assert.match(specSource, /\{roundStart && \(/);
});

test('the dialog renders the Spec only through the timeline (no second copy at the top)', () => {
  const dialogSource = readWebSource('features/chat/BotHandoffDialog.tsx');
  // 顶部那块只剩「画不出 Spec」时的状态行：有 Spec 时由时间线画（空态块用 specPanel !== 'spec' 把守）。
  assert.match(dialogSource, /specPanel !== 'spec' && !headOpener/);
  // 只有 opener 被翻出窗口时才在顶端补一条 —— 与时间线里的那条互斥。
  assert.match(dialogSource, /view\.openerOffWindow && hasInstructionBody\(specEntry\)/);
  // 旧的「顶部 Spec 卡 + 轨迹从它之后开始」已经拆掉。
  assert.doesNotMatch(dialogSource, /selectExecutionView/);
  assert.doesNotMatch(dialogSource, /view\.trace\.map/);
});

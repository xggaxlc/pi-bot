import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const { MessageRenderer } = await importWeb<{ MessageRenderer: any }>('features/chat/MessageRenderer');

/**
 * 任务 / 分身执行控制台是**另一个 React 树**：它拿不到 `ChatArea` 上的灯箱状态，以前弹窗里的图片
 * （附件缩略图与正文 Markdown 图片）点击一律没反应。这一组测试钉住两条：
 * 1. `MessageRenderer` 只有调用方提供 `onOpenImage` 时才把图片包成可点击的放大按钮；
 * 2. 执行控制台这条链路（Dialog → Timeline → Trace/Delegator/Outcome）确实把回调透到了最里层。
 */

test('MessageRenderer 只有在提供 onOpenImage 时才把 Markdown 图片包成放大按钮', async () => {
  const markdown = '![执行截图](https://example.com/shot.png)';

  const wired = await renderUi(h(MessageRenderer, { content: markdown, onOpenImage: () => {} }));
  assert.match(wired, /<button[^>]*aria-label="查看图片 执行截图"/);
  assert.match(wired, /cursor-zoom-in/);
  assert.match(wired, /<img[^>]*src="https:\/\/example\.com\/shot\.png"/);

  const plain = await renderUi(h(MessageRenderer, { content: markdown }));
  assert.doesNotMatch(plain, /查看图片/);
  assert.match(plain, /<img[^>]*src="https:\/\/example\.com\/shot\.png"/);
});

test('执行控制台把图片灯箱从弹窗透到时间线与结论卡', () => {
  const dialog = readWebSource('features/chat/BotHandoffDialog.tsx');
  assert.match(dialog, /useAttachmentLightbox\(\)/);
  assert.match(dialog, /<ImageLightbox/);
  assert.match(dialog, /onOpenLightbox=\{lightbox\.openAttachments\}/);
  assert.match(dialog, /onOpenImage=\{lightbox\.openImage\}/);

  const timeline = readWebSource('features/chat/handoff/HandoffTimeline.tsx');
  assert.match(timeline, /onOpenLightbox=\{onOpenLightbox\}/);
  assert.match(timeline, /onOpenImage=\{onOpenImage\}/);

  const trace = readWebSource('features/chat/handoff/HandoffTraceItem.tsx');
  assert.match(trace, /onOpenLightbox=\{onOpenLightbox\}/);
  assert.match(trace, /onOpenImage=\{onOpenImage\}/);

  const delegator = readWebSource('features/chat/handoff/HandoffDelegatorMessage.tsx');
  assert.match(delegator, /onOpenLightbox=\{onOpenLightbox\}/);
  assert.match(delegator, /onOpenImage=\{onOpenImage\}/);

  const outcome = readWebSource('features/chat/handoff/HandoffOutcomeCards.tsx');
  assert.match(outcome, /onOpenImage=\{onOpenImage\}/);
});

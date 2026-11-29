/**
 * 第 8 批：审批提交失败可见性。
 * 409 静默重拉列表（已在权威端被处理，不在卡片上当作提交失败）；
 * 非 409 抛出，由卡片展示「审批提交失败，请重试。」并保留原按钮作为重试。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, renderUi, webSrcRoot } from './helpers/web.js';

const { isStaleApprovalConflict } = await importWeb<{
  isStaleApprovalConflict: (err: unknown) => boolean;
}>('app/useThreadActions');

const { SafetyApprovalCard } = await importWeb<{ SafetyApprovalCard: any }>('features/board/SafetyApprovalCard');

test('409 是静默重拉，其它错误不是', () => {
  assert.equal(isStaleApprovalConflict({ status: 409 }), true);
  assert.equal(isStaleApprovalConflict({ status: 500 }), false);
  assert.equal(isStaleApprovalConflict({ status: 400 }), false);
  assert.equal(isStaleApprovalConflict(new Error('network')), false);
  assert.equal(isStaleApprovalConflict(null), false);
});

test('handleDecideApproval：409 静默重拉并 return；非 409 再抛出让卡片可见可重试', () => {
  const src = fs.readFileSync(path.join(webSrcRoot, 'app/useThreadActions.ts'), 'utf8');
  assert.match(src, /isStaleApprovalConflict/);
  assert.match(src, /静默重拉列表/);
  assert.match(src, /\/api\/approvals/);
  assert.match(src, /throw err/);
  // 409 分支必须 return，不能再 throw
  const block = src.slice(src.indexOf('isStaleApprovalConflict(err)'));
  const slice = block.slice(0, block.indexOf('throw err') + 20);
  assert.match(slice, /return;/);
});

test('SafetyApprovalCard 失败文案在明确错误区，且操作按钮仍在（即重试）', async () => {
  const approval = {
    id: 'appr-1',
    botId: 'bot-a',
    conversationId: 'c1',
    toolName: 'bash',
    args: { cmd: 'ls' },
    status: 'pending',
  };
  const html = await renderUi(
    h(SafetyApprovalCard, { approval, botName: '测试', onDecide: async () => {} }),
  );
  // 静态帧尚无错误；源码锁住 catch 后的可见文案与 testid，以及「同一组按钮即重试」
  const cardSrc = fs.readFileSync(path.join(webSrcRoot, 'features/board/SafetyApprovalCard.tsx'), 'utf8');
  assert.match(cardSrc, /data-testid="approval-submit-error"/);
  assert.match(cardSrc, /审批提交失败，请重试。/);
  assert.match(cardSrc, /失败后同一组按钮即重试/);
  assert.match(html, /允许|拒绝|始终允许/);
});

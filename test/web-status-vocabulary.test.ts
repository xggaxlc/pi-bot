/**
 * 第 8 批：状态词表唯一来源。四处调用走同一函数；§4 第 6 项确认前用现状映射保住可见字符串。
 * 三类兜底口径分开锁住，禁止把未知枚举或 headline 未识别值改成 null /「进行中」。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, renderUi, webSrcRoot } from './helpers/web.js';

const {
  workStatusLabel,
  workStatusHeadlineLabel,
  isWorkStatus,
} = await importWeb<{
  workStatusLabel: (status: string) => string;
  workStatusHeadlineLabel: (status: string) => string;
  isWorkStatus: (status: string) => boolean;
}>('copy/status');

const { StatusBadge } = await importWeb<{ StatusBadge: any }>('ui/StatusBadge');
const { HandoffStatusBadge } = await importWeb<{ HandoffStatusBadge: any }>(
  'features/chat/handoff/HandoffStatusBadge',
);
const { describeHandoff } = await importWeb<{
  describeHandoff: (task: { status: string }, names: { from?: string | null; to?: string | null }) => { status: string };
}>('features/chat/handoff/handoffDescribe');

const DEFAULT_LABELS = {
  queued: '排队中',
  running: '进行中',
  completed: '已完成',
  failed: '没完成',
  cancelled: '已停止',
  timeout: '超时',
} as const;

const HEADLINE_LABELS = {
  queued: '排队中',
  running: '执行中',
  completed: '已完成',
  failed: '执行失败',
  cancelled: '已中止',
  timeout: '执行超时',
} as const;

const STATUSES = Object.keys(DEFAULT_LABELS) as Array<keyof typeof DEFAULT_LABELS>;

test('词表默认与详情头映射：queued/已完成两侧一致，四组分叉按现状锁住', () => {
  for (const status of STATUSES) {
    assert.equal(isWorkStatus(status), true);
    assert.equal(workStatusLabel(status), DEFAULT_LABELS[status], `default ${status}`);
    assert.equal(workStatusHeadlineLabel(status), HEADLINE_LABELS[status], `headline ${status}`);
  }
});

test('四处位置走同一函数：Badge 默认 / Badge 详情头 / Handoff 徽标 / describeHandoff', async () => {
  for (const status of STATUSES) {
    const defaultHtml = await renderUi(h(StatusBadge, { status }));
    assert.match(defaultHtml, new RegExp(DEFAULT_LABELS[status]));
    assert.doesNotMatch(defaultHtml, /执行中|执行失败|已中止|执行超时/);

    const headlineHtml = await renderUi(h(StatusBadge, { status, surface: 'headline', appearance: 'icon' }));
    assert.match(headlineHtml, new RegExp(HEADLINE_LABELS[status]));

    const handoffHtml = await renderUi(h(HandoffStatusBadge, { status }));
    assert.equal(handoffHtml, headlineHtml, `HandoffStatusBadge 必须是 StatusBadge headline+icon，status=${status}`);

    const described = describeHandoff({ status }, { to: '开发' });
    assert.equal(described.status, workStatusHeadlineLabel(status));
    assert.equal(described.status, HEADLINE_LABELS[status]);
  }
});

test('三类兜底口径分开：undefined→null；未知枚举→进行中；headline 未识别值展示原字符串', async () => {
  const missing = await renderUi(h(StatusBadge, {}));
  assert.equal(missing, '', 'StatusBadge D189: status === undefined → null');

  assert.equal(workStatusLabel('not-a-status'), '进行中');
  const unknownDefault = await renderUi(h(StatusBadge, { status: 'not-a-status' }));
  assert.match(unknownDefault, /进行中/);
  assert.ok(unknownDefault.length > 0, '未知枚举不得渲染成 null');

  assert.equal(workStatusHeadlineLabel('not-a-status'), 'not-a-status');
  const unknownHeadline = await renderUi(h(StatusBadge, { status: 'not-a-status', surface: 'headline' }));
  assert.match(unknownHeadline, /not-a-status/);
  assert.doesNotMatch(unknownHeadline, /进行中/);

  const unknownHandoff = await renderUi(h(HandoffStatusBadge, { status: 'not-a-status' }));
  assert.match(unknownHandoff, /not-a-status/);
  assert.doesNotMatch(unknownHandoff, /进行中/);

  const described = describeHandoff({ status: 'not-a-status' }, {});
  assert.equal(described.status, 'not-a-status');
});

test('源码收口：同一词表函数、映射标了确认后删除、内嵌色板与 HEADLINE_STATUS_LABEL 已删', () => {
  const statusSrc = fs.readFileSync(path.join(webSrcRoot, 'copy/status.ts'), 'utf8');
  assert.match(statusSrc, /确认后删除本映射/);
  assert.match(statusSrc, /HEADLINE_STATUS_OVERRIDES/);
  assert.match(statusSrc, /export function workStatusHeadlineLabel/);

  const describeSrc = fs.readFileSync(path.join(webSrcRoot, 'features/chat/handoff/handoffDescribe.ts'), 'utf8');
  assert.match(describeSrc, /workStatusHeadlineLabel/);
  assert.doesNotMatch(describeSrc, /HEADLINE_STATUS_LABEL|HEADLINE_STATUS_OVERRIDES|执行失败|已中止|执行超时/);

  const badgeSrc = fs.readFileSync(path.join(webSrcRoot, 'features/chat/handoff/HandoffStatusBadge.tsx'), 'utf8');
  assert.match(badgeSrc, /surface="headline"/);
  assert.match(badgeSrc, /appearance="icon"/);
  assert.doesNotMatch(badgeSrc, /switch\s*\(/);

  const statusBadgeSrc = fs.readFileSync(path.join(webSrcRoot, 'ui/StatusBadge.tsx'), 'utf8');
  assert.match(statusBadgeSrc, /workStatusHeadlineLabel/);
  assert.match(statusBadgeSrc, /workStatusLabel/);
});

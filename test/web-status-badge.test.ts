/** 状态徽标：认识的状态照常显示；不认识的不画，绝不拿「进行中」兜底。 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { StatusBadge } = await importWeb<typeof import('../web/src/ui/StatusBadge.js')>('ui/StatusBadge');
const { workStatusLabel } = await importWeb<typeof import('../web/src/copy/status.js')>('copy/status');

type Status = Parameters<typeof workStatusLabel>[0];

test('已知状态渲染各自的文案', async () => {
  const statuses: Status[] = ['queued', 'running', 'completed', 'failed', 'cancelled', 'timeout'];
  const labels = statuses.map((status) => workStatusLabel(status));
  assert.equal(new Set(labels).size, statuses.length);
  for (const [i, status] of statuses.entries()) {
    assert.ok((await renderUi(h(StatusBadge, { status }))).includes(labels[i]!), status);
  }
});

test('缺失或未知状态不渲染徽标，也不冒充「进行中」', async () => {
  const unknown = 'skipped' as Status;
  assert.equal(await renderUi(h(StatusBadge, { status: undefined })), '');
  assert.equal(await renderUi(h(StatusBadge, { status: unknown })), '');
  assert.equal(workStatusLabel(unknown), '');
});

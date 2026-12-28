/** 任务卡状态：认识的照常显示；缺失或不认识的留空，不冒充「排队中」（D189）。 */
import assert from 'node:assert/strict';
import test from 'node:test';

import type { ThreadEntry } from '../web/src/types/index.js';
import { h, importWeb, renderUi } from './helpers/web.js';

const { TaskCardEntryRow } = await importWeb<
  typeof import('../web/src/features/chat/entry/StructuredEntryRows.js')
>('features/chat/entry/StructuredEntryRows');
const { asTaskStatus } = await importWeb<typeof import('../web/src/features/chat/entry/rowModel.js')>(
  'features/chat/entry/rowModel',
);
const { workStatusLabel } = await importWeb<typeof import('../web/src/copy/status.js')>('copy/status');

const STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled', 'timeout'] as const;

const renderCard = (status?: string): Promise<string> =>
  renderUi(
    h(TaskCardEntryRow, {
      entry: { role: 'task-card', text: 'demo', title: 'demo', taskId: 'task-1', status } as unknown as ThreadEntry,
      allBots: [],
    }),
  );

test('已知状态：任务卡显示对应徽标', async () => {
  for (const status of STATUSES) {
    assert.equal(asTaskStatus(status), status);
    assert.ok((await renderCard(status)).includes(workStatusLabel(status)), status);
  }
});

test('缺失或未知状态：任务卡照常渲染，但不画任何状态徽标', async () => {
  for (const status of [undefined, 'skipped']) {
    assert.equal(asTaskStatus(status), undefined);
    const html = await renderCard(status);
    assert.ok(html.includes('demo'));
    for (const known of STATUSES) assert.ok(!html.includes(workStatusLabel(known)), `${status} → ${known}`);
  }
});

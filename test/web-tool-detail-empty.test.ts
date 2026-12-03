/**
 * 「没有内容也要能点开」的空详情黑块（回归测试）。
 *
 * 现象：生产截图里工具调用列表中间出现**一个空的深色圆角横条**。根因是 `ProcessStepGroup` 的 `ToolDetailRow`
 * 把「已完成」也算成可展开的理由：
 *
 * ```ts
 * const canToggleDetail = Boolean(item.text) || Boolean(item.nestedTools?.length)
 *   || (item.status !== 'running' && item.status !== 'pending');
 * ```
 *
 * 于是没有输出（被中断 / 超时的 bash 之类）的完成项也带「详情」入口，点开后内容为空，只剩一个带 padding 的
 * `bg-[#191816]` 空块 —— 就是那条黑条。`ToolExecutionCard` 是同一模式（按钮永远可点、展开只画 `text`）。
 *
 * 这里钉住三条：没有内容就不给入口、有内容照旧能展开、执行中的项照旧能展开。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { ProcessStepGroup } = await importWeb<{ ProcessStepGroup: any }>('features/chat/ProcessStepGroup');
const { ToolExecutionCard } = await importWeb<{ ToolExecutionCard: any }>('features/chat/ToolExecutionCard');
const { buildProcessGroupLayout } = await importWeb<{
  buildProcessGroupLayout: (
    entries: any[],
    hidden: Set<number>,
    opts: { showThinking: boolean; showTools: boolean },
  ) => { anchors: Map<number, any> };
}>('lib/processGroup');

const occurrences = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

type ToolItem = {
  key: string;
  kind: 'tool' | 'thinking';
  toolName?: string;
  text: string;
  failed?: boolean;
  status?: 'pending' | 'running' | 'done';
  nestedTools?: { key: string; toolName?: string; args?: string; status?: string }[];
};

const toolItem = (over: Partial<ToolItem> & { key: string }): ToolItem => ({
  kind: 'tool',
  toolName: 'bash',
  text: '',
  status: 'done',
  ...over,
});

const groupOf = (items: ToolItem[]) => ({
  id: 'group-1',
  items,
  thinkingCount: 0,
  toolCount: items.filter((item) => item.kind === 'tool').length,
  failedCount: items.filter((item) => item.failed).length,
  toolLabels: [],
  live: false,
});

const renderGroup = (items: ToolItem[]): Promise<string> =>
  renderUi(h(ProcessStepGroup, { group: groupOf(items), defaultOpen: true }));

test('已完成的工具条目没有输出时不出现「详情」入口，也不渲染空的黑底详情块', async () => {
  const html = await renderGroup([
    toolItem({ key: 'a', toolName: 'bash', text: '', status: 'done' }),
    toolItem({ key: 'b', toolName: 'read', text: 'export const x = 1;', status: 'done' }),
  ]);

  // 只有真有输出的那条（read）带「详情」；空输出的 bash 是静态行。
  assert.equal(occurrences(html, '详情'), 1, '没有输出的完成项不该出现「详情」入口');
  // 两条都在（不是整行被吞掉），空的那条只剩工具名 + 状态。
  assert.equal(occurrences(html, '执行本地命令'), 1);
  assert.equal(occurrences(html, '读取文件'), 1);
  assert.ok(html.includes('完成'));
  // 折叠状态下的详情块本就不画；这里额外保证没有内容时不会因为「可展开」而留下容器。
  assert.equal(occurrences(html, 'bg-[#191816]'), 0);
});

test('有输出的完成项仍然可展开，展开后是内容而不是空块', async () => {
  const html = await renderGroup([
    toolItem({ key: 'a', toolName: 'bash', text: 'npm test 全绿', status: 'done' }),
    toolItem({ key: 'b', toolName: 'read', text: 'const y = 2;', status: 'done' }),
  ]);

  assert.equal(occurrences(html, '详情'), 2);
});

test('执行中且有输出的条目仍然可展开', async () => {
  const html = await renderGroup([
    toolItem({ key: 'a', toolName: 'bash', text: '正在跑门禁', status: 'running' }),
    toolItem({ key: 'b', toolName: 'read', text: 'ok', status: 'done' }),
  ]);

  assert.equal(occurrences(html, '详情'), 2);
  assert.ok(occurrences(html, '执行中') >= 1);
});

test('执行中但没有输出的条目不展开（旧逻辑下也不展开，防回归）', async () => {
  const html = await renderGroup([
    toolItem({ key: 'a', toolName: 'bash', text: '', status: 'running' }),
    toolItem({ key: 'b', toolName: 'read', text: 'ok', status: 'done' }),
  ]);

  assert.equal(occurrences(html, '详情'), 1);
});

test('只有 nestedTools 没有 text 的条目仍然可展开（子步骤是内容）', async () => {
  const html = await renderGroup([
    toolItem({
      key: 'a',
      toolName: 'codemode',
      text: '',
      status: 'done',
      nestedTools: [{ key: 'sub-1', toolName: 'read', args: '{"path":"a.txt"}', status: 'ok' }],
    }),
    toolItem({ key: 'b', toolName: 'read', text: 'ok', status: 'done' }),
  ]);

  assert.equal(occurrences(html, '详情'), 2);
  assert.ok(html.includes('data-nested-tools=""'));
});

test('单个已完成工具条目没有输出时，展开的组体里不留空容器', async () => {
  const html = await renderGroup([toolItem({ key: 'a', toolName: 'bash', text: '', status: 'done' })]);

  assert.equal(occurrences(html, 'bg-[#191816]'), 0);
  assert.ok(!html.includes('正在执行…'));
  assert.ok(!html.includes('等待执行…'));
});

test('落库数据（entry.text 为空）走真实映射后同样不出现「详情」空入口', async () => {
  const base = { conversationId: 'conv-1', kind: 'pi.tool-result', role: 'tool', ts: 1 };
  const entries = [
    { ...base, id: 'e1', toolName: 'bash', text: '', failed: false, seq: 1 },
    { ...base, id: 'e2', toolName: 'read', text: 'file body', failed: false, seq: 2 },
    { ...base, id: 'e3', toolName: 'bash', text: '', failed: false, seq: 3 },
  ];

  const layout = buildProcessGroupLayout(entries, new Set(), { showThinking: true, showTools: true });
  const group = layout.anchors.get(0);
  assert.ok(group, '三个连续工具调用应合成一个过程组');
  assert.equal(group.items.length, 3);
  assert.equal(group.items[0].text, '');

  const html = await renderUi(h(ProcessStepGroup, { group, defaultOpen: true }));
  assert.equal(occurrences(html, '详情'), 1, '只有 e2 有输出，只有它该带「详情」');
});

test('ToolExecutionCard：没有输出时不给「详情」，也不画空的黑底块', async () => {
  const empty = await renderUi(h(ToolExecutionCard, { toolName: 'bash', text: '', status: 'success' }));
  assert.equal(occurrences(empty, '详情'), 0);
  assert.equal(occurrences(empty, 'bg-[#191816]'), 0);
  // 静态行仍然显示工具名与状态，只是不可展开。
  assert.ok(empty.includes('执行本地命令'));
  assert.ok(empty.includes('完成'));
  assert.ok(!empty.includes('cursor-pointer'), '没有内容就不该是可点的行');

  const blank = await renderUi(h(ToolExecutionCard, { toolName: 'bash', text: '   \n ', status: 'error' }));
  assert.equal(occurrences(blank, '详情'), 0, '只有空白也算没有内容');

  const filled = await renderUi(h(ToolExecutionCard, { toolName: 'bash', text: 'exit 0', status: 'success' }));
  assert.equal(occurrences(filled, '详情'), 1);
  assert.ok(filled.includes('cursor-pointer'));
});

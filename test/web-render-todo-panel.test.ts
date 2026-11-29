import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';
import { findLazyWirings, findMounts, jsxAttrText } from './helpers/web-ast.js';
import type { TodoItemView } from '../src/contracts/thread.js';

const { TodoPanel } = await importWeb<{ TodoPanel: any }>('features/chat/area/TodoPanel');

const SAMPLE_TODOS: TodoItemView[] = [
  { id: 't1', text: '调研数据流与存储方案', status: 'completed' },
  { id: 't2', text: '开发 TodoPanel 组件', status: 'in_progress' },
  { id: 't3', text: '编写 SSR 测试与门禁验证', status: 'pending' },
];

test('TodoPanel 收起态（默认）：渲染进度、当前正在做事项及展开按钮，不渲染完整列表', async () => {
  const html = await renderUi(h(TodoPanel, { todos: SAMPLE_TODOS }));

  assert.ok(html.includes('data-todo-panel'), '必须渲染外层 data-todo-panel 容器');
  assert.ok(html.includes('data-todo-progress-text'), '必须渲染进度文本容器');
  assert.ok(html.includes('待办 1/3'), '待办计数应为已完成数/总数（1/3）');

  assert.ok(html.includes('role="progressbar"'), '进度条必须有 progressbar 语义角色');
  assert.ok(html.includes('aria-valuenow="33"'), '完成度约为 33%');

  assert.ok(html.includes('data-todo-summary'), '必须渲染待办条目摘要');
  assert.ok(html.includes('正在做：开发 TodoPanel 组件'), '应突出显示当前 in_progress 任务');

  assert.ok(html.includes('data-todo-toggle'), '必须渲染切换按钮');
  assert.ok(html.includes('aria-expanded="false"'), '收起态 aria-expanded 必须为 false');
  assert.ok(html.includes('查看清单'), '收起态按钮文案为 查看清单');

  assert.ok(!html.includes('data-todo-list'), '收起态不得渲染下拉条目列表');
});

test('TodoPanel 展开态：展开清单渲染所有待办，并正确映射 pending/in_progress/completed 三态', async () => {
  const html = await renderUi(h(TodoPanel, { todos: SAMPLE_TODOS, defaultExpanded: true }));

  assert.ok(html.includes('aria-expanded="true"'), '展开态 aria-expanded 必须为 true');
  assert.ok(html.includes('收起'), '展开态按钮文案为 收起');
  assert.ok(html.includes('data-todo-list'), '展开态必须渲染 data-todo-list');

  // 三条待办节点均存在
  const itemMatches = html.match(/data-todo-item=/g) ?? [];
  assert.equal(itemMatches.length, 3, '必须渲染 3 个待办条目');

  // completed 态
  assert.ok(html.includes('data-todo-status="completed"'), '必须包含 completed 状态节点');
  assert.ok(html.includes('line-through'), '已完成任务文本带有删除线');
  assert.ok(html.includes('已完成'), '显示已完成状态徽标');

  // in_progress 态
  assert.ok(html.includes('data-todo-status="in_progress"'), '必须包含 in_progress 状态节点');
  assert.ok(html.includes('animate-spin'), '进行中任务带有旋转加载图标');
  assert.ok(html.includes('进行中'), '显示进行中状态徽标');

  // pending 态
  assert.ok(html.includes('data-todo-status="pending"'), '必须包含 pending 状态节点');
  assert.ok(html.includes('待办'), '显示待办状态徽标');
});

test('TodoPanel 摘要分支：全部完成与仅待办状态的文案处理', async () => {
  // 全部完成
  const allCompletedTodos: TodoItemView[] = [
    { id: 't1', text: '任务一', status: 'completed' },
    { id: 't2', text: '任务二', status: 'completed' },
  ];
  const allCompletedHtml = await renderUi(h(TodoPanel, { todos: allCompletedTodos }));
  assert.ok(allCompletedHtml.includes('待办 2/2'));
  assert.ok(allCompletedHtml.includes('aria-valuenow="100"'));
  assert.ok(allCompletedHtml.includes('全部待办已完成'));

  // 无进行中（全部 pending）
  const allPendingTodos: TodoItemView[] = [
    { id: 't1', text: '排期第一项', status: 'pending' },
    { id: 't2', text: '排期第二项', status: 'pending' },
  ];
  const allPendingHtml = await renderUi(h(TodoPanel, { todos: allPendingTodos }));
  assert.ok(allPendingHtml.includes('待办 0/2'));
  assert.ok(allPendingHtml.includes('aria-valuenow="0"'));
  assert.ok(allPendingHtml.includes('下一项：排期第一项'));
});

test('TodoPanel 空态与零成本：无 todo 时不渲染任何占位（零 DOM）', async () => {
  const emptyHtml = await renderUi(h(TodoPanel, { todos: [] }));
  assert.equal(emptyHtml, '', '空数组必须返回空字符串');

  const nullHtml = await renderUi(h(TodoPanel, { todos: null as any }));
  assert.equal(nullHtml, '', 'null 必须返回空字符串');
});

test('ChatArea 集成源码接线：在消息区顶部常驻渲染 TodoPanel，无 todo 时零成本', () => {
  const wiring = findLazyWirings('features/chat/ChatArea.tsx').find((item) => item.tag === 'TodoPanel');
  assert.ok(wiring, 'TodoPanel 必须采用 lazy 导入，无 todo 时不拉取该 chunk');
  assert.equal(wiring.exportName, 'TodoPanel');

  const source = readWebSource('features/chat/ChatArea.tsx');
  assert.match(
    source,
    /const hasTodos = Boolean\(liveState\?\.todos && liveState\.todos\.length > 0\);/,
    '必须通过 hasTodos 门控判断是否存在 todo',
  );

  const [mount] = findMounts('features/chat/ChatArea.tsx', 'TodoPanel', { withAncestors: true });
  assert.ok(mount, '在 hasTodos 成立时渲染 TodoPanel');
  assert.equal(mount.condition, 'hasTodos');
  assert.equal(jsxAttrText('features/chat/ChatArea.tsx', mount.node, 'todos'), 'liveState!.todos!');
  assert.match(
    source,
    /max-w-\[780px\] mx-auto w-full/,
    'TodoPanel 外壳必须与聊天消息容器对齐居中（max-w-[780px]）',
  );
});

test('TodoPanel 传入 onUpdateTodos 时渲染清空、单条切换、删除与清除已完成操作', async () => {
  const noop = async () => {};
  const collapsedHtml = await renderUi(h(TodoPanel, { todos: SAMPLE_TODOS, onUpdateTodos: noop }));
  assert.ok(collapsedHtml.includes('data-todo-clear'), '顶部必须渲染清空按钮');
  assert.ok(collapsedHtml.includes('清空'), '清空按钮文案可见');
  assert.equal(collapsedHtml.includes('role="button"'), false, '标题栏折叠应由单个 button[data-todo-toggle] 承担，不能有重复 role="button"');

  const expandedHtml = await renderUi(
    h(TodoPanel, { todos: SAMPLE_TODOS, defaultExpanded: true, onUpdateTodos: noop }),
  );
  assert.ok(expandedHtml.includes('data-todo-item-toggle="t1"'), 't1 必须有状态切换按钮');
  assert.ok(expandedHtml.includes('data-todo-item-toggle="t2"'), 't2 必须有状态切换按钮');
  assert.ok(expandedHtml.includes('data-todo-item-remove="t1"'), 't1 必须有删除按钮');
  assert.ok(expandedHtml.includes('data-todo-item-remove="t3"'), 't3 必须有删除按钮');
  assert.ok(expandedHtml.includes('data-todo-clear-completed'), '存在部分已完成条目时渲染清除已完成按钮');
  assert.ok(expandedHtml.includes('清除已完成（1）'), '显示已完成数目');

  const allCompletedHtml = await renderUi(
    h(TodoPanel, {
      todos: [{ id: 't1', text: '全部做完', status: 'completed' }],
      defaultExpanded: true,
      onUpdateTodos: noop,
    }),
  );
  assert.equal(allCompletedHtml.includes('data-todo-clear-completed'), false, '全部完成时直接用顶部清空，不重复显示清除已完成');
});


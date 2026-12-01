/**
 * 编辑智能体弹窗（EditBotModal）分区布局与移动端适配回归测试。
 *
 * 1. 四分区 tab（基础信息 / 人设与记忆 / 模型与运行 / 安全与技能）均按 WAI-ARIA tablist/tab/tabpanel 渲染；
 * 2. 所有表单面板始终挂载在 DOM（非激活面板用 `hidden` 隐藏）且 `<form noValidate>`，保证跨页签提交与校验跳转正常；
 * 3. 移动端底部抽屉（`max-sm:`）与安全区 bottom padding（`safe-area-inset-bottom`）在位；
 * 4. 头像与主题色选择器使用语义化主题变量（支持深浅色模式）并保持紧凑横向布局。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const { EditBotModal } = await importWeb<{ EditBotModal: any }>('components/EditBotModal');

const BOT = {
  id: 'bot-a',
  name: 'ALPHA',
  title: '',
  avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
  createdAt: 1,
  updatedAt: 1,
};

test('EditBotModal 渲染四分区 tablist 与对应 tabpanel，且所有字段留在表单 DOM 中', async () => {
  const html = await renderUi(
    h(EditBotModal, { open: true, onOpenChange: () => {}, bot: BOT, onSaved: async () => {} }),
  );

  assert.ok(html.includes('role="dialog"'));
  assert.ok(html.includes('role="tablist"'));
  assert.ok(html.includes('novalidate=""') || html.includes('novalidate'), 'form 应启用 noValidate，防止切到别的页签时隐藏字段阻断提交');

  for (const tabId of ['basic', 'persona', 'runtime', 'security']) {
    assert.ok(html.includes(`id="edit-bot-tab-${tabId}"`), `缺少 tab ${tabId}`);
    assert.ok(html.includes(`id="edit-bot-panel-${tabId}"`), `缺少 tabpanel ${tabId}`);
  }

  for (const label of ['基础信息', '人设与记忆', '模型与运行', '安全与技能']) {
    assert.ok(html.includes(label), `缺少页签文案：${label}`);
  }

  // 非默认 tabpanel 初始带 hidden，避免页面同时摊开过长
  assert.ok(html.includes('id="edit-bot-panel-basic" aria-labelledby="edit-bot-tab-basic"'));
  assert.ok(html.includes('id="edit-bot-panel-persona" aria-labelledby="edit-bot-tab-persona" hidden=""'));
  assert.ok(html.includes('id="edit-bot-panel-runtime" aria-labelledby="edit-bot-tab-runtime" hidden=""'));
  assert.ok(html.includes('id="edit-bot-panel-security" aria-labelledby="edit-bot-tab-security" hidden=""'));

  // 四个分区的核心控件全部保留在表单中（记忆已改为只读摘要卡，不再提供原始 textarea）
  for (const id of [
    'edit-bot-name',
    'edit-bot-id',
    'edit-bot-soul',
    'edit-bot-memory-summary',
    'edit-bot-fallback-model',
    'edit-bot-concurrency',
    'edit-bot-show-thinking',
    'edit-bot-show-tools',
    'edit-bot-skills',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `缺少表单控件 #${id}`);
  }
  // 工作区固定为 Bot 自己的私有目录：编辑面板里不再有「目录输入 / 已有工作目录选择」这类入口。
  assert.equal(html.includes('id="edit-bot-workspace"'), false, '不应再有工作区目录输入框');
  assert.equal(html.includes('name="workspace"'), false, '不应再提交 workspace 字段');
  assert.ok(html.includes('工作区'), '但「工作区」这一项仍在（只说明它是私有目录）');
  assert.equal(html.includes('id="edit-bot-memory"'), false, '不应再渲染原始 MEMORY.md textarea');
  assert.equal(html.includes('name="memory"'), false, '不应再保留 name="memory" 表单字段');
  assert.ok(html.includes('核心记忆：0 字符'), '应渲染只读核心记忆摘要');
});

test('EditBotModal 记忆摘要卡：传入 onOpenMemory 时展示「打开记忆管理」按钮，且保存不回传 memory 覆盖字段', async () => {
  const htmlWithCallback = await renderUi(
    h(EditBotModal, {
      open: true,
      onOpenChange: () => {},
      bot: BOT,
      onSaved: async () => {},
      onOpenMemory: () => {},
    }),
  );
  assert.ok(htmlWithCallback.includes('打开记忆管理'), '有回调时应展示「打开记忆管理」按钮');

  const htmlWithoutCallback = await renderUi(
    h(EditBotModal, { open: true, onOpenChange: () => {}, bot: BOT, onSaved: async () => {} }),
  );
  assert.equal(htmlWithoutCallback.includes('打开记忆管理'), false, '无回调时不渲染空按钮');
  assert.ok(htmlWithoutCallback.includes('工作台 → 运行与记忆 → 核心记忆'), '无回调时应提示前往工作台管理');

  const formSource = readWebSource('features/bot-editor/useEditBotForm.ts');
  assert.ok(formSource.includes('memoryBodyLength'), '应使用 memoryBodyLength 与后端同口径计算正文长度');
  const patchBlock = formSource.match(/saveBotFromEditor\([\s\S]*?bot:\s*\{([\s\S]*?)\}/);
  assert.ok(patchBlock, '应找到 saveBotFromEditor 的 bot 参数块');
  assert.equal(/\bmemory\b/.test(patchBlock[1]), false, 'PATCH /api/bots/:id 提交体不应携带 memory 覆盖记忆');
});

test('EditBotModal 移动端底部抽屉、安全区适配与 AvatarColorPicker 语义化主题在位', () => {
  const modalSource = readWebSource('components/EditBotModal.tsx');
  assert.ok(modalSource.includes('max-sm:bottom-0'), '移动端应贴底弹出');
  assert.ok(modalSource.includes('safe-area-inset-bottom'), '移动端底部按钮区应避让安全区');
  assert.ok(modalSource.includes('overscroll-contain'), '弹窗滚动区域应阻止滚动穿透');
  assert.ok(!modalSource.includes('--accent-brand-subtle'), '应使用已定义的 --accent-brand-soft 变量');

  const pickerSource = readWebSource('components/AvatarColorPicker.tsx');
  assert.ok(!pickerSource.includes('bg-zinc-50/70'), 'AvatarColorPicker 不应写死浅色 zinc 背景');
  assert.ok(pickerSource.includes('var(--border-subtle)'), 'AvatarColorPicker 应使用语义化边框变量');
});

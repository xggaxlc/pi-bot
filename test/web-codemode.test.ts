import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const { ProcessStepGroup } = await importWeb<{ ProcessStepGroup: any }>('features/chat/ProcessStepGroup');
const { getToolLabel, buildProcessGroupLayout, mergeLiveProcessGroup } = await importWeb<{
  getToolLabel: (name?: string) => string;
  buildProcessGroupLayout: (
    entries: any[],
    hidden: Set<number>,
    opts: { showThinking: boolean; showTools: boolean },
  ) => { anchors: Map<number, any>; hidden: Set<number> };
  mergeLiveProcessGroup: (params: {
    trailingGroup?: any | null;
    liveThinking?: string | null;
    liveTools?: any[] | null;
    liveNestedTools?: any[] | null;
    showThinking: boolean;
    showTools: boolean;
    hasMainContent: boolean;
  }) => any | null;
}>('lib/processGroup');

const { LimitsTab } = await importWeb<{ LimitsTab: any }>('features/settings/modal/LimitsTab');
const { EditBotModal, readBotCodemodeChoice, buildBotCodemodePluginsPatch } = await importWeb<{
  EditBotModal: any;
  readBotCodemodeChoice: (plugins?: { add?: string[]; remove?: string[]; config?: Record<string, any> }) => string;
  buildBotCodemodePluginsPatch: (
    base: { add?: string[]; remove?: string[]; config?: Record<string, any> } | undefined,
    choice: 'inherit' | 'enable' | 'disable',
  ) => { add?: string[]; remove?: string[]; config?: Record<string, any> } | null;
}>('components/EditBotModal');

test('TOOL_LABELS 覆盖 codemode 及其内部模型工具且不漏原名', () => {
  assert.equal(getToolLabel('codemode'), '运行编排脚本');
  assert.equal(getToolLabel('pi.codemode.models.classify'), '调用分类模型');
  assert.equal(getToolLabel('pi.codemode.models.generateImages'), '调用生图模型');
});

test('mergeLiveProcessGroup 按 parentCallId 归集 liveNestedTools 并在 ProcessStepGroup 中渲染进行中/已完成子步骤', async () => {
  const merged = mergeLiveProcessGroup({
    liveTools: [{ callId: 'call-1', name: 'codemode', status: 'running' }],
    liveNestedTools: [
      {
        callId: 'sub-1',
        parentCallId: 'call-1',
        name: 'read',
        status: 'ok',
        args: '{"path":"a.txt"}',
        durationMs: 14,
      },
      {
        callId: 'sub-2',
        parentCallId: 'call-1',
        name: 'bash',
        status: 'running',
        args: '{"command":"ls"}',
      },
      {
        callId: 'sub-other',
        parentCallId: 'other-call',
        name: 'write',
        status: 'ok',
      },
    ],
    showThinking: true,
    showTools: true,
    hasMainContent: false,
  });

  assert.ok(merged);
  assert.equal(merged.items.length, 1);
  assert.equal(merged.items[0].nestedTools.length, 2);

  const html = await renderUi(h(ProcessStepGroup, { group: merged, defaultOpen: true }));
  assert.ok(html.includes('运行编排脚本'));
  assert.ok(html.includes('2 步'));
  assert.ok(html.includes('data-nested-tools=""'));
  assert.ok(html.includes('读取文件'));
  assert.ok(html.includes('执行本地命令'));
  assert.ok(html.includes('14ms'));
  assert.ok(!html.includes('写入文件'), '不属于该 callId 的 nested tool 不应混入');
});

test('mergeLiveProcessGroup 将 sleeping/waiting 工具与嵌套调用映射为 pending（等待中），而非误标成 done', async () => {
  const merged = mergeLiveProcessGroup({
    liveTools: [
      { callId: 'call-sleep', name: 'bash', status: 'sleeping' },
      { callId: 'call-cm', name: 'codemode', status: 'running' },
    ],
    liveNestedTools: [
      {
        callId: 'sub-wait',
        parentCallId: 'call-cm',
        name: 'write',
        status: 'waiting',
      },
    ],
    showThinking: true,
    showTools: true,
    hasMainContent: false,
  });

  assert.ok(merged);
  assert.equal(merged.live, true);
  assert.equal(merged.items[0].status, 'pending');
  assert.equal(merged.items[1].nestedTools[0].status, 'pending');

  const html = await renderUi(h(ProcessStepGroup, { group: merged, defaultOpen: true }));
  assert.ok(html.includes('等待中'));
});

test('buildProcessGroupLayout 映射落库 entry.nestedCalls 并在多工具 ProcessStepGroup 中渲染嵌套失败与耗时', async () => {
  const entries = [
    {
      id: 'e1',
      conversationId: 'conv-1',
      kind: 'pi.tool-result',
      role: 'tool',
      toolName: 'codemode',
      text: '{"ok":false}',
      failed: true,
      nestedCalls: [
        { id: 1, name: 'read', args: '{"path":"x.txt"}', status: 'ok', durationMs: 8 },
        { id: 2, name: 'bash', args: '{"command":"false"}', status: 'error', durationMs: 19, error: 'exit 1' },
      ],
      ts: 1,
      seq: 1,
    },
    {
      id: 'e2',
      conversationId: 'conv-1',
      kind: 'pi.tool-result',
      role: 'tool',
      toolName: 'read',
      text: 'ok',
      failed: false,
      ts: 2,
      seq: 2,
    },
  ];

  const layout = buildProcessGroupLayout(entries, new Set(), { showThinking: true, showTools: true });
  const group = layout.anchors.get(0);
  assert.ok(group);
  assert.equal(group.items[0].nestedTools.length, 2);

  const html = await renderUi(h(ProcessStepGroup, { group, defaultOpen: true }));
  assert.ok(html.includes('运行编排脚本'));
  assert.ok(html.includes('读取文件'));
  assert.ok(html.includes('执行本地命令'));
  assert.ok(html.includes('exit 1'));
  assert.ok(html.includes('19ms'));
});

test('LimitsTab 与 EditBotModal 渲染 Codemode 开关，且插件覆盖辅助函数保留无关插件配置', async () => {
  const limitsHtml = await renderUi(
    h(LimitsTab, {
      specs: [],
      drafts: {},
      disabled: false,
      onDraftChange: () => {},
      codemodeScope: 'off',
      onCodemodeScopeChange: () => {},
    }),
  );
  assert.ok(limitsHtml.includes('id="settings-codemode-scope"'));
  assert.ok(limitsHtml.includes('代码编排插件（Codemode）'));
  assert.ok(limitsHtml.includes('appearance-none'));
  assert.ok(limitsHtml.includes('pr-8'));
  assert.ok(limitsHtml.includes('lucide-chevron-down'));

  const modalHtml = await renderUi(
    h(EditBotModal, {
      open: true,
      onOpenChange: () => {},
      bot: {
        id: 'bot-cm',
        name: 'CM',
        title: '',
        avatar: { icon: 'bot', color: '#10b981', shape: 'squircle' },
        createdAt: 1,
        updatedAt: 1,
      },
      onSaved: async () => {},
    }),
  );
  assert.ok(modalHtml.includes('id="edit-bot-codemode"'));
  assert.ok(modalHtml.includes('脚本编排插件（Codemode）'));

  assert.equal(readBotCodemodeChoice(undefined), 'inherit');
  assert.equal(readBotCodemodeChoice({ add: ['codemode'] }), 'enable');
  assert.equal(readBotCodemodeChoice({ add: ['codemode'], remove: ['codemode'] }), 'disable');

  const base = { add: ['other-plugin'], remove: ['legacy'], config: { foo: { a: 1 } } };
  assert.deepEqual(buildBotCodemodePluginsPatch(base, 'enable'), {
    add: ['other-plugin', 'codemode'],
    remove: ['legacy'],
    config: { foo: { a: 1 } },
  });
  assert.deepEqual(buildBotCodemodePluginsPatch(base, 'disable'), {
    add: ['other-plugin'],
    remove: ['legacy', 'codemode'],
    config: { foo: { a: 1 } },
  });
  assert.equal(buildBotCodemodePluginsPatch({ add: ['codemode'] }, 'inherit'), null);
});

import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { SafetyApprovalCard } = await importWeb<typeof import('../web/src/features/board/SafetyApprovalCard.js')>(
  'features/board/SafetyApprovalCard',
);

const BASE = {
  id: 'ap-file',
  botId: 'bot-1',
  capability: 'fs.write.outside',
  reason: '写入外部路径',
  createdAt: 1_800_000_000_000,
};

test('SafetyApprovalCard：write 显示文件路径与「写入内容」，不整段 JSON.stringify', async () => {
  const approval = {
    ...BASE,
    tool: 'write',
    args: { path: '/etc/demo.conf', content: 'host=example.com\nport=8080' },
  };
  const html = await renderUi(h(SafetyApprovalCard, { approval, botName: 'Helper', onDecide: async () => {} }));
  assert.ok(html.includes('/etc/demo.conf'), '应显示文件路径');
  assert.ok(html.includes('写入内容'), '应明确标明写入内容，不假装知道原文件');
  assert.ok(html.includes('host=example.com'));
  assert.ok(html.includes('port=8080'));
  assert.equal(html.includes('&quot;content&quot;:'), false, '不应整段 JSON.stringify');
  assert.equal(html.includes('详细参数'), false, '无额外参数时不应重复整段 JSON');
});

test('SafetyApprovalCard：remote_write 带机器名显示路径与写入内容', async () => {
  const approval = {
    ...BASE,
    tool: 'remote_write',
    args: { machine: 'jp-arm', path: '/srv/app/config.yaml', content: 'mode: prod\n' },
  };
  const html = await renderUi(h(SafetyApprovalCard, { approval, botName: 'Helper', onDecide: async () => {} }));
  assert.ok(html.includes('jp-arm'), '远程写入应显示机器名');
  assert.ok(html.includes('/srv/app/config.yaml'), '远程写入应显示文件路径');
  assert.ok(html.includes('写入内容'));
  assert.ok(html.includes('mode: prod'));
  assert.equal(html.includes('&quot;content&quot;:'), false);
});

test('SafetyApprovalCard：edit / remote_edit 显示旧文本与新文本对比，支持多处编辑', async () => {
  const approval = {
    ...BASE,
    tool: 'remote_edit',
    args: {
      machine: 'dev-box',
      path: 'src/app.ts',
      edits: [
        { oldText: 'const a = 1;\nconst b = 2;', newText: 'const a = 1;\nconst b = 3;\nconst c = 4;' },
        { oldText: 'oldLine', newText: '' },
      ],
    },
  };
  const html = await renderUi(h(SafetyApprovalCard, { approval, botName: 'Helper', onDecide: async () => {} }));
  assert.ok(html.includes('dev-box'), '远程编辑应显示机器名');
  assert.ok(html.includes('src/app.ts'), '应显示文件路径');
  assert.ok(html.includes('const b = 2;'), '应显示旧行');
  assert.ok(html.includes('const b = 3;'), '应显示新行');
  assert.ok(html.includes('const c = 4;'), '应显示新增行');
  assert.ok(html.includes('oldLine'), '应显示删除行');
  assert.ok(html.includes('data-diff-kind="remove"'), '删除行应有对比标记');
  assert.ok(html.includes('data-diff-kind="add"'), '新增行应有对比标记');
  assert.equal(html.includes('&quot;oldText&quot;:'), false, '不应整段 JSON.stringify');
});

test('SafetyApprovalCard：长内容默认折叠并提供展开全部按钮', async () => {
  const longLines = Array.from({ length: 60 }, (_, idx) => `line-${idx + 1}-value`);
  const writeHtml = await renderUi(
    h(SafetyApprovalCard, {
      approval: {
        ...BASE,
        tool: 'write',
        args: { path: 'long.txt', content: longLines.join('\n') },
      },
      botName: 'Helper',
      onDecide: async () => {},
    }),
  );
  assert.ok(writeHtml.includes('line-1-value'), '折叠时应展示开头预览');
  assert.equal(writeHtml.includes('line-60-value'), false, '折叠时不应直接撑满整页');
  assert.ok(writeHtml.includes('展开全部'), '应提供展开全部入口');
  assert.ok(writeHtml.includes('60'), '应标明总行数');

  const editHtml = await renderUi(
    h(SafetyApprovalCard, {
      approval: {
        ...BASE,
        tool: 'edit',
        args: {
          path: 'long.ts',
          edits: [
            {
              oldText: longLines.map((l) => `old-${l}`).join('\n'),
              newText: longLines.map((l) => `new-${l}`).join('\n'),
            },
          ],
        },
      },
      botName: 'Helper',
      onDecide: async () => {},
    }),
  );
  assert.equal(editHtml.includes('new-line-60-value'), false, '长编辑默认应折叠');
  assert.ok(editHtml.includes('展开全部'));
});

test('SafetyApprovalCard：参数缺失、形状未知或含额外参数时绝不隐藏审批参数', async () => {
  const fallbackCases = [
    { name: 'write missing content', tool: 'write', args: { path: '/tmp/a' } },
    { name: 'write empty path', tool: 'write', args: { path: '  ', content: 'hi' } },
    { name: 'remote_write missing machine', tool: 'remote_write', args: { path: '/tmp/a', content: 'hi' } },
    { name: 'edit empty edits', tool: 'edit', args: { path: '/tmp/a', edits: [] } },
    { name: 'edit invalid shape', tool: 'edit', args: { path: '/tmp/a', edits: [{ oldText: 123, newText: 'x' }] } },
    { name: 'edit extra item key', tool: 'edit', args: { path: '/tmp/a', edits: [{ oldText: 'a', newText: 'b', mode: 'regex' }] } },
  ];
  for (const c of fallbackCases) {
    const html = await renderUi(
      h(SafetyApprovalCard, { approval: { ...BASE, tool: c.tool, args: c.args }, botName: 'Helper', onDecide: async () => {} }),
    );
    assert.equal(/<details[^>]*\bopen\b/.test(html), true, `${c.name} 必须退回默认展开的 JSON`);
    assert.ok(html.includes('详细参数'), `${c.name} 必须保留详细参数`);
  }

  // 含额外顶层参数：展示文件对比的同时必须展开显示额外参数
  const extraHtml = await renderUi(
    h(SafetyApprovalCard, {
      approval: {
        ...BASE,
        tool: 'write',
        args: { path: '/tmp/x.txt', content: 'hello', chmod: '0755' },
      },
      botName: 'Helper',
      onDecide: async () => {},
    }),
  );
  assert.ok(extraHtml.includes('写入内容'));
  assert.equal(/<details[^>]*\bopen\b/.test(extraHtml), true, '额外参数必须默认展开');
  assert.ok(extraHtml.includes('chmod'));
  assert.ok(extraHtml.includes('0755'));
  assert.equal(extraHtml.includes('&quot;content&quot;:'), false, '额外参数里不应重复 content');
});

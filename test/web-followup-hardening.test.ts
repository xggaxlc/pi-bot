/**
 * PR #446（功能扩展）事后审的 minor 收敛 —— 前端行为侧。
 *
 * 五条各一个测试：
 * 1. 前端「扩展生效」判定必须与后端逐字一致（旧版多排除 `error` / `tripped`，导致工作台面板、消息底栏、
 *    命令菜单静默消失而设置页仍写「已启用」）；熔断/报错时由面板显式提示「已暂停」。
 * 2. 「运行日志」面板展开期间轮询、收起即停。
 * 3. `entriesEquivalent` 要比较 `extCard.blocks`，否则卡片内容变了 entry 被当成没变、不重渲染。
 * 4. 扩展命令的 `promptTemplate` 展开结果不再直接当用户消息发出，改为预填输入框。
 * 5. 规格里 secret 闭环的边界（只覆盖 `type:'secret'` 字段）写明。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { calleePath, findFirst, parseWebSource, textOf, walk } from './helpers/web-ast.js';
import type { AstNode } from './helpers/web-ast.js';
import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const extExpr = await importWeb<{
  isExtensionEnabledForBot: (ext: any, botId: string | null | undefined) => boolean;
  isExtensionPaused: (ext: { status: string }) => boolean;
  EXTENSION_PAUSED_NOTICE: string;
}>('lib/extExpr');

const backend = await import('../src/domain/extensions-manifest.js');

type ExtensionStatus = 'idle' | 'starting' | 'running' | 'crashed' | 'tripped' | 'disabled' | 'error';
const STATUSES: ExtensionStatus[] = ['idle', 'starting', 'running', 'crashed', 'tripped', 'disabled', 'error'];

const SCOPES = [
  { scope: 'global' as const },
  { scope: 'global' as const, deny: ['b2'] },
  { scope: 'selected' as const, bots: ['b1'] },
  { scope: 'selected' as const, bots: ['b1'], deny: ['b1'] },
  { scope: 'off' as const },
] as const;

// ---------------------------------------------------------------- B1 判定对齐

test('B1：前端 isExtensionEnabledForBot 与后端逐字一致（状态不参与判定），暂停交给 isExtensionPaused', () => {
  let compared = 0;
  for (const status of STATUSES) {
    for (const enabled of [true, false]) {
      for (const scope of SCOPES) {
        for (const botId of ['b1', 'b2']) {
          const ext = { enabled, status, scope };
          assert.equal(
            extExpr.isExtensionEnabledForBot(ext, botId),
            backend.isExtensionEnabledForBot(enabled, scope, botId),
            `enabled=${enabled} status=${status} scope=${JSON.stringify(scope)} bot=${botId} 两端判定必须一致`,
          );
          compared += 1;
        }
      }
    }
  }
  assert.ok(compared >= 140, `覆盖矩阵太小：${compared}`);

  // 熔断 / 报错的扩展在 enabled + 命中作用域时仍然「生效」（命令菜单、底栏徽标不该消失）……
  const tripped = { enabled: true, status: 'tripped' as const, scope: { scope: 'global' as const } };
  assert.equal(extExpr.isExtensionEnabledForBot(tripped, 'b1'), true, '熔断 ≠ 不生效：后端仍然给它的命令与 ui 规则');
  assert.equal(extExpr.isExtensionEnabledForBot({ ...tripped, status: 'error' }, 'b1'), true);
  // ……但必须明说它停了。
  assert.equal(extExpr.isExtensionPaused(tripped), true);
  assert.equal(extExpr.isExtensionPaused({ status: 'error' }), true);
  for (const status of ['idle', 'starting', 'running', 'crashed', 'disabled'] as const) {
    assert.equal(extExpr.isExtensionPaused({ status }), false, `${status} 不算暂停`);
  }
  assert.ok(extExpr.EXTENSION_PAUSED_NOTICE.includes('已暂停'));

  // 没有 botId（Bot 列表还没到）时的判定与后端 global/off 口径一致。
  assert.equal(extExpr.isExtensionEnabledForBot({ enabled: true, status: 'idle', scope: { scope: 'global' } }, null), true);
  assert.equal(extExpr.isExtensionEnabledForBot({ enabled: true, status: 'idle', scope: { scope: 'off' } }, null), false);
  assert.equal(
    extExpr.isExtensionEnabledForBot({ enabled: true, status: 'idle', scope: { scope: 'selected', bots: ['b1'] } }, null),
    false,
  );
});

test('B1：熔断/报错的扩展面板仍然渲染，并显式说明「已暂停」', async () => {
  const { InspectorExtensionsSection } = await importWeb<{ InspectorExtensionsSection: any }>(
    'features/extensions/InspectorExtensionsSection',
  );
  const { extStateCacheKey } = extExpr as unknown as { extStateCacheKey: (a: string, b: string, c: string, d: string) => string };
  const panel = { title: '面板', stateKey: 'panel' };
  const makeExt = (status: ExtensionStatus) => ({
    id: `ext-${status}`,
    name: `扩展 ${status}`,
    version: '1.0.0',
    description: '',
    runtime: 'node' as const,
    enabled: true,
    scope: { scope: 'global' as const },
    config: {},
    status,
    tools: [],
    ui: { inspectorPanel: panel },
    installedAt: 1,
    updatedAt: 1,
  });
  // 用 kv 块（纯文本直出）：`markdown` 块走懒加载渲染，SSR 下会挂起成空 —— 这里要断言的是「面板照旧画」。
  const blocks = [{ type: 'kv', items: [{ key: '状态', value: '熔断前最后一次面板内容' }] }];

  const render = async (status: ExtensionStatus) => {
    const ext = makeExt(status);
    return renderUi(
      h(InspectorExtensionsSection, {
        extensions: [ext],
        activeBot: { id: 'b1' },
        conversationId: 'conv-1',
        extStates: {
          [extStateCacheKey(ext.id, 'conversation', 'conv-1', 'panel')]: { value: blocks, updatedAt: 10 },
        },
      }),
    );
  };

  for (const status of ['tripped', 'error'] as const) {
    const html = await render(status);
    assert.ok(html.includes('熔断前最后一次面板内容'), `${status}：面板内容照旧渲染（不再静默消失）`);
    assert.ok(html.includes(extExpr.EXTENSION_PAUSED_NOTICE), `${status}：要有一行「已暂停」说明`);
    assert.ok(html.includes(`data-ext-paused="ext-${status}"`), `${status}：提示带上定位属性`);
  }

  const runningHtml = await render('running');
  assert.ok(runningHtml.includes('熔断前最后一次面板内容'), '正常状态照旧渲染');
  assert.equal(runningHtml.includes(extExpr.EXTENSION_PAUSED_NOTICE), false, '正常状态不出现暂停提示');
});

// ---------------------------------------------------------------- B2 日志轮询

test('B2：扩展日志面板展开时轮询、收起/后台不排期，组件把它接进 setInterval + clearInterval', async () => {
  const { EXTENSION_LOGS_POLL_MS, extensionLogsPollMs } = await importWeb<{
    EXTENSION_LOGS_POLL_MS: number;
    extensionLogsPollMs: (gate: { open: boolean; visible?: boolean }) => number;
  }>('lib/pollSchedule');

  assert.ok(EXTENSION_LOGS_POLL_MS >= 3000 && EXTENSION_LOGS_POLL_MS <= 5000, `3–5 秒一档，实际 ${EXTENSION_LOGS_POLL_MS}`);
  assert.equal(extensionLogsPollMs({ open: true }), EXTENSION_LOGS_POLL_MS, '展开且没给可见性（SSR）= 排期');
  assert.equal(extensionLogsPollMs({ open: true, visible: true }), EXTENSION_LOGS_POLL_MS);
  assert.equal(extensionLogsPollMs({ open: false, visible: true }), 0, '收起 = 不排期');
  assert.equal(extensionLogsPollMs({ open: true, visible: false }), 0, '页面在后台 = 不排期');

  // 接线：真的排了定时器、真的清了，且收起时不再手动拉那一次。
  const source = readWebSource('features/settings/extensions/ExtensionCard.tsx');
  assert.ok(source.includes('extensionLogsPollMs({ open: showLogs, visible })'), '用纯函数决定要不要排期');
  assert.ok(source.includes('window.setInterval('), '展开期间要有定时器');
  assert.ok(source.includes('window.clearInterval(timer)'), '收起必须清定时器（别泄漏）');
  assert.ok(source.includes('}, [showLogs]);'), '定时器的生命周期只跟面板开关走');
  assert.equal(
    /if \(next && logs === undefined\) onLoadLogs\(\);/.test(source),
    false,
    '旧的「只在第一次展开时拉一次」要删掉，否则与定时器重复',
  );
});

// ---------------------------------------------------------------- B3 entry 等价性

test('B3：entriesEquivalent 比 extCard.blocks（内容变了判不等，内容相同的新数组判相等）', async () => {
  const { entriesEquivalent } = await importWeb<{ entriesEquivalent: (a: any[], b: any[]) => boolean }>(
    'app/appEventHelpers',
  );

  const makeEntry = (blocks: any[]) => ({
    id: 'e1',
    seq: 1,
    role: 'ext-card',
    text: '',
    status: 'done',
    anchorSeq: 1,
    attachments: [],
    extCard: {
      cardId: 'card-1',
      extId: 'ext-a',
      conversationId: 'conv-1',
      status: 'open',
      blocks,
      updatedAt: 1,
    },
  });

  const markdown = [{ type: 'markdown', text: '第一版' }];
  const sameContent = [{ type: 'markdown', text: '第一版' }];
  const changedText = [{ type: 'markdown', text: '第二版' }];
  const addedBlock = [
    { type: 'markdown', text: '第一版' },
    { type: 'callout', tone: 'info', text: '补充' },
  ];
  const changedType = [{ type: 'callout', tone: 'info', text: '第一版' }];

  assert.equal(entriesEquivalent([makeEntry(markdown)], [makeEntry(markdown)]), true, '同一份引用');
  assert.equal(entriesEquivalent([makeEntry(markdown)], [makeEntry(sameContent)]), true, '内容相同的新数组仍算等价');
  assert.equal(entriesEquivalent([makeEntry(markdown)], [makeEntry(changedText)]), false, '文案变了必须判不等');
  assert.equal(entriesEquivalent([makeEntry(markdown)], [makeEntry(addedBlock)]), false, '块数变了必须判不等');
  assert.equal(entriesEquivalent([makeEntry(markdown)], [makeEntry(changedType)]), false, '块类型变了必须判不等');
  assert.equal(
    entriesEquivalent([makeEntry([{ type: 'form', fields: [{ name: 'a', type: 'text' }] }])], [makeEntry([{ type: 'form', fields: [{ name: 'a', type: 'text' }] }])]),
    true,
    '嵌套字段相同 → 等价',
  );
  assert.equal(
    entriesEquivalent(
      [makeEntry([{ type: 'form', fields: [{ name: 'a', type: 'text' }] }])],
      [makeEntry([{ type: 'form', fields: [{ name: 'a', type: 'secret' }] }])],
    ),
    false,
    '嵌套字段的差异同样要判不等（浅比较不够）',
  );
});

// ---------------------------------------------------------------- B4 命令预填

test('B4：扩展命令的 promptTemplate 展开结果预填进输入框，不再直接当用户消息发出', () => {
  const rel = 'features/chat/ChatArea.tsx';
  const program = parseWebSource(rel);
  const branch = findFirst(program, 'IfStatement', (node: AstNode) => {
    const test = textOf(rel, node.test);
    return test.includes('command.promptTemplate');
  });
  assert.ok(branch, 'ChatArea 里找不到 `if (command.promptTemplate)` 分支');

  const callees: string[] = [];
  walk(branch.consequent, (node) => {
    if (node.type !== 'CallExpression') return;
    const p = calleePath(node);
    if (p) callees.push(p);
  });

  assert.ok(callees.includes('renderCommandPrompt'), '仍然要展开模板');
  assert.ok(callees.includes('setComposerPrefill'), '展开结果要预填进输入框（用户能改能看见）');
  assert.equal(callees.includes('handleSendReply'), false, '不许再直接以用户消息发出');
  assert.equal(callees.includes('handleSendMessage'), false, '也不许绕道发送管线');

  // 提示词模板这条路以前是「点了就发」——留一句理由在代码里，别下一个人又改回去。
  assert.ok(readWebSource(rel).includes('用户看得见、改得动'), '代码里要写明为什么改成预填');
});

// ---------------------------------------------------------------- B5 规格边界

test('B5：extractSecretFieldNames 仅拦截 form 内 type:secret 字段（text/textarea/iframe 不受保护）', () => {
  const fields = backend.extractSecretFieldNames([
    {
      type: 'form',
      id: 'cred',
      fields: [
        { name: 'apiKey', label: 'Key', type: 'secret', required: true },
        { name: 'endpoint', label: 'Endpoint', type: 'text' },
        { name: 'notes', label: 'Notes', type: 'textarea' },
      ],
    },
    { type: 'iframe', id: 'view', html: '<input type="password" name="raw">' },
  ]);
  assert.deepEqual([...fields], ['apiKey']);
});

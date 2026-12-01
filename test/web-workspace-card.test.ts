/**
 * 聊天里的工作区卡片（V-1）前端：静态渲染 + 取数查询串的编码 + 接线（`role: 'workspace-card'` 真的画成这张卡）。
 *
 * 基座是 `test/helpers/web.ts`（`react-dom/server.renderToStaticMarkup`）：不跑 effect、不处理点击。所以
 * 「移动端退化成复制」靠受控 prop `copyOnly`，「打开失败」靠受控 `openState` —— 点一次只发一次请求、剪贴板
 * 兜底这些 handler 行为不在这里模拟（与工作台「工作区」区同一套既有用例的取舍）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { WorkspaceCardView, WorkspaceCard, workspaceEnvLabel, WORKSPACE_CARD_TITLE, WORKSPACE_CARD_MOBILE_HINT } =
  await importWeb<{
    WorkspaceCardView: any;
    WorkspaceCard: any;
    workspaceEnvLabel: (envId?: string) => string;
    WORKSPACE_CARD_TITLE: string;
    WORKSPACE_CARD_MOBILE_HINT: string;
  }>('features/chat/WorkspaceCard');
const { ChatEntryRow } = await importWeb<{ ChatEntryRow: any }>('features/chat/ChatEntryRow');
const { editorTargetPath, PROJECT_PATH_SOURCE_LABELS, projectPathSourceLabel } = await importWeb<{
  editorTargetPath: (query: { botId: string; conversationId?: string | null; path?: string | null; envId?: string | null }) => string;
  PROJECT_PATH_SOURCE_LABELS: Record<string, string>;
  projectPathSourceLabel: (source: string | null | undefined) => string;
}>('lib/api/editor');

const PATH = '/Users/me/MyProject/app';

const render = (props: Record<string, unknown>) =>
  renderUi(h(WorkspaceCardView, { path: PATH, envId: 'local', ...props }));

test('卡片：标题、路径（等宽）、备注、两个按钮都在', async () => {
  const html = await render({ note: '改完的分支在这里' });

  assert.ok(html.includes(`data-workspace-card`), '卡片有自己的挂载标记（时间线布局按它排）');
  assert.ok(html.includes(WORKSPACE_CARD_TITLE), '抬头是「工作区」');
  assert.ok(html.includes(PATH), '路径原样显示');
  assert.ok(html.includes('font-mono'), '路径是等宽字体（复制长路径时肉眼能对齐）');
  assert.ok(html.includes('改完的分支在这里'), '备注显示');
  assert.ok(html.includes('data-ui="workspace-open"'), '有「在 VS Code 中打开」');
  assert.ok(html.includes('在 VS Code 中打开'));
  assert.ok(html.includes('data-ui="workspace-copy"'), '有「复制路径」');
  assert.ok(html.includes('复制路径'));
  assert.ok(html.includes('本机'), 'envId=local 时徽标写「本机」');
  assert.ok(!html.includes('data-ui="workspace-open-error"'), '没点之前不显示失败态');
  assert.ok(!html.includes(WORKSPACE_CARD_MOBILE_HINT), '桌面形态不提示「请复制路径」');
});

test('卡片：没有备注时不留空白段落', async () => {
  const html = await render({});
  // 注意 `<path`（lucide 图标的 SVG）也以 `<p` 开头：这里按标签边界比，不比两个字符。
  assert.ok(!html.includes('<p '), '备注为空时不该渲染那一段');
  assert.ok(html.includes(PATH));
});

test('移动端形态：只留「复制路径」+ 一句解释，不留打不开的打开按钮', async () => {
  const html = await render({ copyOnly: true });
  assert.ok(html.includes('data-ui="workspace-copy"'));
  assert.ok(!html.includes('data-ui="workspace-open"'), '手机上 vscode:// 打不开，不该给这个按钮');
  assert.ok(html.includes(WORKSPACE_CARD_MOBILE_HINT));
});

test('打开中 / 打开失败：按钮禁用并显示服务端原话，不写假链接', async () => {
  const opening = await render({ openState: { status: 'opening' } });
  assert.ok(opening.includes('正在获取链接…'));
  assert.ok(opening.includes('disabled'), '在飞时按钮禁用（一次点击一次请求）');

  const failed = await render({ openState: { status: 'error', message: '目录不存在：/srv/gone' } });
  assert.ok(failed.includes('data-ui="workspace-open-error"'));
  assert.ok(failed.includes('目录不存在：/srv/gone'), '显示服务端原话');
  assert.ok(!failed.includes('vscode://'), '失败态不在卡片里塞任何链接');
});

test('剪贴板失败：提示手动复制，不弹原生弹窗', async () => {
  const html = await render({ copyFailed: true });
  assert.ok(html.includes('data-ui="workspace-copy-fallback"'));
  assert.ok(html.includes('手动选中'));
});

test('复制成功反馈：按钮文案变「已复制」', async () => {
  const html = await render({ copied: true });
  assert.ok(html.includes('已复制'));
});

test('环境徽标：local / 空串都是「本机」，其余原样显示环境 id', () => {
  assert.equal(workspaceEnvLabel('local'), '本机');
  assert.equal(workspaceEnvLabel(''), '本机');
  assert.equal(workspaceEnvLabel(undefined), '本机');
  assert.equal(workspaceEnvLabel('jp-arm'), 'jp-arm');
});

test('接线：role=workspace-card 的行画成工作区卡片（不落到普通气泡）', async () => {
  const entry = {
    id: '11',
    conversationId: '1',
    kind: 'app.workspace-share',
    role: 'workspace-card',
    text: PATH,
    ts: 1_700_000_000_000,
    seq: 11,
    workspace: { botId: 'bot-a', envId: 'local', path: PATH, note: '看这个目录' },
  };
  const html = await renderUi(
    h(ChatEntryRow, {
      entry,
      rowKey: '11',
      activeBot: { id: 'bot-a', name: '豆见' },
      allBots: [{ id: 'bot-a', name: '豆见' }],
      onSelectBot: () => {},
    }),
  );
  assert.ok(html.includes('data-workspace-card'), '必须走工作区卡片分支');
  assert.ok(html.includes(PATH));
  assert.ok(html.includes('看这个目录'));
  assert.ok(!html.includes('data-entry-bubble'), '不该再画一个普通气泡');
});

test('取数查询串：只有 botId 时与老链接一致；带 path / envId 时逐项编码', () => {
  assert.equal(editorTargetPath({ botId: 'bot-a' }), '/api/editor/target?botId=bot-a');
  assert.equal(
    editorTargetPath({ botId: 'bot-a', conversationId: '42' }),
    '/api/editor/target?botId=bot-a&conversationId=42',
  );

  const url = editorTargetPath({ botId: 'bot-a', path: PATH, envId: 'jp-arm' });
  const params = new URLSearchParams(url.split('?')[1]);
  assert.equal(params.get('botId'), 'bot-a');
  assert.equal(params.get('path'), PATH, '路径原样往返（空格 / 中文由 URLSearchParams 编码）');
  assert.equal(params.get('envId'), 'jp-arm');

  // `#` 与 `?` 必须被编码，否则浏览器把路径后半截当 fragment / query，打开到上层目录。
  const tricky = editorTargetPath({ botId: 'bot-a', path: '/mnt/www/我的 项目#2?x=1' });
  assert.ok(!tricky.includes('#'), '不能留裸 #');
  assert.equal(new URLSearchParams(tricky.split('?')[1]).get('path'), '/mnt/www/我的 项目#2?x=1');

  // 空白 / 缺省不塞空参数（老调用方的链接不该多出 `path=`）。
  assert.equal(editorTargetPath({ botId: 'bot-a', path: '   ', envId: '' }), '/api/editor/target?botId=bot-a');
});

test('目录来源文案：shared-path 有中文说法（不在两处各写一套）', () => {
  assert.equal(PROJECT_PATH_SOURCE_LABELS['shared-path'], '分享的目录');
  assert.equal(projectPathSourceLabel('shared-path'), '分享的目录');
  assert.equal(projectPathSourceLabel('bot-home'), 'Bot 私有工作区');
});

test('容器层：没有 workspace 字段的条目什么都不画（旧数据 / 半截 entry）', async () => {
  const html = await renderUi(h(WorkspaceCard, { entry: { id: '1', role: 'workspace-card', text: '' } }));
  assert.equal(html, '');
});

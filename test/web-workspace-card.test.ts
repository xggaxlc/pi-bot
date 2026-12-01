/**
 * 聊天里的工作区卡片（V-1）前端：静态渲染 + 取数查询串的编码 + 接线（`role: 'workspace-card'` 真的画成这张卡）。
 *
 * 基座是 `test/helpers/web.ts`（`react-dom/server.renderToStaticMarkup`）：不跑 effect、不处理点击。所以
 * 「移动端退化成复制」靠受控 prop `copyOnly`，「打开失败」靠受控 `openState`；点击那一段的逻辑抽成了纯函数
 * `openWorkspaceTarget()`，直接喂假 `fetchTarget` / `openUri` 钉住「一次点击一次请求、带分享时捕获的 envId、
 * 失败给服务端原话」。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const {
  WorkspaceCardView,
  WorkspaceCard,
  workspaceEnvLabel,
  workspaceTargetHint,
  openWorkspaceTarget,
  WORKSPACE_CARD_TITLE,
  WORKSPACE_CARD_MOBILE_HINT,
  WORKSPACE_LAUNCH_FAILED,
} = await importWeb<{
  WorkspaceCardView: any;
  WorkspaceCard: any;
  workspaceEnvLabel: (envId?: string, envName?: string | null) => string;
  workspaceTargetHint: (target: any) => string | null;
  openWorkspaceTarget: (
    request: { botId: string; path: string; envId: string },
    deps?: { fetchTarget?: any; openUri?: (uri: string) => boolean },
  ) => Promise<{ state: { status: string; message?: string }; hint?: string }>;
  WORKSPACE_CARD_TITLE: string;
  WORKSPACE_CARD_MOBILE_HINT: string;
  WORKSPACE_LAUNCH_FAILED: string;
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

test('环境徽标：有环境名就用环境名（裸 id 不给用户看）；local / 空串算本机', () => {
  assert.equal(workspaceEnvLabel('local'), '本机');
  assert.equal(workspaceEnvLabel(''), '本机');
  assert.equal(workspaceEnvLabel(undefined), '本机');
  assert.equal(workspaceEnvLabel('jp-arm'), 'jp-arm');
  assert.equal(workspaceEnvLabel('env-3f9a', '甲骨文日本'), '甲骨文日本', '有名字时优先名字');
  assert.equal(workspaceEnvLabel('env-3f9a', '   '), 'env-3f9a', '名字是空白就退回 id');
  // 视图层真的用它：徽标里出现的是环境名，不是 id。
  return render({ envId: 'env-3f9a', envName: '甲骨文日本' }).then((html) => {
    assert.ok(html.includes('甲骨文日本'));
    assert.ok(!html.includes('env-3f9a'), '裸 id 不该出现在卡片上');
  });
});

test('提示条：后端给了 hint / 要求配别名时显示，与工作台「工作区」区同一句话', async () => {
  assert.equal(workspaceTargetHint(null), null);
  assert.equal(workspaceTargetHint({ requiresAlias: false, hint: '' }), null);
  assert.equal(workspaceTargetHint({ requiresAlias: false, hint: '  要配别名  ' }), '要配别名');
  const fallback = workspaceTargetHint({ requiresAlias: true, hint: '' });
  assert.ok(fallback && fallback.includes('~/.ssh/config'), '只说「要配别名」时给默认句');

  const html = await render({ hint: '这台机器还没配 SSH 别名' });
  assert.ok(html.includes('data-ui="workspace-alias-hint"'));
  assert.ok(html.includes('这台机器还没配 SSH 别名'));
  const bare = await render({});
  assert.ok(!bare.includes('data-ui="workspace-alias-hint"'), '没提示时不占位置');
});

test('容器层逻辑：一次点击只发一次请求，且带分享时捕获的 envId', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const opened: string[] = [];
  const outcome = await openWorkspaceTarget(
    { botId: 'bot-a', path: PATH, envId: 'jp-arm' },
    {
      fetchTarget: async (query: Record<string, unknown>) => {
        calls.push(query);
        return { vscodeUri: 'vscode://vscode-remote/ssh-remote+jp-arm/srv/app', requiresAlias: false, hint: '' };
      },
      openUri: (uri: string) => {
        opened.push(uri);
        return true;
      },
    },
  );

  assert.equal(calls.length, 1, '一次点击只能有一次取数');
  assert.deepEqual(calls[0], { botId: 'bot-a', path: PATH, envId: 'jp-arm' }, 'envId 用分享时捕获的那个');
  assert.deepEqual(opened, ['vscode://vscode-remote/ssh-remote+jp-arm/srv/app'], '链接原样交给浏览器');
  assert.equal(outcome.state.status, 'idle');
  assert.equal(outcome.hint, undefined);
});

test('容器层逻辑：服务端失败 → 服务端原话；唤起失败 → 单独的提示，都不重试', async () => {
  let calls = 0;
  const serverError = await openWorkspaceTarget(
    { botId: 'bot-a', path: PATH, envId: 'local' },
    {
      fetchTarget: async () => {
        calls += 1;
        throw Object.assign(new Error('目录不存在：/srv/gone'), { status: 404, payload: { error: '目录不存在：/srv/gone' } });
      },
      openUri: () => true,
    },
  );
  assert.equal(calls, 1);
  assert.equal(serverError.state.status, 'error');
  assert.match(serverError.state.message ?? '', /目录不存在：\/srv\/gone/, '显示服务端原话');

  const launchFailed = await openWorkspaceTarget(
    { botId: 'bot-a', path: PATH, envId: 'local' },
    {
      fetchTarget: async () => ({ vscodeUri: 'vscode://file/x', requiresAlias: true, hint: '' }),
      openUri: () => false,
    },
  );
  assert.equal(launchFailed.state.status, 'error');
  assert.equal(launchFailed.state.message, WORKSPACE_LAUNCH_FAILED);
  assert.ok(launchFailed.hint && launchFailed.hint.includes('~/.ssh/config'), '唤起失败也要提示要配别名');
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

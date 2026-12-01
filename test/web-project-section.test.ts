/**
 * 工作台「工作区」区 + 命令面板「在 VS Code 中打开当前工作区」。
 *
 * 这里只钉三件事：
 * 1. 「工作区」区四种形态的**用户可见文案**（就绪两个按钮 / 路径 / 环境徽标 / 别名提示 / 错误重试 / 空态无按钮）；
 * 2. 判定逻辑是纯函数（`resolveProjectOpenMode` / `projectAliasHint` / `classifyProjectLoadError` / `projectEnvBadge`），
 *    不靠正则读 DOM 反推；
 * 3. 取数 URL 与跳转只走一个来源：`GET /api/editor/target` 的查询串编码、`openEditorUri` 只改 `location.href`。
 *
 * SSR（`renderToStaticMarkup`）不跑 effect，所以断言的是纯展示层 `ProjectSectionView`（容器 `ProjectSection`
 * 只额外断言两件事：没 Bot 直接空态、有 Bot 首屏是骨架）；容器内部的取数用注入的 `fetchTarget` 覆盖，不碰真后端。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';
import type { EditorOpenTarget } from '../web/src/types/index.js';

// 弹窗类组件（命令面板）的 Radix Portal 在 SSR 下要换成直通组件才能渲染出本体（见 helpers/web.ts）。
installSsrDialogPortal();

const {
  DEFAULT_ALIAS_HINT,
  MOBILE_COPY_HINT,
  PROJECT_UNSUPPORTED_TEXT,
  ProjectSection,
  ProjectSectionView,
  classifyProjectLoadError,
  createProjectLoadGuard,
  projectAliasHint,
  projectEnvBadge,
  resolveProjectOpenMode,
  runProjectLoad,
} = await importWeb<typeof import('../web/src/features/inspector/ProjectSection.js')>(
  'features/inspector/ProjectSection',
);

const {
  PROJECT_PATH_SOURCE_LABELS,
  VSCODE_OPEN_NOTICE_MS,
  classifyProjectLoadError: classifyFromApi,
  editorTargetPath,
  openEditorUri,
  projectPathSourceLabel,
  vscodeOpenFailureText,
  vscodeOpenSuccessText,
} = await importWeb<typeof import('../web/src/lib/api/editor.js')>('lib/api/editor');

const { CommandPalette } = await importWeb<typeof import('../web/src/shell/CommandPalette.js')>(
  'shell/CommandPalette',
);

function makeTarget(overrides: Partial<EditorOpenTarget> = {}): EditorOpenTarget {
  const base: EditorOpenTarget = {
    env: {
      id: 'env-prod',
      name: '生产机',
      isLocal: false,
      host: '192.168.9.123',
      port: 22,
      user: 'root',
      cwd: '/root',
    },
    path: '/mnt/www/pi-bot',
    pathSource: 'bot-home',
    sshTarget: 'root@192.168.9.123',
    vscodeUri: 'vscode://vscode-remote/ssh-remote+root@192.168.9.123/mnt/www/pi-bot',
    requiresAlias: false,
    hint: null,
  };
  return { ...base, ...overrides, env: { ...base.env, ...overrides.env } };
}

test('就绪态：两个按钮文案、路径（含 title）、环境名与远程徽标', async () => {
  const html = await renderUi(h(ProjectSectionView, { state: { status: 'ready', target: makeTarget() } }));

  assert.ok(html.includes('在 VS Code 中打开'), '主按钮文案');
  assert.ok(html.includes('复制链接'), '次按钮文案');
  assert.ok(html.includes('/mnt/www/pi-bot'), '路径');
  assert.ok(html.includes('title="/mnt/www/pi-bot"'), '完整路径挂在 title 上');
  assert.ok(html.includes('生产机'), '环境名在 subtitle 里');
  assert.ok(html.includes('远程'), '远程徽标');
  assert.ok(!html.includes('本机'), '远程机器不该出现「本机」');
  assert.ok(html.includes('data-inspector-section="project"'), '复用 InspectorSection 外壳（id=project）');
  assert.ok(html.includes('工作区'), '区块标题');
  assert.ok(!html.includes('>项目<'), '旧的「项目」标题不该再出现');
});

test('就绪态：本机环境显示「本机」徽标', async () => {
  const target = makeTarget({
    env: { id: 'local', name: '本机环境', isLocal: true },
    sshTarget: 'localhost',
    vscodeUri: 'vscode://vscode-remote/ssh-remote+localhost/mnt/www/pi-bot',
  });
  const html = await renderUi(h(ProjectSectionView, { state: { status: 'ready', target } }));
  assert.ok(html.includes('本机'), '本机徽标');
  assert.ok(!html.includes('远程</span>'), '本机不该再出远程徽标');
});

test('requiresAlias / hint：黄色提示条用后端原话，没 hint 时用默认句', async () => {
  const fromServer = makeTarget({ requiresAlias: true, hint: '请先在 ~/.ssh/config 里加 Host pi-bot' });
  const hintHtml = await renderUi(h(ProjectSectionView, { state: { status: 'ready', target: fromServer } }));
  assert.ok(hintHtml.includes('请先在 ~/.ssh/config 里加 Host pi-bot'), '后端 hint 原样显示');
  assert.ok(hintHtml.includes('data-ui="project-alias-hint"'), '提示条存在');

  const noHint = makeTarget({ requiresAlias: true, hint: null });
  const defaultHtml = await renderUi(h(ProjectSectionView, { state: { status: 'ready', target: noHint } }));
  assert.ok(defaultHtml.includes(DEFAULT_ALIAS_HINT), '没有 hint 时用默认句');

  const plain = makeTarget({ requiresAlias: false, hint: null });
  const plainHtml = await renderUi(h(ProjectSectionView, { state: { status: 'ready', target: plain } }));
  assert.ok(!plainHtml.includes('data-ui="project-alias-hint"'), '不需要别名时不出提示条');
});

test('错误态：显示原因 + 「重试」按钮（不带打开按钮）', async () => {
  const html = await renderUi(
    h(ProjectSectionView, { state: { status: 'error', message: '运行环境探测超时' }, onRetry: () => {} }),
  );
  assert.ok(html.includes('运行环境探测超时'), '服务端 / 网络给的原因原样显示');
  assert.ok(html.includes('重试'), '重试按钮');
  assert.ok(html.includes('role="alert"'), '错误行是 alert');
  assert.ok(!html.includes('在 VS Code 中打开'), '读失败时不给打开按钮');
});

test('空态：说清「当前没有可打开的工作区目录」+ 原因，且没有任何按钮', async () => {
  const html = await renderUi(
    h(ProjectSectionView, { state: { status: 'empty', message: '运行环境不存在或已停用' } }),
  );
  assert.ok(html.includes(PROJECT_UNSUPPORTED_TEXT), '空态抬头');
  assert.ok(html.includes('运行环境不存在或已停用'), '空态原因');
  assert.ok(!html.includes('在 VS Code 中打开'), '空态不给主按钮');
  assert.ok(!html.includes('复制链接'), '空态不给复制按钮');
  assert.ok(!html.includes('重试'), '空态没有重试（本来就没有）');
});

test('加载态：骨架 + aria-busy，不闪按钮', async () => {
  const html = await renderUi(h(ProjectSectionView, { state: { status: 'loading' } }));
  assert.ok(html.includes('data-ui="project-loading"'), '骨架');
  assert.ok(html.includes('aria-busy="true"'), '读屏能听出在加载');
  assert.ok(!html.includes('在 VS Code 中打开'), '加载中不给按钮');
});

test('移动端降级：主按钮变「复制链接」，并说明手机请复制到电脑打开', async () => {
  const html = await renderUi(
    h(ProjectSectionView, { state: { status: 'ready', target: makeTarget() }, copyOnly: true }),
  );
  assert.ok(html.includes('复制链接'), '只剩复制');
  assert.ok(!html.includes('在 VS Code 中打开'), '触摸 / 窄屏不给直接打开');
  assert.ok(html.includes(MOBILE_COPY_HINT), '说明为什么');
});

test('resolveProjectOpenMode：触摸或宽度 < 640 走复制，桌面直接打开', () => {
  assert.equal(resolveProjectOpenMode({ touch: true, width: 1440 }), 'copy');
  assert.equal(resolveProjectOpenMode({ touch: false, width: 639 }), 'copy');
  assert.equal(resolveProjectOpenMode({ touch: false, width: 640 }), 'open');
  assert.equal(resolveProjectOpenMode({ touch: false, width: 1920 }), 'open');
  assert.equal(resolveProjectOpenMode({}), 'open', 'SSR（没有 window）按桌面出');
});

test('projectEnvBadge 只看 env.isLocal；projectAliasHint 只在需要时给文案', () => {
  assert.equal(projectEnvBadge({ id: 'a', name: 'a', isLocal: true }), '本机');
  assert.equal(projectEnvBadge({ id: 'a', name: 'a', isLocal: false }), '远程');
  assert.equal(projectAliasHint(null), null);
  assert.equal(projectAliasHint(makeTarget()), null);
  assert.equal(projectAliasHint(makeTarget({ requiresAlias: true })), DEFAULT_ALIAS_HINT);
  assert.equal(projectAliasHint(makeTarget({ hint: '  用别名 pi-dev  ' })), '用别名 pi-dev');
});

test('classifyProjectLoadError：404 是空态，别的都要重试', () => {
  const notFound = Object.assign(new Error('Bot 不存在'), { status: 404 });
  assert.deepEqual(classifyProjectLoadError(notFound), { status: 'empty', message: 'Bot 不存在' });

  const serverError = Object.assign(new Error('HTTP 500'), { status: 500 });
  assert.deepEqual(classifyProjectLoadError(serverError), { status: 'error', message: 'HTTP 500' });

  assert.deepEqual(classifyProjectLoadError(new Error('Failed to fetch')), {
    status: 'error',
    message: 'Failed to fetch',
  });
  // `fetch` 连不上是 TypeError：不给用户看英文的 Failed to fetch。
  assert.deepEqual(classifyProjectLoadError(new TypeError('Failed to fetch')), {
    status: 'error',
    message: '连不上服务，请检查网络或服务是否在运行',
  });
  assert.deepEqual(classifyProjectLoadError(null), { status: 'error', message: '读取工作区目录失败' });
});

test('editorTargetPath：botId 必带，conversationId 有才带，都按 URL 编码', () => {
  assert.equal(editorTargetPath({ botId: 'bot-1' }), '/api/editor/target?botId=bot-1');
  assert.equal(
    editorTargetPath({ botId: 'bot 1', conversationId: 'c/2?' }),
    '/api/editor/target?botId=bot+1&conversationId=c%2F2%3F',
  );
  assert.equal(editorTargetPath({ botId: 'bot-1', conversationId: '   ' }), '/api/editor/target?botId=bot-1');
  assert.equal(editorTargetPath({ botId: 'bot-1', conversationId: null }), '/api/editor/target?botId=bot-1');
});

test('openEditorUri：只改 location.href，不开新窗口；SSR（没有 location）安静返回 false', () => {
  const location = { href: 'http://localhost/' };
  assert.equal(openEditorUri('vscode://vscode-remote/ssh-remote+root@host/mnt/x', location), true);
  assert.equal(location.href, 'vscode://vscode-remote/ssh-remote+root@host/mnt/x');
  assert.equal(openEditorUri('', location), false);
  assert.equal(openEditorUri('vscode://x'), false, '没有 location（服务端）时不跳也不抛');
});

test('openEditorUri：只认 vscode: 协议，别的 scheme 与相对路径一律不跳', () => {
  const location = { href: 'http://localhost/' };

  for (const uri of [
    'https://evil.example/x',
    'http://evil.example/x',
    'javascript:alert(1)',
    'file:///etc/passwd',
    '/mnt/www/pi-bot',
    'vscode-remote://ssh-remote+h/mnt/x',
    '   ',
  ]) {
    assert.equal(openEditorUri(uri, location), false, `不得跳转：${uri}`);
    assert.equal(location.href, 'http://localhost/', `location.href 未被改写：${uri}`);
  }

  // 大小写与首尾空白不改变判定（后端给的就是小写，但守卫不该靠它）。
  assert.equal(openEditorUri('  VSCODE://vscode-remote/ssh-remote+h/mnt/x  ', location), true);
  assert.equal(location.href, '  VSCODE://vscode-remote/ssh-remote+h/mnt/x  ');
});

test('pathSource 到用户眼前：两种来源各一句人话，且与命令面板提示同源', async () => {
  const cases = [
    { source: 'bot-home' as const, label: 'Bot 私有工作区' },
    { source: 'env-cwd' as const, label: '运行环境默认目录' },
  ];

  for (const { source, label } of cases) {
    const html = await renderUi(
      h(ProjectSectionView, { state: { status: 'ready', target: makeTarget({ pathSource: source }) } }),
    );
    assert.ok(html.includes('data-ui="project-path-source"'), `来源行在：${source}`);
    assert.ok(html.includes(label), `来源文案：${source} → ${label}`);
    assert.equal(projectPathSourceLabel(source), label, `纯函数同源：${source}`);
  }

  assert.equal(PROJECT_PATH_SOURCE_LABELS['bot-home'], 'Bot 私有工作区');
  assert.equal('workspace' in PROJECT_PATH_SOURCE_LABELS, false, 'workspace 这个来源已下线');
  assert.ok(
    !String(PROJECT_PATH_SOURCE_LABELS['bot-home']).includes('未挂载'),
    '不再说「未挂载工作目录」：本机本来就只有私有工作区',
  );
  assert.equal(projectPathSourceLabel(null), '', '缺来源时不显示这一行');
  assert.equal(
    vscodeOpenSuccessText('bot-home'),
    '已在 VS Code 中打开：Bot 私有工作区',
    '命令面板成功提示带上来源',
  );

  // 加载态 / 空态 / 错误态都没有路径，也就没有来源行。
  const loading = await renderUi(h(ProjectSectionView, { state: { status: 'loading' } }));
  assert.ok(!loading.includes('data-ui="project-path-source"'), '加载中不显示来源');
});

test('P2-6：同一个 404，工作台空态与命令面板提示说同一句话', () => {
  const notFound = Object.assign(new Error('Bot 不存在'), { status: 404 });

  // 同一个判定函数：`ProjectSection` 里 re-export 的就是 `lib/api/editor.ts` 那一份。
  assert.equal(classifyProjectLoadError, classifyFromApi, '判定只有一份');
  assert.deepEqual(classifyProjectLoadError(notFound), classifyFromApi(notFound));

  assert.equal(
    vscodeOpenFailureText(notFound),
    `${PROJECT_UNSUPPORTED_TEXT}：Bot 不存在`,
    '命令面板 404 用空态抬头 + 服务端原话',
  );

  const serverError = Object.assign(new Error('HTTP 500'), { status: 500 });
  assert.equal(vscodeOpenFailureText(serverError), '无法在 VS Code 中打开工作区：HTTP 500');
  assert.equal(
    vscodeOpenFailureText(new TypeError('Failed to fetch')),
    '无法在 VS Code 中打开工作区：连不上服务，请检查网络或服务是否在运行',
  );

  assert.deepEqual(VSCODE_OPEN_NOTICE_MS, { error: 6000, info: 1500 }, '失败 6s、成功 1.5s');
});

test('P2-12 重试并发：连点两次时先发的响应不覆盖后发的；abort 过的不写 UI', async () => {
  const guard = createProjectLoadGuard();
  const states: Array<{ status: string; path?: string }> = [];
  const pending: Array<(target: EditorOpenTarget) => void> = [];
  const fetchTarget = () =>
    new Promise<EditorOpenTarget>((resolve) => {
      pending.push(resolve);
    });
  const onState = (next: { status: string; target?: EditorOpenTarget }) =>
    states.push({ status: next.status, path: next.target?.path });

  const sequence = () => states.map((entry) => `${entry.status}:${entry.path ?? ''}`);

  const first = runProjectLoad({ botId: 'bot-1', fetchTarget, guard, onState });
  const second = runProjectLoad({ botId: 'bot-1', fetchTarget, guard, keepState: true, onState });
  assert.equal(pending.length, 2, '点两次就两次请求（不多不少）');

  // 后发的先回来：只有它算数。
  pending[1](makeTarget({ path: '/mnt/www/new' }));
  await second;
  // 先发的晚回来：不得覆盖后发的结果。
  pending[0](makeTarget({ path: '/mnt/www/old' }));
  await first;

  assert.deepEqual(sequence(), ['loading:', 'ready:/mnt/www/new'], '只有后发的那一次能写 UI');

  // abort 过的请求即使回来也不写 UI（卸载 / 切 Bot）。
  const abortedStates: string[] = [];
  const controller = new AbortController();
  const slow = new Promise<EditorOpenTarget>((resolve) => pending.push(resolve));
  const third = runProjectLoad({
    botId: 'bot-1',
    signal: controller.signal,
    fetchTarget: () => slow,
    guard,
    onState: (next) => abortedStates.push(next.status),
  });
  controller.abort();
  pending[pending.length - 1](makeTarget({ path: '/mnt/www/aborted' }));
  await third;
  assert.deepEqual(abortedStates, ['loading'], 'abort 后只有那条 loading，没有 ready');
});

test('P2-12 重试按钮：pending 期间禁用（文案「重试中…」），空闲时可用', async () => {
  /** 取出重试按钮那一个开标签（属性里有 disabled / aria-busy 时断言它）。 */
  const retryTag = (html: string): string => {
    const marker = html.indexOf('data-ui="project-retry"');
    assert.ok(marker > 0, '错误卡片上有重试按钮');
    return html.slice(html.lastIndexOf('<button', marker), html.indexOf('>', marker) + 1);
  };

  const idle = await renderUi(
    h(ProjectSectionView, { state: { status: 'error', message: '读取工作区目录失败' }, onRetry: () => {} }),
  );
  assert.ok(!retryTag(idle).includes(' disabled=""'), '空闲时可点（没有 disabled 属性）');
  assert.ok(!retryTag(idle).includes('aria-busy'), '空闲时不是 busy');
  assert.ok(!idle.includes('重试中…'), '空闲时不显示 pending 文案');

  const pendingHtml = await renderUi(
    h(ProjectSectionView, {
      state: { status: 'error', message: '读取工作区目录失败' },
      retrying: true,
      onRetry: () => {},
    }),
  );
  const pendingTag = retryTag(pendingHtml);
  assert.ok(pendingTag.includes(' disabled=""'), 'pending 期间禁用，避免连点打多次');
  assert.ok(pendingTag.includes('aria-busy="true"'), '读屏能听出在重试');
  assert.ok(pendingHtml.includes('重试中…'), 'pending 文案');
});

test('容器：没有 Bot 直接空态（不请求），有 Bot 首屏是骨架', async () => {
  let calls = 0;
  const fetchTarget = async () => {
    calls += 1;
    return makeTarget();
  };

  const noBot = await renderUi(h(ProjectSection, { botId: null, fetchTarget }));
  assert.ok(noBot.includes(PROJECT_UNSUPPORTED_TEXT), '没 Bot 时说明没有可打开目录');
  assert.ok(noBot.includes('还没有选中智能体'), '原因');
  assert.ok(!noBot.includes('在 VS Code 中打开'), '没 Bot 不给按钮');

  const loading = await renderUi(h(ProjectSection, { botId: 'bot-1', fetchTarget }));
  assert.ok(loading.includes('data-ui="project-loading"'), '有 Bot 时先出骨架（SSR 不跑 effect）');
  // SSR 不跑 effect，所以这里一次都没取；真实浏览器里由 effect 发一次。
  assert.equal(calls, 0);
});

test('命令面板：有 Bot 且接了回调才出现「在 VS Code 中打开当前工作区」', async () => {
  const base = {
    open: true,
    onOpenChange: () => {},
    bots: [],
    onSelectBot: () => {},
    onOpenSettings: () => {},
  };

  const withEntry = await renderUi(
    h(CommandPalette, { ...base, activeBotId: 'bot-1', onOpenInVscode: () => {} }),
  );
  assert.ok(withEntry.includes('在 VS Code 中打开当前工作区'), '快捷操作里有这一条');
  assert.ok(withEntry.includes('Remote-SSH'), '描述说明了是 Remote-SSH');
  // keywords 只参与搜索过滤，不进 DOM —— 对源码断言（搜得到才算入口有用）。
  assert.ok(
    readWebSource('shell/CommandPalette.tsx').includes(
      'vscode code 编辑器 打开工作区 当前目录 remote ssh',
    ),
    '关键词能被搜到',
  );

  const withoutBot = await renderUi(
    h(CommandPalette, { ...base, activeBotId: null, onOpenInVscode: () => {} }),
  );
  assert.ok(!withoutBot.includes('在 VS Code 中打开当前工作区'), '没选中 Bot 时不显示');

  const withoutCallback = await renderUi(h(CommandPalette, { ...base, activeBotId: 'bot-1' }));
  assert.ok(!withoutCallback.includes('在 VS Code 中打开当前工作区'), '没接回调时不显示');
});

test('接线：RightTaskPanel 把「工作区」挂在整栈最后；App 把打开回调传给命令面板', () => {
  const panel = readWebSource('features/board/RightTaskPanel.tsx');
  assert.ok(panel.includes("from '../inspector/ProjectSection'"), 'RightTaskPanel 引入工作区区');
  // 工作区是整栈最后一块：排在「历史话题」（TopicsSection）之后，源码里后面再没有别的 section。
  assert.ok(panel.indexOf('<ProjectSection') > panel.indexOf('<TopicsSection'), '排历史话题之后');
  assert.ok(
    panel.indexOf('<ProjectSection') > panel.indexOf('<CapabilitiesSection'),
    '也排在「记忆与能力」之后',
  );
  assert.equal(
    panel.slice(panel.indexOf('</div>', panel.indexOf('<ProjectSection'))).includes('<Section'),
    false,
    '工作区之后不该再有别的区块',
  );
  // 目录只受「默认运行环境」影响（本机固定是 Bot 私有工作区），兼容旧值不再参与 refetchKey。
  assert.ok(
    panel.includes('refetchKey={activeBot?.defaultEnv ?? \'\'}'),
    'refetchKey 只跟 defaultEnv',
  );
  assert.ok(!panel.includes('activeBot?.workspace'), 'refetchKey 不再依赖 workspace');

  const app = readWebSource('app/App.tsx');
  assert.match(app, /onOpenInVscode=\{handleOpenInVscode\}/);
  assert.match(app, /fetchEditorTarget\(\{ botId/);
  assert.match(app, /openEditorUri\(target\.vscodeUri\)/);
  // P2-8：成功也出一次提示（含来源），失败仍是红条；时长由共用常量定。
  assert.ok(app.includes('vscodeOpenSuccessText(target.pathSource)'), '成功提示带来源');
  assert.ok(app.includes('vscodeOpenFailureText(error)'), '失败文案与空态同源');
  assert.ok(app.includes('VSCODE_OPEN_NOTICE_MS[vscodeOpenNotice.tone]'), '时长按 tone 取');
  assert.ok(!app.includes('window.alert('), '不弹浏览器原生弹窗');
  // P2-10：安全区 + 层级低于命令面板 / 弹窗（z-50）。
  assert.ok(app.includes('bottom-[calc(1rem+env(safe-area-inset-bottom,0px))]'), '底部避开安全区');
  assert.ok(app.includes('z-40'), '提示层级是 z-40');
  assert.ok(!app.includes('z-[60]'), '不再是 z-[60]（会盖住命令面板）');
  assert.ok(app.includes("data-tone={vscodeOpenNotice.tone}"), 'tone 落到 DOM，供样式区分');

  const commandPalette = readWebSource('shell/CommandPalette.tsx');
  assert.ok(!commandPalette.includes('window.open('), '命令面板只给回调，不自己拼跳转');
  const project = readWebSource('features/inspector/ProjectSection.tsx');
  assert.ok(!project.includes('window.open('), '项目区不开新窗口');
  assert.ok(!project.includes('target="_blank"'), '不用 _blank');
  assert.ok(!project.includes('<iframe'), '不进 iframe');
});

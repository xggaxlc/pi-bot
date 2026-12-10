/**
 * 「在工作台一键用 VS Code 打开工作区」的**前端接线**回归。
 *
 * 与 `test/web-project-section.test.ts` 的分工：那边钉「用户看到什么文案 / 判定函数算什么」（纯展示层 + 纯函数），
 * 这里钉「这块东西有没有真的接到页面上」—— 挂在哪、排在谁后面、守卫条件是什么、失败提示在哪、入口是不是只有一个。
 *
 * 两层判据（都不靠正则切字符串猜结构）：
 * 1. **AST**（`test/helpers/web-ast.ts`）：`RightTaskPanel` 里 `ProjectSection` 与 `CapabilitiesSection` /
 *    `TopicsSection` 是同一个父元素下的兄弟、**排在整栈最后**、无挂载条件；命令面板那一条 `push` 在
 *    `if (onOpenInVscode && activeBotId)` 里且 `onOpenInVscode` 进了 `useMemo` 依赖；`App` 里
 *    `onOpenInVscode={handleOpenInVscode}`、失败提示 `role="alert"`、6s 自灭带 `clearTimeout`。
 * 2. **SSR**（`renderToStaticMarkup`）：`RightTaskPanel` 真渲染出来的 `data-inspector-section` 里 `project`
 *    是最后一个（历史话题 / 记忆与能力都在它前面），且传了 Bot 时「工作区」区是加载骨架（证明 `botId`
 *    真的传进去了，不是永远空态）；没传 Bot 时是空态 + 原因。
 *
 * 为什么不点按钮：仓库没有 jsdom，`renderToStaticMarkup` 不跑 effect、不派发点击（见 `test/helpers/web.ts`）。
 * 点击 → 1.5s 反馈 → 剪贴板这条链路由真浏览器验收（`scratch/vscode-open-tester/ui-acceptance.mjs`）覆盖，
 * 这里只钉「点了会走哪个函数」（AST：`handleOpen` 只调 `openEditorUri`，不重新取数）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';
import type { AstNode } from './helpers/web-ast.js';
import {
  calleePath,
  findCalls,
  findAll,
  findFirst,
  findMounts,
  jsxAttrText,
  jsxTagOf,
  listWebSources,
  textOf,
  unwrap,
  webAst,
} from './helpers/web-ast.js';

installSsrDialogPortal();

const PANEL = 'features/board/RightTaskPanel.tsx';
const PALETTE = 'shell/CommandPalette.tsx';
const APP = 'app/App.tsx';
const SECTION = 'features/inspector/ProjectSection.tsx';
/** 聊天里的工作区卡片（V-1）：第三个合法「打开」入口，打开的是某条消息提到的那个目录。 */
const CARD = 'features/chat/WorkspaceCard.tsx';

const { LAUNCH_FEEDBACK_MS, ProjectSectionView } = await importWeb<
  typeof import('../web/src/features/inspector/ProjectSection.js')
>('features/inspector/ProjectSection');
const { RightTaskPanel } = await importWeb<typeof import('../web/src/features/board/RightTaskPanel.js')>(
  'features/board/RightTaskPanel',
);
const { CommandPalette } = await importWeb<typeof import('../web/src/shell/CommandPalette.js')>(
  'shell/CommandPalette',
);
const { PROJECT_PATH_SOURCE_LABELS, VSCODE_OPEN_NOTICE_MS, vscodeOpenFailureText, vscodeOpenSuccessText } =
  await importWeb<typeof import('../web/src/lib/api/editor.js')>('lib/api/editor');

function programOf(relPath: string): unknown {
  return webAst(relPath).program;
}

/** 一个够 `RightTaskPanel` 渲染的最小 Bot（ssr 里只用到 id / name / avatar）。 */
const BOT = {
  id: 'bot-a',
  name: '测试 Bot',
  title: '测试',
  avatar: { color: '#123456', initials: 'T' },
} as unknown as Parameters<typeof RightTaskPanel>[0]['allBots'][number];

function renderPanel(activeBot: typeof BOT | null): Promise<string> {
  return renderUi(
    h(RightTaskPanel, {
      open: true,
      onClose: () => {},
      tasks: [],
      allBots: activeBot ? [activeBot] : [],
      activeBot,
    } as Parameters<typeof RightTaskPanel>[0]),
  );
}

/** 单面板里各个 `InspectorSection` 出现的顺序（`data-inspector-section="<id>"` 的偏移）。 */
function sectionOffsets(html: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const match of html.matchAll(/data-inspector-section="([^"]+)"/g)) {
    if (match.index !== undefined && match[1] !== undefined) out.set(match[1], match.index);
  }
  return out;
}

test('RightTaskPanel：工作区是整栈最后一块的无条件兄弟块（AST）', () => {
  const mounts = findMounts(
    PANEL,
    ['RuntimeSection', 'ProjectSection', 'CapabilitiesSection', 'TopicsSection'],
    { withAncestors: true },
  );
  const byTag = (tag: string) => mounts.filter((mount) => mount.tag === tag);

  assert.equal(byTag('ProjectSection').length, 1, '单面板里「工作区」区只挂一次（不重复入口）');
  const [project] = byTag('ProjectSection');
  const [runtime] = byTag('RuntimeSection');
  const [capabilities] = byTag('CapabilitiesSection');
  const [topics] = byTag('TopicsSection');
  assert.ok(runtime && project && capabilities && topics, '四个块都必须在源码里出现');
  assert.equal(project.unconditional, true, '「工作区」区不挂在任何条件里（折叠由 InspectorSection 自己管）');
  assert.equal(project.node?.type, 'JSXElement');

  // 同一个父元素下的兄弟：换到别处（比如塞进某个 section 内部）就不成立。
  const parentOf = (node: AstNode | undefined): number | undefined => node?.start;
  // 历史话题挂在 `{topicsPanel && …}` 里，祖先不是 Stack 的 div，所以只比顺序、不比父节点。
  for (const [label, other] of [
    ['运行状态', runtime],
    ['记忆与能力', capabilities],
  ] as const) {
    assert.equal(
      parentOf(project.ancestors?.[0]),
      parentOf(other.ancestors?.[0]),
      `「工作区」和「${label}」必须是同一个父元素下的兄弟`,
    );
  }

  const startOf = (tag: string) => byTag(tag)[0]!.node!.start;
  assert.ok(startOf('RuntimeSection') < startOf('ProjectSection'), '工作区排「运行状态」之后');
  assert.ok(startOf('CapabilitiesSection') < startOf('ProjectSection'), '工作区排「记忆与能力」之后');
  assert.ok(startOf('TopicsSection') < startOf('ProjectSection'), '工作区排「历史话题」之后（整栈最后）');
  assert.ok(
    !mounts.some((mount) => mount.node.start > project.node!.start && mount.tag !== 'ProjectSection'),
    '工作区之后不该再有别的工作台区块',
  );

  // props 接线：路径与环境的唯一来源是后端，前端只传「哪个 Bot、哪个会话」。
  assert.equal(jsxAttrText(PANEL, project.node, 'botId'), 'activeBot?.id ?? null');
  assert.equal(
    jsxAttrText(PANEL, project.node, 'conversationId'),
    'conversationId || liveState?.conversationId || null',
    '会话 id 的三级回退（props → liveState → null）',
  );
});

test('RightTaskPanel SSR：工作区是最后一个 data-inspector-section（不只是源码顺序）', async () => {
  const html = await renderPanel(BOT);
  const offsets = sectionOffsets(html);

  const project = offsets.get('project');
  assert.ok(project !== undefined, '「工作区」区必须在 SSR 里渲染出来');
  for (const [id, offset] of offsets) {
    if (id === 'project') continue;
    assert.ok(offset < project, `「${id}」区必须画在工作区之前`);
  }
  const lastSection = [...offsets.entries()].sort((a, b) => b[1] - a[1])[0];
  assert.equal(lastSection?.[0], 'project', '整栈最后一块是工作区');

  // 传了 Bot ⇒ 首屏是加载骨架（SSR 不跑 effect）：证明 botId 真的到了组件里，不是永远空态。
  assert.match(html, /data-ui="project-loading"/);
  assert.doesNotMatch(html, /data-ui="project-empty"/);
});

test('RightTaskPanel SSR：没选中 Bot 时是空态 + 原因，不出骨架也不出按钮', async () => {
  const html = await renderPanel(null);
  assert.match(html, /data-ui="project-empty"/);
  assert.match(html, /当前没有可打开的工作区目录/);
  assert.match(html, /还没有选中智能体/);
  assert.doesNotMatch(html, /data-ui="project-loading"/);
  assert.doesNotMatch(html, /在 VS Code 中打开/);
});

test('命令面板：这一条只在「接了回调 + 选中 Bot」同时成立时入列（AST 读守卫与字段）', () => {
  const program = programOf(PALETTE);
  const guards = findAll(program, 'IfStatement', (node) => textOf(PALETTE, node).includes("'action:open-in-vscode'"));
  assert.equal(guards.length, 1, '命令面板里只有一处 push 这一条');
  const [guard] = guards;

  assert.equal(
    textOf(PALETTE, guard!.test).replace(/\s+/g, ' ').trim(),
    'onOpenInVscode && activeBotId',
    '守卫：没接回调或没选中 Bot 时这一条不出现',
  );

  const itemText = textOf(PALETTE, guard!.consequent);
  assert.match(itemText, /id: 'action:open-in-vscode'/);
  assert.match(itemText, /section: 'actions'/);
  assert.ok(
    /label:\s*'在 VS Code 中打开当前工作区'/.test(itemText) || /label:\s*t\('palette\.vscode\.label'\)/.test(itemText),
    '命令面板条目标题应为在 VS Code 中打开当前工作区（或走 i18n key）',
  );
  const zhShell = readWebSource('lib/i18n/locales/zh-Hans/shell.ts');
  assert.ok(
    /Remote-SSH/.test(itemText) || (/description:\s*t\('palette\.vscode\.desc'\)/.test(itemText) && /Remote-SSH/.test(zhShell)),
    '描述里说清是 Remote-SSH（不是本机编辑器）',
  );
  // 关键词决定「搜 VS Code 能不能搜到」：这一条只能靠 keywords 命中。
  for (const word of ['vscode', 'code', '编辑器', '打开工作区', 'remote ssh']) {
    assert.ok(itemText.toLowerCase().includes(word), `关键词缺 ${word}`);
  }
  assert.match(itemText, /onExecute: \(\) => closeAndRun\(onOpenInVscode\)/, '执行时先关面板再跑回调');

  // 依赖数组漏了 onOpenInVscode ⇒ 打开一次之后这一条永远拿不到最新回调（stale closure）。
  const itemsMemo = findFirst(
    program,
    'CallExpression',
    (node) => calleePath(node) === 'useMemo' && textOf(PALETTE, node).includes('action:open-in-vscode'),
  );
  assert.ok(itemsMemo, '这一条应当在生成列表的 useMemo 里');
  const deps = unwrap(itemsMemo!.arguments?.[1]);
  assert.equal(deps?.type, 'ArrayExpression');
  const depNames = (deps?.elements ?? []).map((element) => textOf(PALETTE, unwrap(element)));
  assert.ok(depNames.includes('onOpenInVscode'), '依赖数组必须含 onOpenInVscode');
  assert.ok(depNames.includes('activeBotId'), '依赖数组必须含 activeBotId');
});

test('命令面板 SSR：这一条落在「快捷操作」分组里，标题与描述都画得出来', async () => {
  const html = await renderUi(
    h(CommandPalette, {
      open: true,
      onOpenChange: () => {},
      bots: [],
      onSelectBot: () => {},
      onOpenSettings: () => {},
      activeBotId: 'bot-a',
      onOpenInVscode: () => {},
    }),
  );
  const groupLabel = html.indexOf('快捷操作');
  const label = html.indexOf('在 VS Code 中打开当前工作区');
  assert.ok(groupLabel >= 0, '「快捷操作」分组标题');
  assert.ok(label >= 0, '命令面板条目');
  assert.ok(groupLabel < label, '这一条落在「快捷操作」分组下');
  assert.match(html, /用本机 VS Code（Remote-SSH）打开当前智能体的工作区目录/);
});

test('App：命令面板接上 handleOpenInVscode（AST 读 JSX 属性，不是靠正则碰运气）', () => {
  const program = programOf(APP);
  const palette = findFirst(program, 'JSXElement', (node) => jsxTagOf(node) === 'CommandPalette');
  assert.ok(palette, 'App 里应当挂命令面板');
  assert.equal(jsxAttrText(APP, palette, 'onOpenInVscode'), 'handleOpenInVscode');
});

test('App：handleOpenInVscode 先取后端算好的 uri 再交给浏览器；失败落到底部提示', () => {
  const program = programOf(APP);
  const declarator = findFirst(
    program,
    'VariableDeclarator',
    (node) => node.id?.name === 'handleOpenInVscode',
  );
  assert.ok(declarator, 'App 应当有 handleOpenInVscode');
  const init = unwrap(declarator!.init);
  assert.equal(calleePath(init), 'useCallback');
  const callback = unwrap(init?.arguments?.[0]);
  const body = textOf(APP, callback);

  assert.match(body, /if \(!botId\) return;/, '没选中 Bot 时一次请求都不发');
  assert.match(body, /conversationId: current\.threads\.conversationId/, '带上当前会话（决定跑在哪台机器）');
  assert.match(body, /openEditorUri\(target\.vscodeUri\)/, '链接只由后端给，前端不自己拼');
  // 成功与失败各一条：成功说目录来源（`pathSource`），失败用 `vscodeOpenFailureText`（404 与空态同一句话）。
  assert.match(body, /setVscodeOpenNotice\(\{/, '成功/失败都走同一条 notice');
  assert.match(body, /tone: opened \? 'info' : 'error'/, '跳转成功才算 info');
  assert.match(body, /vscodeOpenSuccessText\(target\.pathSource\)/, '成功文案带目录来源');
  assert.match(body, /setVscodeOpenNotice\(\{ tone: 'error', text: vscodeOpenFailureText\(error\) \}\)/, '失败文案走共用判定');
  assert.ok(
    /链接协议异常，已阻止跳转/.test(body) || /t\('app\.vscode\.blockedProtocol'\)/.test(body),
    '协议不对时不报「已打开」',
  );
  assert.doesNotMatch(body, /window\.open|alert\(/, '不开新标签、不弹浏览器原生弹窗');

  // 依赖数组空：store.get() 每次现读，闭包里没有会被写死的旧值。
  const deps = unwrap(init?.arguments?.[1]);
  assert.equal(deps?.type, 'ArrayExpression');
  assert.deepEqual(deps?.elements ?? [], [], 'useCallback 依赖为空（store.get() 现读）');
});

test('App：handleOpenInVscode 在手机 / 窄屏走复制分支，且排在 openEditorUri 之前', () => {
  const program = programOf(APP);
  const declarator = findFirst(program, 'VariableDeclarator', (node) => node.id?.name === 'handleOpenInVscode');
  assert.ok(declarator, 'App 应当有 handleOpenInVscode');
  const callback = unwrap(unwrap(declarator!.init)?.arguments?.[0]);
  const body = textOf(APP, callback);

  const modeAt = body.indexOf('resolveProjectOpenMode');
  const copyAt = body.indexOf('copyProjectLink');
  const openAt = body.indexOf('openEditorUri(target.vscodeUri)');

  assert.ok(modeAt >= 0, '命令面板也要按触摸 / 窄屏判定打开方式');
  assert.ok(copyAt >= 0, '复制分支要真的调 copyProjectLink');
  assert.ok(openAt >= 0, '桌面分支仍然直接交给浏览器');
  assert.ok(
    modeAt < openAt && copyAt < openAt,
    '复制分支必须在 openEditorUri 之前（否则手机上会先误跳、再报「已打开」）',
  );
});

test('App：底部提示是单容器 + tone（失败 alert 6s / 成功 status 1.5s），卸载时清定时器（AST）', () => {
  const program = programOf(APP);

  // 一个容器按 tone 切换 role / data-ui / 配色：不再有两条各自写一遍的提示。
  const notice = findFirst(
    program,
    'JSXElement',
    (node) => jsxAttrText(APP, node, 'data-tone') === 'vscodeOpenNotice.tone',
  );
  assert.ok(notice, '底部提示块必须在 App 里');
  const normal = (value: string | undefined) => (value ?? '').replace(/\s+/g, ' ').trim();
  assert.equal(normal(jsxAttrText(APP, notice, 'role')), "vscodeOpenNotice.tone === 'error' ? 'alert' : 'status'", '读屏：失败打扰、成功不打断');
  assert.equal(
    normal(jsxAttrText(APP, notice, 'data-ui')),
    "vscodeOpenNotice.tone === 'error' ? 'vscode-open-error' : 'vscode-open-info'",
    '按 tone 换 data-ui（验收/样式都用它）',
  );
  assert.ok(
    /关闭提示/.test(textOf(APP, notice)) || /t\('app\.notice\.close'\)/.test(textOf(APP, notice)),
    '可以提前手关',
  );

  const classes = normal(textOf(APP, notice));
  assert.match(classes, /bottom-\[calc\(1rem\+env\(safe-area-inset-bottom,0px\)\)\]/, '浮在 iPhone 手势条上方');
  assert.match(classes, /\bz-40\b/, '层级低于命令面板 / 弹窗（z-50）');

  // `{vscodeOpenNotice ? (<div …/>) : null}`：条件在 JSX 外面，按三元表达式找。
  const guards = findAll(
    program,
    'ConditionalExpression',
    (node) => textOf(APP, node).includes('data-tone={vscodeOpenNotice.tone}') && textOf(APP, node.test).trim() === 'vscodeOpenNotice',
  );
  assert.equal(guards.length, 1, '没有提示时什么都不渲染');

  // 自灭时长走常量表（失败 6s / 成功 1.5s），并且 cleanup 清掉它。
  const timers = findCalls(program, 'setTimeout').filter((call) => textOf(APP, call).includes('setVscodeOpenNotice(null)'));
  assert.equal(timers.length, 1, '自灭定时器只有一处');
  assert.match(textOf(APP, timers[0]), /VSCODE_OPEN_NOTICE_MS\[vscodeOpenNotice\.tone\]/, '按 tone 取时长，别再写死 6000');

  const effect = findAll(
    program,
    'CallExpression',
    (node) =>
      calleePath(node) === 'useEffect' &&
      textOf(APP, node).includes('setVscodeOpenNotice(null)') &&
      textOf(APP, node).includes('VSCODE_OPEN_NOTICE_MS'),
  );
  assert.equal(effect.length, 1, '自灭逻辑在一条 effect 里');
  assert.match(textOf(APP, effect[0]), /clearTimeout\(timer\)/, '卸载 / 换内容时要清定时器');
});

test('提示时长的唯一来源是 `VSCODE_OPEN_NOTICE_MS`：失败 6s、成功 1.5s（信息态不挡后续操作）', () => {
  assert.deepEqual({ ...VSCODE_OPEN_NOTICE_MS }, { error: 6000, info: 1500 });
  // 成功那句带目录来源；失败那句 404 与工作台空态同一句话（同一个 404 两处不许两种呈现）。
  assert.equal(vscodeOpenSuccessText('bot-home'), `已在 VS Code 中打开：${PROJECT_PATH_SOURCE_LABELS['bot-home']}`);
  assert.equal(vscodeOpenSuccessText(undefined), '已在 VS Code 中打开');
  const notFound = Object.assign(new Error('Bot 不存在'), { status: 404 });
  assert.match(vscodeOpenFailureText(notFound), /Bot 不存在/);
  assert.match(vscodeOpenFailureText(Object.assign(new Error('HTTP 500'), { status: 500 })), /^无法在 VS Code 中打开工作区：HTTP 500$/);
});

test('「目录来路」一行：bot-home / env-cwd 两种文案，排在路径之后', async () => {
  const make = (pathSource: 'bot-home' | 'env-cwd') => ({
    state: {
      status: 'ready' as const,
      target: {
        env: { id: 'e', name: 'dev', isLocal: pathSource !== 'env-cwd' },
        path: '/mnt/x',
        pathSource,
        sshTarget: 'root@dev',
        vscodeUri: 'vscode://vscode-remote/ssh-remote+root@dev/mnt/x',
      },
    },
  });

  const homeHtml = await renderUi(h(ProjectSectionView, make('bot-home')));
  assert.match(homeHtml, /data-ui="project-path-source"/);
  assert.ok(homeHtml.includes(PROJECT_PATH_SOURCE_LABELS['bot-home']), 'bot-home 文案');
  assert.ok(
    homeHtml.indexOf('data-ui="project-path"') < homeHtml.indexOf('data-ui="project-path-source"'),
    '来路一行在路径下面',
  );
  assert.equal(homeHtml.includes('data-ui="project-alias-hint"'), false, '别名提示条已删除');

  const envHtml = await renderUi(h(ProjectSectionView, make('env-cwd')));
  assert.ok(envHtml.includes(PROJECT_PATH_SOURCE_LABELS['env-cwd']), 'env-cwd 文案');
});

test('重试 pending 态：按钮禁用 + aria-busy +「重试中…」，容器连点只认最后一次', () => {
  // 纯展示：`retrying` 由容器传，SSR 直接喂。
  return (async () => {
    const html = await renderUi(
      h(ProjectSectionView, {
        state: { status: 'error', message: '连不上服务' },
        retrying: true,
        onRetry: () => {},
      }),
    );
    assert.match(html, /重试中…/, '按钮文案变成进行中');
    assert.match(html, /aria-busy="true"/, '读屏知道在重试');
    assert.match(html, /disabled/, '进行中不许再点（避免打两发）');

    // 容器：重试先 abort 上一发、`retrying=true`，并且只在「自己这一发还是最新的」时收尾。
    const program = programOf(SECTION);
    const handleRetry = findFirst(program, 'VariableDeclarator', (node) => node.id?.name === 'handleRetry');
    assert.ok(handleRetry, '容器里应当有 handleRetry');
    const body = textOf(SECTION, unwrap(unwrap(handleRetry!.init)?.arguments?.[0]));
    assert.match(body, /abortRef\.current\?\.abort\(\)/, '连点先作废上一发');
    assert.match(body, /setRetrying\(true\)/, '进 pending');
    assert.match(body, /if \(abortRef\.current === controller\) setRetrying\(false\)/, '只有最后一发能收尾');
  })();
});

test('ProjectSection 容器：只在「换 Bot / 换会话 / 点重试」时取数，点「打开」不重新请求', () => {
  const program = programOf(SECTION);
  const source = readWebSource(SECTION);

  // load 的依赖就是取数时机：botId / conversationId / fetchTarget（换 Bot、换会话才重新取）。
  const load = findFirst(program, 'VariableDeclarator', (node) => node.id?.name === 'load');
  assert.ok(load, '容器里应当有一个 load');
  const deps = unwrap(unwrap(load!.init)?.arguments?.[1]);
  assert.equal(deps?.type, 'ArrayExpression');
  assert.deepEqual((deps?.elements ?? []).map((element) => textOf(SECTION, unwrap(element))), [
    'botId',
    'conversationId',
    'fetchTarget',
  ]);

  // 挂载 effect 会把 signal 传进去，并在卸载时 abort（避免换 Bot 后被旧响应覆盖）。
  const mountEffect = findAll(
    program,
    'CallExpression',
    (node) => calleePath(node) === 'useEffect' && textOf(SECTION, node).includes('load(controller?.signal)'),
  );
  assert.equal(mountEffect.length, 1, '挂载时取一次');
  assert.match(textOf(SECTION, mountEffect[0]), /controller\?\.abort\(\)/, '卸载要 abort');

  // 点主按钮只唤起，不取数：handleOpen 的函数体里不许出现 fetchTarget。
  const handleOpen = findFirst(program, 'VariableDeclarator', (node) => node.id?.name === 'handleOpen');
  assert.ok(handleOpen, '容器里应当有 handleOpen');
  const openBody = textOf(SECTION, unwrap(unwrap(handleOpen!.init)?.arguments?.[0]));
  assert.doesNotMatch(openBody, /fetchEditorTarget|fetchTarget/, '点一次只唤起，不再打一次接口');
  assert.match(openBody, /openEditorUri\(state\.target\.vscodeUri\)/);
  assert.match(openBody, /\}, LAUNCH_FEEDBACK_MS\);/, '用同一个常量把「已尝试唤起…」收回去');
  assert.equal(LAUNCH_FEEDBACK_MS, 1500, '并且这个常量是 1.5s');
  // 定时器统一在 ref 里，卸载时清掉（否则换 Bot 后状态串台）。
  assert.match(source, /clearTimeout\(timersRef\.current\.launch\)/);
});

test('移动降级是容器的活：copyOnly 来自 useCopyOnlyMode（粗指针 / 窄屏 / resize 实时重算）', () => {
  const program = programOf(SECTION);

  // 容器：把 hook 的结果原样交给展示层；漏了这一步，手机上就还会出现「在 VS Code 中打开」。
  const declarator = findFirst(program, 'VariableDeclarator', (node) => node.id?.name === 'copyOnly');
  assert.ok(declarator, '容器里要有 copyOnly');
  assert.equal(calleePath(unwrap(declarator!.init)), 'useCopyOnlyMode');
  assert.equal(
    textOf(SECTION, unwrap(declarator!.init)?.arguments?.[0]).trim(),
    'forceCopyOnly',
    '测试注入的 forceCopyOnly 要能直接压过环境判定',
  );
  const view = findFirst(program, 'JSXElement', (node) => jsxTagOf(node) === 'ProjectSectionView');
  assert.ok(view, '容器要渲染 ProjectSectionView');
  assert.equal(jsxAttrText(SECTION, view, 'copyOnly'), 'copyOnly', '展示层必须收到 copyOnly');

  // hook 自己：粗指针或窄屏才算移动端，并且监听 resize（手机转向 / 拖动窗口都要跟着变）。
  const hook = findFirst(program, 'FunctionDeclaration', (node) => node.id?.name === 'useCopyOnlyMode');
  assert.ok(hook, '要有 useCopyOnlyMode');
  const hookText = textOf(SECTION, hook);
  assert.match(hookText, /resolveProjectOpenMode\(/, '判定走纯函数（可单测）');
  assert.match(hookText, /detectCoarsePointer\(\)/, '触摸设备按移动端出');
  assert.match(hookText, /readViewportWidth\(\)/, '窄屏按移动端出');
  assert.match(hookText, /addEventListener\('resize', sync\)/, '窗口尺寸变了要重算');
  assert.match(hookText, /removeEventListener\('resize', sync\)/, '卸载要摘监听');
  assert.match(hookText, /forced \|\|/, 'forceCopyOnly 优先');

  // 两个探测都先判空：SSR（没有 window）不能抛。
  const coarse = findFirst(program, 'FunctionDeclaration', (node) => node.id?.name === 'detectCoarsePointer');
  assert.ok(coarse, '要有 detectCoarsePointer');
  assert.match(textOf(SECTION, coarse), /typeof window === 'undefined'/, 'SSR 下不碰 window');
  assert.match(textOf(SECTION, coarse), /matchMedia\?\.\('\(pointer: coarse\)'\)/, '粗指针判定用 pointer: coarse');

  const width = findFirst(program, 'FunctionDeclaration', (node) => node.id?.name === 'readViewportWidth');
  assert.ok(width, '要有 readViewportWidth');
  assert.match(textOf(SECTION, width), /typeof window === 'undefined'/, 'SSR 下返回 undefined');
  assert.match(textOf(SECTION, width), /window\.innerWidth/, '用 innerWidth 而不是猜');
});

test('入口唯一：全 `web/src` 里只有一处挂 ProjectSection，「打开」文案只有三个来源（AST 只看真字符串）', () => {
  const mounts: string[] = [];
  for (const relPath of listWebSources()) {
    for (const mount of findMounts(relPath, 'ProjectSection')) mounts.push(`${relPath}:${mount.line}`);
  }
  assert.equal(mounts.length, 1, `全站只允许一处挂载，实际：${mounts.join(' / ')}`);
  assert.ok(mounts[0]?.startsWith(`${PANEL}:`), `挂载点应当在单面板里，实际：${mounts[0]}`);

  // 只统计**真的会显示出来的文本**（JSX 文本 / 字符串字面量 / i18n key）；注释与 JSDoc 不算入口。
  const ENTRY_TEXTS = new Set(['在 VS Code 中打开', '在 VS Code 中打开当前工作区']);
  const ENTRY_KEYS = new Map<string, string>([
    ['palette.vscode.label', '在 VS Code 中打开当前工作区'],
    ['chat.workspace.openInVscode', '在 VS Code 中打开'],
    ['ws.project.openVscode', '在 VS Code 中打开'],
  ]);
  const sites: string[] = [];
  for (const relPath of listWebSources()) {
    if (relPath.startsWith('lib/i18n/locales/')) continue;
    const { program } = webAst(relPath);
    for (const node of findAll(program, ['JSXText', 'Literal'])) {
      const value = typeof node.value === 'string' ? node.value.trim() : '';
      if (ENTRY_TEXTS.has(value)) sites.push(`${relPath} → ${value}`);
      else if (ENTRY_KEYS.has(value)) sites.push(`${relPath} → ${ENTRY_KEYS.get(value)}`);
    }
  }

  // V-1：聊天里的工作区卡片（`features/chat/WorkspaceCard.tsx`）是**第三个**合法入口 —— 它打开的是某条消息
  // 提到的那一个目录（可以在 Bot 私有目录之外 / 远程机器上），与工作台「当前工作区」不是同一件事。仍然只允许
  // 这三处：谁再写第四处，说明又有一个地方自己拼「打开 VS Code」了。
  assert.deepEqual(sites.sort(), [
    `${PALETTE} → 在 VS Code 中打开当前工作区`,
    `${SECTION} → 在 VS Code 中打开`,
    `${CARD} → 在 VS Code 中打开`,
  ].sort(), `「打开」入口只允许这三处，实际：${sites.join(' / ')}`);
});

test('展示层：SSR 只按 props 画，不读 window / 不自己拼 vscode://', async () => {
  const html = await renderUi(
    h(ProjectSectionView, {
      state: {
        status: 'ready',
        target: {
          env: { id: 'local', name: 'dev', isLocal: true },
          path: '/srv/www/pi-bot-dev',
          pathSource: 'bot-home',
          sshTarget: 'root@dev',
          vscodeUri: 'vscode://vscode-remote/ssh-remote+root@dev/srv/www/pi-bot-dev',
        },
      },
    }),
  );
  assert.match(html, /在 VS Code 中打开/);
  assert.match(html, /复制链接/);
  assert.match(html, /data-ui="project-path"/);

  const source = readWebSource(SECTION);
  assert.doesNotMatch(source, /window\.open\(/, '不开新标签（会留一张空白页）');
  assert.ok(!source.includes('target="_blank"'), '不用 _blank');
  assert.ok(!source.includes('<iframe'), '不进 iframe');
  assert.doesNotMatch(source, /['"]vscode:\/\//, 'URI 只有一个来源：后端（前端不拼协议串）');
});

test('命令面板：SSR 用不到的分支不会偷偷请求接口（组件不 import fetch 层）', () => {
  const source = readWebSource(PALETTE);
  assert.doesNotMatch(source, /fetchEditorTarget/, '命令面板只收回调，取数由 App 做（否则两处各取一次）');
  assert.doesNotMatch(source, /openEditorUri/, '命令面板不自己跳转');
});

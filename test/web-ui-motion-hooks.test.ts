import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import path from 'node:path';

import {
  h,
  importWeb,
  installSsrDialogPortal,
  readWebSource,
  renderUi,
  webRoot,
} from './helpers/web.js';

installSsrDialogPortal();

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { MessageBubbleRow } = await importWeb<{ MessageBubbleRow: any }>('features/chat/entry/MessageBubbleRow');
const { CollapsibleTextBubble } = await importWeb<{ CollapsibleTextBubble: any }>('features/chat/entry/CollapsibleTextBubble');
const { ProcessStepGroup } = await importWeb<{ ProcessStepGroup: any }>('features/chat/ProcessStepGroup');
const { ToolExecutionCard } = await importWeb<{ ToolExecutionCard: any }>('features/chat/ToolExecutionCard');
const { ToolInvocationPanel } = await importWeb<{ ToolInvocationPanel: any }>('features/chat/ToolInvocationPanel');
const { RightTaskPanel } = await importWeb<{ RightTaskPanel: any }>('features/board/RightTaskPanel');
const { SidebarBotRow } = await importWeb<{ SidebarBotRow: any }>('features/sidebar/SidebarBotRow');
const { SidebarGroupRow } = await importWeb<{ SidebarGroupRow: any }>('features/sidebar/SidebarGroupRow');
const { HandoffDelegatorMessage } = await importWeb<any>('features/chat/handoff/HandoffDelegatorMessage');
const { ChatMotionButton, ChatMotionBox, useSkinMotion } = await importWeb<any>('features/chat/motion/MotionPrimitives');

const BOT = { id: 'bot-ui', name: '动效 Bot', avatar: { color: '#123456', initials: 'M' } } as any;

function rowProps(over: Record<string, unknown> = {}) {
  return {
    entry: { id: 'm1', conversationId: 'c1', kind: 'app.chat', role: 'assistant', text: '你好', ts: Date.now() - 3600_000 },
    displayTs: Date.now() - 3600_000,
    activeBot: BOT,
    allBots: [BOT],
    showThinking: true,
    onSelectBot: () => {},
    ...over,
  };
}

test('助手行语义钩子与入场标记：历史不播动画，15 秒内实时消息才带 data-animate-enter', async () => {
  const historical = await renderUi(h(MessageBubbleRow, rowProps()));
  for (const hook of ['data-assistant-row=""', 'data-assistant-avatar=""', 'data-assistant-body=""', 'data-chat-entry="m1"']) {
    assert.ok(historical.includes(hook), `历史助手行缺少 ${hook}: ${historical}`);
  }
  assert.equal(historical.includes('data-animate-enter='), false, '历史消息不得触发入场动画');
  assert.ok(historical.includes('ml-9') === false, '非连续首行不挂 ml-9');

  const liveHtml = await renderUi(h(MessageBubbleRow, rowProps({ entry: { ...rowProps().entry, ts: Date.now() - 1000 } })));
  assert.ok(liveHtml.includes('data-animate-enter="true"'), '近 15 秒实时助手消息应带 data-animate-enter="true"');

  const continuation = await renderUi(
    h(MessageBubbleRow, rowProps({ hideHeader: true, entry: { ...rowProps().entry, ts: Date.now() } })),
  );
  assert.ok(continuation.includes('data-assistant-row=""'));
  assert.ok(continuation.includes('ml-9'), '连续消息行保留原生 ml-9（移动端由插件按 data 钩子覆写）');
  assert.equal(continuation.includes('data-assistant-avatar='), false, 'hideHeader 时不渲染头像');
  assert.equal(continuation.includes('data-animate-enter='), false, 'turn 连续行不重复播入场动画');
});

test('用户行 / 用户气泡 / 工具卡 / 工具面板 / 过程组 / 侧栏 / 检查器语义钩子', async () => {
  const userHtml = await renderUi(
    h(MessageBubbleRow, rowProps({ entry: { ...rowProps().entry, role: 'user', text: '帮我查一下', ts: Date.now() } })),
  );
  assert.ok(userHtml.includes('data-user-row=""'));
  assert.ok(userHtml.includes('data-user-bubble=""'));
  assert.ok(userHtml.includes('data-animate-enter="true"'));

  const directBubble = await renderUi(h(CollapsibleTextBubble, { text: 'hello', copyText: 'hello', animateEnter: false }));
  assert.ok(directBubble.includes('data-user-bubble=""'));
  assert.equal(directBubble.includes('data-animate-enter='), false);

  const card = await renderUi(h(ToolExecutionCard, { toolName: 'bash', text: 'ok', status: 'success' }));
  assert.ok(card.includes('data-tool-card=""/>') || card.includes('data-tool-card=""'));

  const panel = await renderUi(
    h(ToolInvocationPanel, { toolName: 'read', toolArgs: { path: '/tmp/a.ts', limit: 10 }, output: 'ok' }),
  );
  assert.ok(panel.includes('data-tool-panel=""'));
  assert.ok(panel.includes('data-tool-args-list=""'));

  const group = {
    id: 'pg1',
    items: [
      { key: 't1', kind: 'tool', entryId: 'e1', toolName: 'bash', toolArgs: { command: 'ls' }, text: 'a', status: 'done' },
      { key: 't2', kind: 'tool', entryId: 'e2', toolName: 'read', toolArgs: { path: 'a.ts' }, text: 'b', status: 'done' },
    ],
    toolCount: 2,
    failedCount: 0,
    toolLabels: ['bash', 'read'],
    startSeq: 1,
    endSeq: 2,
  } as any;
  const groupClosed = await renderUi(h(ProcessStepGroup, { group, defaultOpen: false }));
  assert.ok(groupClosed.includes('data-process-group=""'));
  assert.ok(groupClosed.includes('data-process-header=""'));
  assert.ok(groupClosed.includes('aria-expanded="false"'));

  const groupOpen = await renderUi(h(ProcessStepGroup, { group, defaultOpen: true }));
  assert.ok(groupOpen.includes('data-process-track=""'));
  assert.ok(groupOpen.includes('data-tool-step-row=""'));
  assert.ok(groupOpen.includes('data-tool-step-toggle=""'));
  // 竖线 1px（圆心 0.5）；轨道 pl-3 + 行 pl-3 后定位原点在 1+12+12=25px。圆点须奇数宽、整数偏移且圆心同在 0.5。
  const dot = groupOpen.match(/left-\[(-?[\d.]+)px\][^"]*w-\[(\d+)px\]/);
  assert.ok(dot, '步骤圆点用显式像素定位');
  assert.equal(25 + Number(dot[1]) + Number(dot[2]) / 2, 0.5, '圆点圆心压在竖线中线上');

  const botRow = await renderUi(
    h(SidebarBotRow, {
      bot: { ...BOT, pinned: false, group: null, createdAt: 1, updatedAt: 1 },
      isActive: true,
      running: false,
      unread: 0,
      pendingApprovalsCount: 0,
      botSchedules: [],
      onSelect: () => {},
      menuContent: null,
    }),
  );
  assert.ok(botRow.includes('data-bot-item="bot-ui"'));
  assert.ok(botRow.includes('data-active="true"'));

  const groupRow = await renderUi(
    h(SidebarGroupRow, {
      group: { id: 'g1', name: '工作', pinned: false, createdAt: 1, updatedAt: 1 },
      isCollapsed: false,
      groupUnread: 0,
      botCount: 1,
      onToggleCollapse: () => {},
      onTogglePin: () => {},
      children: h('div', null, 'child'),
    }),
  );
  assert.ok(groupRow.includes('data-group-root=""'), `分组根钩子缺失: ${groupRow.slice(0, 300)}`);
  assert.ok(groupRow.includes('data-group-collapse=""'));
  assert.ok(groupRow.includes('data-group-header="g1"'));

  const handoffHtml = await renderUi(
    h(HandoffDelegatorMessage, { text: '请执行方案 A', allBots: [BOT], delegatorName: '平台维护' }),
  );
  assert.ok(handoffHtml.includes('data-handoff-bubble=""'));
  assert.ok(handoffHtml.includes('data-handoff-delegator="opener"'));

  const inspector = await renderUi(
    h(RightTaskPanel, { open: true, onClose: () => {}, tasks: [], allBots: [BOT], activeBot: BOT }),
  );
  assert.ok(inspector.includes('data-inspector-panel=""'));
  assert.ok(inspector.includes('--inspector-w'));
  assert.ok(inspector.includes('data-inspector-panel=""') && inspector.indexOf('data-inspector-panel=""') < inspector.indexOf('<aside') + 200);
});

test('chat-motion.css 三档契约与 usePresence 退场卸载时长严格对齐', () => {
  const css = readWebSource('styles/chat-motion.css');
  assert.ok(css.includes("@keyframes pb-row-in"));
  assert.ok(css.includes("@keyframes pb-bubble-in"));
  assert.ok(css.includes("@keyframes pb-fade-only"));

  const fadeOnly = css.match(/@keyframes pb-fade-only\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.ok(fadeOnly.includes('opacity: 0') && fadeOnly.includes('opacity: 1'));
  assert.equal(fadeOnly.includes('transform'), false, 'pb-fade-only 不得含 transform');

  const cssRules = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/animation[^;{}]*\bforwards\b/.test(cssRules), false, '严禁 forwards 残留 transform');
  assert.equal(/animation[^;{}]*\bboth\b/.test(cssRules), false, '严禁 both 填充');

  assert.ok(css.includes("html[data-skin-motion='calm']"));
  assert.ok(css.includes("html[data-skin-motion='off']"));
  assert.ok(css.includes("animation-duration: 60ms !important"));
  const offBlock = cssRules.split('\n').filter((line) => line.includes("data-skin-motion='off'")).join('\n');
  assert.equal(cssRules.includes("html[data-skin-motion='off'] *,"), false, 'off 档严禁使用 * 通配符压全局动画时长');
  assert.equal(cssRules.includes("html[data-skin-motion='off'] * "), false, 'off 档严禁使用 * 通配符');
  assert.equal(offBlock.includes('animate-spin'), false, 'off 档不得匹配 animate-spin');
  assert.equal(offBlock.includes('animate-pulse'), false, 'off 档不得匹配 animate-pulse');
  assert.equal(offBlock.includes('animate-ping'), false, 'off 档不得匹配 animate-ping');
  assert.ok(cssRules.includes("[class*='animate-sheet-']") && cssRules.includes("[class*='animate-dialog-']"), 'off 档仍需覆盖带 variant 前缀的弹窗/抽屉类');
  assert.ok(css.includes('prefers-reduced-motion: reduce'));

  // 退场时长必须严格小于对应 usePresence 窗口：DialogShell 260ms / Sheet 260ms / 宿主层 280ms
  assert.match(css, /--pb-dur-dialog-out:\s*180ms/);
  assert.match(css, /--pb-dur-sheet-bottom-out:\s*240ms/);
  assert.match(css, /--pb-dur-sheet-side-out:\s*240ms/);
  assert.ok(css.includes("html:not([data-skin-motion='off']):not([data-skin-motion='calm'])"));
  assert.ok(css.includes('--pb-anim-dialog-in: pb-fade-only'));
  assert.ok(css.includes('--pb-anim-sheet-bottom-in: pb-fade-only'));
  assert.ok(css.includes("html:not([data-skin-motion='off']) {"));

  const mainTs = readWebSource('main.tsx');
  assert.ok(mainTs.includes("import './styles/chat-motion.css'"), 'main.tsx 应在 index.css 之后加载 chat-motion.css');
});

test('motion/react 组件：ChatMotionButton / ChatMotionBox 三档与退场时序（< 130ms / < 120ms）', () => {
  const prevDoc = (globalThis as unknown as Record<string, unknown>).document;
  const attrs = new Map<string, string>();
  (globalThis as unknown as Record<string, unknown>).document = {
    documentElement: { getAttribute: (k: string) => attrs.get(k) ?? null },
  };
  const sources: string[] = [];
  let modeSeen = '';

  let mountKey = 0;
  function Probe({ kind, visible }: { kind: 'btn' | 'box'; visible: boolean }) {
    modeSeen = useSkinMotion();
    return kind === 'btn'
      ? h(ChatMotionButton, { visible, 'data-test': 'btn' }, 'label')
      : h(ChatMotionBox, { visible, 'data-test': 'box' }, 'label');
  }

  let tree: ReturnType<typeof create> | undefined;
  try {
    // ios 默认
    act(() => { tree = create(h(Probe, { kind: 'btn', visible: true })); });
    assert.equal(modeSeen, 'ios');
    const findMotionBtn = () => tree!.root.findAll((n: any) => n.props?.['data-test'] === 'btn' && n.props.animate !== undefined)[0];
    let el = findMotionBtn();
    const hostBtn = tree!.root.findAllByType('button')[0];
    assert.ok(String(hostBtn.props.className).includes('rounded-full'), 'motion.button 透传 className 到真实 button');
    assert.deepEqual(el.props.animate, { opacity: 1, y: 0 });
    assert.equal(el.props.transition.type, 'spring');

    // 退场目标：110ms < usePresence(130) 的 130ms
    act(() => { tree!.update(h(Probe, { kind: 'btn', visible: false })); });
    el = findMotionBtn();
    assert.ok(el.props.transition.duration <= 0.11, `按钮退场必须 ≤110ms，实际 ${el.props.transition.duration}`);
    assert.equal(el.props.animate.opacity, 0);

    // calm：仅淡入，animate 里无 y
    attrs.set('data-skin-motion', 'calm');
    act(() => { tree!.unmount(); });
    act(() => { tree = create(h(Probe, { key: ++mountKey, kind: 'btn', visible: true })); });
    assert.equal(modeSeen, 'calm');
    el = findMotionBtn();
    assert.equal('y' in el.props.animate, false, 'calm 档不得有位移动画');

    // off：duration 0，无位移
    attrs.set('data-skin-motion', 'off');
    act(() => { tree!.unmount(); });
    act(() => { tree = create(h(Probe, { key: ++mountKey, kind: 'btn', visible: false })); });
    assert.equal(modeSeen, 'off');
    el = findMotionBtn();
    assert.equal(el.props.transition.duration, 0);

    // Composer 拖入浮层：退场 ≤100ms < 120ms
    attrs.delete('data-skin-motion');
    act(() => { tree!.unmount(); });
    act(() => { tree = create(h(Probe, { key: ++mountKey, kind: 'box', visible: false })); });
    const box = tree!.root.findAll((n: any) => n.props?.['data-test'] === 'box' && n.props.transition !== undefined)[0];
    assert.ok(box.props.transition.duration <= 0.1, `浮层退场必须 ≤100ms，实际 ${box.props.transition.duration}`);
    assert.ok(sources.length === 0);
  } finally {
    if (tree) act(() => { tree!.unmount(); });
    if (prevDoc === undefined) delete (globalThis as unknown as Record<string, unknown>).document;
    else (globalThis as unknown as Record<string, unknown>).document = prevDoc;
  }
});

test('ChatArea / ChatViewport / Composer / Sidebar 源文件已挂上目标根钩子且行数未超基线', () => {
  const chatArea = readWebSource('features/chat/ChatArea.tsx');
  const chatViewport = readWebSource('features/chat/area/ChatViewport.tsx');
  assert.ok(chatViewport.includes('data-chat-scroll=""'));
  assert.ok(chatViewport.includes('data-chat-stream=""'));
  assert.ok(chatArea.split('\n').length <= 550, 'ChatArea.tsx 拆解后不得超过 550 行');
  assert.ok(chatViewport.includes('ChatMotionButton'));

  const composer = readWebSource('features/chat/Composer.tsx');
  assert.ok(composer.includes('data-composer-box=""'));
  assert.ok(composer.includes('data-composer-toolbar=""'));
  assert.ok(composer.includes('ChatMotionBox'));

  const sidebar = readWebSource('features/sidebar/Sidebar.tsx');
  assert.ok(sidebar.includes('data-sidebar-root=""'));

  const handoff = readWebSource('features/chat/handoff/HandoffDelegatorMessage.tsx');
  assert.ok(handoff.includes('data-handoff-bubble=""'));
  assert.ok(typeof HandoffDelegatorMessage !== 'undefined');
});

test('LiveBubble 流式气泡与 turnHeader 过程组头像行补齐与 MessageBubbleRow 同名钩子', async () => {
  const { LiveBubble } = await importWeb<{ LiveBubble: any }>('features/chat/LiveBubble');

  // 纯正文流式（无过程组、非连续）：行/头像/正文三件套齐备，与 MessageBubbleRow 一致
  const plain = await renderUi(
    h(LiveBubble, {
      running: true,
      partial: '正在生成回复…',
      activeBot: BOT,
      allBots: [BOT],
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );
  assert.ok(plain.includes('data-live-bubble=""'));
  assert.ok(plain.includes('data-assistant-row=""'), `LiveBubble 缺 data-assistant-row: ${plain.slice(0, 400)}`);
  assert.ok(plain.includes('data-assistant-avatar=""'));
  assert.ok(plain.includes('data-assistant-body=""'));
  assert.equal(plain.includes('data-animate-enter='), false, '流式气泡本体不播入场动画（落库成 MessageBubbleRow 时才播一次）');

  // 连续流式（hideHeader=true）：data-turn-continuation="true"，无头像，正文钩子仍在
  const cont = await renderUi(
    h(LiveBubble, {
      running: true,
      partial: '继续输出…',
      hideHeader: true,
      activeBot: BOT,
      allBots: [BOT],
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );
  assert.ok(cont.includes('data-assistant-row=""'));
  assert.ok(cont.includes('data-assistant-body=""'));
  assert.equal(cont.includes('data-assistant-avatar='), false);
  assert.ok(/data-assistant-row=""[^>]*data-turn-continuation="true"/.test(cont));

  // 带流式工具过程组 + 流式正文：turnHeader 分支承载头像与正文列，也必须带同名三件套
  const withTools = await renderUi(
    h(LiveBubble, {
      running: true,
      partial: '工具跑完了，整理结果中…',
      tools: [{ callId: 'c1', name: 'bash', status: 'done', output: 'ok' }],
      activeBot: BOT,
      allBots: [BOT],
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );
  const rowCount = withTools.split('data-assistant-row=""').length - 1;
  assert.ok(rowCount >= 2, `带头像 turnHeader 与连续正文行都应带 data-assistant-row，实际 ${rowCount} 处`);
  assert.ok(withTools.includes('data-assistant-avatar=""'), 'turnHeader 头像列需带 data-assistant-avatar');
  assert.ok(withTools.includes('data-assistant-body=""'));
});

test('ProcessStepGroup 移除 data-process-summary 且 app-skins 无 L1 胶囊规则；弹窗参数表还原 --bg-surface', async () => {
  const { buildStructureCss, minifySkinCss } = await import(
    '../kernel-plugins/app-skins/skins/structureCss.js'
  );
  const { createThemePacks } = await import(
    '../kernel-plugins/app-skins/skins/packs.js'
  );

  const multi = {
    id: 'pg-summary',
    items: [
      { key: 't1', kind: 'tool', entryId: 'e1', toolName: 'bash', toolArgs: { command: 'ls' }, text: 'a', status: 'done' },
      { key: 't2', kind: 'tool', entryId: 'e2', toolName: 'read', toolArgs: { path: 'a.ts' }, text: 'b', status: 'done' },
    ],
    toolCount: 2,
    failedCount: 0,
    toolLabels: ['执行本地命令', '读取文件'],
    startSeq: 1,
    endSeq: 2,
  } as any;
  const multiHtml = await renderUi(h(ProcessStepGroup, { group: multi, defaultOpen: false }));
  assert.equal(multiHtml.includes('data-process-summary'), false, '汇总行不再携带已废弃的 data-process-summary');
  const summaryBtn = multiHtml.match(/<button[^>]*data-process-header=""[^>]*>/);
  assert.ok(summaryBtn, '汇总行按钮需携带 data-process-header=""');
  assert.ok(summaryBtn[0].includes('bg-transparent'), '汇总行默认透明底');
  assert.equal(summaryBtn[0].includes('bg-[color-mix(in_srgb,var(--bg-surface-2)_52%,transparent)]'), false);

  const single = {
    id: 'pg-single',
    items: [multi.items[0]],
    toolCount: 1,
    failedCount: 0,
    toolLabels: ['执行本地命令'],
    startSeq: 1,
    endSeq: 1,
  } as any;
  const singleHtml = await renderUi(h(ProcessStepGroup, { group: single, defaultOpen: false }));
  assert.equal(singleHtml.includes('data-process-summary'), false, '单步条目同样不携带 data-process-summary，不再走 L1 胶囊样式');
  assert.equal(singleHtml.includes('bg-[color-mix(in_srgb,var(--bg-surface-2)_52%,transparent)]'), false, '单步条目默认不得有常驻底色');

  const fullCss = buildStructureCss('html[data-theme-preset="imessage"]');
  const minifiedCss = minifySkinCss(fullCss);
  for (const [label, css] of [['buildStructureCss', fullCss], ['minifySkinCss', minifiedCss]] as const) {
    assert.equal(css.includes('[data-process-header]'), false, `${label} 不得残留 [data-process-header] 胶囊选择器`);
    assert.equal(css.includes('data-process-summary'), false, `${label} 不得残留 data-process-summary`);
    assert.equal(css.includes('--pb-l1-bg'), false, `${label} 不得残留 --pb-l1-bg / --pb-l1-bg-hover 变量`);
    assert.ok(css.includes('[data-step-detail-body] [data-tool-args-list]'), `${label} 需还原弹窗参数列表底色`);
    assert.equal(css.includes('[data-step-detail-body] pre'), false, `${label} 不得对弹窗 pre 施加覆盖`);
  }
  for (const pack of createThemePacks()) {
    const css = pack.css ?? '';
    assert.equal(css.includes('[data-process-header]'), false, `${pack.id} 不得残留 [data-process-header] 胶囊选择器`);
    assert.equal(css.includes('--pb-l1-bg'), false, `${pack.id} 不得残留 --pb-l1-bg 变量`);
  }
  assert.ok(
    /\[data-step-detail-body\] \[data-tool-args-list\]\s*\{[^}]*background:\s*var\(--bg-surface\)\s*!important/.test(fullCss),
    'fullCss 需将弹窗参数列表还原为 var(--bg-surface)',
  );
  assert.ok(
    /\[data-step-detail-body\] \[data-tool-args-list\]\{[^}]*background:var\(--bg-surface\)!important/.test(minifiedCss),
    'minifiedCss 需将弹窗参数列表还原为 var(--bg-surface)',
  );
});

test('ProcessStepGroup 单步（工具/思考、button/div）与多步汇总行样式类一致', async () => {
  const extractHeaderTag = (html: string, tag: 'button' | 'div'): string => {
    const match = html.match(new RegExp(`<${tag}[^>]*data-process-header=""[^>]*>`));
    assert.ok(match, `未找到 <${tag} data-process-header="">: ${html.slice(0, 400)}`);
    return match[0];
  };
  const extractClassAttr = (tagHtml: string): string => {
    const match = tagHtml.match(/class="([^"]*)"/);
    assert.ok(match, `头部标签缺少 class 属性: ${tagHtml}`);
    return match[1];
  };

  const singleToolExpandable = {
    id: 'pg-single-tool',
    items: [
      { key: 't1', kind: 'tool', entryId: 'e1', toolName: 'send_message', toolArgs: { to: 'task-1' }, text: 'sent', durationMs: 420, status: 'done' },
    ],
    toolCount: 1,
    failedCount: 0,
    toolLabels: ['向任务发消息'],
    startSeq: 1,
    endSeq: 1,
  } as any;
  const singleToolStatic = {
    id: 'pg-single-tool-static',
    items: [
      { key: 't2', kind: 'tool', entryId: 'e2', toolName: 'noop', text: '', status: 'done' },
    ],
    toolCount: 1,
    failedCount: 0,
    toolLabels: ['空操作'],
    startSeq: 2,
    endSeq: 2,
  } as any;
  const singleThinking = {
    id: 'pg-single-thinking',
    items: [
      { key: 'k1', kind: 'thinking', entryId: 'e3', text: '先检查代码结构', durationMs: 800, status: 'done' },
    ],
    toolCount: 0,
    failedCount: 0,
    toolLabels: [],
    startSeq: 3,
    endSeq: 3,
  } as any;
  const multi = {
    id: 'pg-multi',
    items: [
      { key: 'm1', kind: 'tool', entryId: 'e4', toolName: 'read', toolArgs: { path: 'a.ts' }, text: 'ok', status: 'done' },
      { key: 'm2', kind: 'tool', entryId: 'e5', toolName: 'bash', toolArgs: { command: 'ls' }, text: 'ok', status: 'done' },
    ],
    toolCount: 2,
    failedCount: 0,
    toolLabels: ['读取文件', '执行本地命令'],
    durationMs: 1200,
    startSeq: 4,
    endSeq: 5,
  } as any;

  for (const flush of [false, true]) {
    const toolBtnHtml = await renderUi(h(ProcessStepGroup, { group: singleToolExpandable, flush }));
    const toolDivHtml = await renderUi(h(ProcessStepGroup, { group: singleToolStatic, flush }));
    const thinkBtnHtml = await renderUi(h(ProcessStepGroup, { group: singleThinking, flush }));
    const multiBtnHtml = await renderUi(h(ProcessStepGroup, { group: multi, flush }));

    const toolBtnClass = extractClassAttr(extractHeaderTag(toolBtnHtml, 'button'));
    const thinkBtnClass = extractClassAttr(extractHeaderTag(thinkBtnHtml, 'button'));
    const multiBtnClass = extractClassAttr(extractHeaderTag(multiBtnHtml, 'button'));
    const toolDivClass = extractClassAttr(extractHeaderTag(toolDivHtml, 'div'));

    assert.equal(toolBtnClass, multiBtnClass, `flush=${flush} 单步工具 button 须与多步汇总 button 样式完全一致`);
    assert.equal(thinkBtnClass, multiBtnClass, `flush=${flush} 单步思考 button 须与多步汇总 button 样式完全一致`);

    const sharedTokens = [
      'inline-flex',
      'items-center',
      'gap-1.5',
      'py-0.5',
      'px-2',
      'rounded-[var(--radius-sm)]',
      'text-[11.5px]',
      'text-[var(--text-muted)]',
      'bg-transparent',
    ];
    for (const token of sharedTokens) {
      assert.ok(toolDivClass.split(/\s+/).includes(token), `flush=${flush} 非展开 div 缺少 ${token}: ${toolDivClass}`);
      assert.ok(multiBtnClass.split(/\s+/).includes(token), `flush=${flush} button 缺少 ${token}: ${multiBtnClass}`);
    }
    assert.equal(toolDivClass.split(/\s+/).includes('-ml-2'), !flush, `flush=${flush} 非展开 div 的 -ml-2 需与 flush 对应`);
    assert.equal(multiBtnClass.split(/\s+/).includes('-ml-2'), !flush, `flush=${flush} button 的 -ml-2 需与 flush 对应`);

    for (const [name, html] of [
      ['singleToolExpandable', toolBtnHtml],
      ['singleToolStatic', toolDivHtml],
      ['singleThinking', thinkBtnHtml],
      ['multi', multiBtnHtml],
    ] as const) {
      assert.equal(html.includes('data-process-summary'), false, `${name} 不得含 data-process-summary`);
      assert.equal(html.includes('bg-[color-mix(in_srgb,var(--bg-surface-2)_52%,transparent)]'), false, `${name} 不得含常驻灰底`);
      assert.equal(html.includes('hover:bg-[color-mix(in_srgb,var(--bg-surface-2)_90%,transparent)]'), false, `${name} 不得含旧深灰 hover`);
    }

    assert.ok(toolBtnHtml.includes('hover:bg-[color-mix(in_srgb,var(--bg-surface-2)_55%,transparent)]'), '可展开单步行保留微亮悬停底色');
    assert.ok(toolBtnHtml.includes('完成'), '单步工具保留状态标签');
    assert.ok(toolBtnHtml.includes('aria-label="放大查看"'), '单步工具保留放大按钮');
  }
});

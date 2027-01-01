/**
 * #639：用户气泡「复制全文」抄出来的必须是**能直接重新提交**的原始输入。
 *
 * 病根：`#634` 把斜杠指令从正文里剥进 `entry.slashCommand`（`entry.text` 只剩正文），
 * `MessageBubbleRow` 里「带正文」那条 `MessageCopyButton` 却还传 `entry.text` ——
 * `/skill:demo summarize notes` 复制出来只有 `summarize notes`，粘回输入框就是一条普通消息，指令丢了。
 *
 * 怎么测：不 grep 源码，用 `react-test-renderer` **真渲染** `MessageBubbleRow`，从组件树里取
 * `MessageCopyButton` 收到的 `text` —— 那就是点击时 `handleCopy` 真正写进剪贴板的值
 * （它只对这一份文本做 `cleanMessageText`，命令原文不做任何清洗）。
 *
 * 负对照（已手工跑过，报告里贴了输出）：把 `MessageBubbleRow` 还原成 `origin/master` 版本，
 * 本文件里「带正文」「独立命令」「ACP」三条立刻变红（`summarize notes` ≠ `/skill:demo summarize notes`、
 * 独立命令退回旧分支仍然对、ACP 同带正文那条），「普通消息」那条保持绿。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb } from './helpers/web.js';
import { installMinimalDom, renderElement, renderer } from './helpers/web-render.js';

const { userCopyText } = await importWeb<{
  userCopyText: (entry: { text?: string; slashCommand?: { kind: string; name: string; label?: string; raw: string } }) => string;
}>('features/chat/entry/rowModel');
const { MessageBubbleRow } = await importWeb<{ MessageBubbleRow: any }>('features/chat/entry/MessageBubbleRow');
const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');

const skillDemo = { kind: 'skill', name: 'demo', raw: '/skill:demo' };

/** 用户气泡里 `MessageCopyButton` 实际收到的 `text`（多份相同值只报一次）。 */
function copyTextsOf(entry: any): string[] {
  const restore = installMinimalDom();
  const rendered = renderElement(
    h(
      TooltipProvider,
      null,
      h(MessageBubbleRow, {
        entry,
        displayTs: 1_700_000_000_000,
        activeBot: null,
        allBots: [],
        showThinking: true,
        onSelectBot: () => {},
      }),
    ),
  );
  try {
    // 按 props 找而不是按组件类型：`MessageCopyButton` 是 `React.memo(...)` 出来的，
    // `findAllByType` 比的是 element type 的身份，实测恒为空（会退化成「什么都没断言」）。
    // `text` + `isBot === false` 这两个 prop 只有 `MessageCopyButton` 有，用户气泡里 isBot 必定 false。
    const texts: string[] = [];
    for (const node of rendered.root.findAll(
      (candidate: any) => candidate.props && typeof candidate.props.text === 'string' && candidate.props.isBot === false,
    )) {
      if (!texts.includes(node.props.text)) texts.push(node.props.text);
    }
    return texts;
  } finally {
    rendered.unmount();
    restore();
  }
}

const userEntry = (overrides: Record<string, unknown>): any => ({
  id: 'e1',
  conversationId: 'c1',
  kind: 'app.chat',
  role: 'user',
  text: '',
  ts: 1_700_000_000_000,
  seq: 1,
  ...overrides,
});

test('#639 带正文的斜杠命令：复制全文会带上指令前缀，粘回去能直接重新提交', () => {
  assert.deepEqual(copyTextsOf(userEntry({ text: 'summarize notes', slashCommand: skillDemo })), [
    '/skill:demo summarize notes',
  ]);
});

test('#639 独立的斜杠命令（无正文）只复制指令本身，且不因修复多出一个尾随空格', () => {
  assert.deepEqual(copyTextsOf(userEntry({ text: '', slashCommand: skillDemo })), ['/skill:demo']);
  // 服务端剥完只剩空白的正文也当没有正文（否则会复制出 `/skill:demo ` 这个看不见的尾空格）。
  assert.deepEqual(copyTextsOf(userEntry({ text: '   \n ', slashCommand: skillDemo })), ['/skill:demo']);
});

test('#639 普通用户消息（没有指令）照旧原样复制，不 trim、不加前缀', () => {
  assert.equal(userCopyText({ text: '  保留首尾空白  ' }), '  保留首尾空白  ');
  assert.equal(userCopyText({ text: 'summarize notes' }), 'summarize notes');
  assert.equal(userCopyText({ text: '' }), '');
  assert.deepEqual(copyTextsOf(userEntry({ text: '普通消息' })), ['普通消息']);
});

test('#639 ACP 指令用 raw 而不是显示名，正文照旧跟在后面', () => {
  const acp = { kind: 'acp', name: 'claude-code', label: 'Claude Code', raw: '/claude-code' };
  assert.equal(userCopyText({ text: '修复报错', slashCommand: acp }), '/claude-code 修复报错');
  assert.equal(userCopyText({ text: '', slashCommand: acp }), '/claude-code');
  assert.deepEqual(copyTextsOf(userEntry({ text: '修复报错', slashCommand: acp })), ['/claude-code 修复报错']);
});

test('#639 `cleanMessageText` 不清洗命令原文（复制值等于徽章 title 里的那一行）', async () => {
  // 端到端对照：`MessageCopyButton` 点击时对它收到的 text 只做 `cleanMessageText(text, isBot=false)`。
  // 用户消息这一路径必须原样返回，否则上面的断言就测不到真正进剪贴板的内容。
  const { cleanMessageText } = await importWeb<{ cleanMessageText: (text: string, isBot: boolean) => string }>(
    'features/chat/lib/messageText',
  );
  assert.equal(cleanMessageText('/skill:demo summarize notes', false), '/skill:demo summarize notes');
  assert.equal(cleanMessageText('/skill:demo', false), '/skill:demo');
});

/** 兜底：确认这棵真渲染的树确实挂上了（空树会让上面的断言全部变成空过）。 */
test('#639 渲染脚手架没有静默失败：徽章节点确实出现在树上', () => {
  const restore = installMinimalDom();
  const rendered = renderElement(
    h(
      TooltipProvider,
      null,
      h(MessageBubbleRow, {
        entry: userEntry({ text: 'summarize notes', slashCommand: skillDemo }),
        displayTs: 1_700_000_000_000,
        activeBot: null,
        allBots: [],
        showThinking: true,
        onSelectBot: () => {},
      }),
    ),
  );
  try {
    const badges = rendered.root.findAll(
      (candidate: any) => typeof candidate.props?.['data-user-slash-command'] === 'string',
    );
    assert.equal(badges.length, 1, '徽章必须在这棵树上');
    assert.equal(rendered.json().includes('summarize notes'), true, '正文也在这棵树上');
    // act 的存在性也顺手钉一下：没有它 `create` 会在挂载期抛「not wrapped in act」。
    assert.equal(typeof renderer.act, 'function');
  } finally {
    rendered.unmount();
    restore();
  }
});

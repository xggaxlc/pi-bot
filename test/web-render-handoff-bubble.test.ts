/**
 * 任务执行弹窗的「阶段输出」气泡：**有内容就一定画得出来，没内容就一定不画**（工单 #tmwd1gxyd40z）。
 *
 * 现场：一条 worker 会话 62 条 entries 里有 18 条 `role=assistant`、正文为空、`thinking` 非空。
 * 旧代码里「要不要画气泡」看 `hasThinking`（受 `ui.showThinking` 控制），正文却只在 `hasText` 时才交给
 * `MessageRenderer` —— 于是这些回合画出来的是**有头像、有边框、有「执行阶段产出」标题、里面什么都没有**的
 * 圆角气泡（用户截图里那几个空白框）。
 *
 * 判据现在是 `lib/taskExecutionView` 的 `describeMessageBody`：一个出口同时决定「画不画」和「画什么」，
 * 有内容就交给 `MessageRenderer`（thinking-only 回合的渲染出口是它自己的思考折叠卡片）。
 *
 * 基座是 `test/helpers/web.ts` 的 `renderUi`（react-dom/server，无 jsdom / RTL）。气泡组件
 * `HandoffTraceMessage` 是从弹窗里抽出来的：弹窗本体要 Radix Portal + 1.5s 轮询才渲染得出来
 * （`test/web-lazy-modals.test.ts` 管那一层），气泡的两种 `showThinking` 形态在这里不点、不轮询直接断言。
 *
 * 关于「thinking 文本」：渲染器的思考卡片**默认收起**（与主聊天一致），静态 HTML 里只有卡片标题
 * `已完成深度思考`。所以断言分两层 —— DOM 层钉「气泡里有可见文字、不是空框 + 思考卡片在」，
 * `describeMessageBody` 层钉「`entry.thinking` 原样交给了渲染器」。展开后的正文由
 * `test/web-components-robustness.test.ts` 的 `resolveMessageStreamingState` 那组用例覆盖。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { HandoffTraceMessage } = await importWeb<{ HandoffTraceMessage: any }>('features/chat/BotHandoffDialog');
const { describeMessageBody, isTraceEntry } = await importWeb<{
  describeMessageBody: (entry: any, options?: any) => any;
  isTraceEntry: (entry: any, options?: any) => boolean;
}>('lib/taskExecutionView');

const BOT = {
  id: 'bot-a',
  name: '西启 · 开发',
  icon: 'robot',
  color: 'emerald',
  group: 'default',
  soul: '',
  model: { provider: 'fake', modelId: 'fake-1' },
};

/** 那条 worker 会话里 18 条空正文条目的思考内容形态。 */
const THINK = '先看气泡分支的两个条件，再决定：交给渲染器，还是干脆不画。';

let seq = 0;
const entry = (over: Record<string, unknown> = {}): any => {
  seq += 1;
  return {
    id: `e${seq}`,
    conversationId: 'conv-worker',
    kind: 'app.chat',
    role: 'assistant',
    text: '',
    ts: 1_700_000_000_000 + seq * 1000,
    seq,
    ...over,
  };
};

const bubble = (over: Record<string, unknown> = {}, props: Record<string, unknown> = {}): Promise<string> =>
  renderUi(
    h(HandoffTraceMessage, {
      entry: entry(over),
      showThinking: true,
      executorBot: BOT,
      executorName: BOT.name,
      allBots: [BOT],
      onOpenBot: () => {},
      ...props,
    }),
  );

/** 渲染结果的可见文字：去掉标签与 React 的 `<!-- -->` 文本分隔符。 */
const visibleText = (html: string): string =>
  html.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, '').trim();

/**
 * 气泡**正文**（`data-handoff-bubble` 那个圆角框开始的整段）。
 *
 * 只对整段 HTML 断言「有文字」是不够的：头像行里的「执行者名称 / 时间」本来就是文字，空框也过。
 * 这条 bug 的形状恰恰是「头部有字、框里没有」，所以断言要落在框里。
 */
const bubbleBody = (html: string): string => {
  const start = html.indexOf('data-handoff-bubble');
  assert.ok(start >= 0, `没有气泡正文节点：${html}`);
  const tail = html.slice(start);
  // 从 `data-handoff-bubble` 切出来的还是这个开标签的**属性**，先跳到标签结尾再算正文
  // （否则属性值本身会被当成「框里有文字」，空框也能过）。
  return tail.slice(tail.indexOf('>') + 1);
};

// ---------------------------------------------------------------- 判据层（纯函数）

test('describeMessageBody: thinking-only 的 assistant 回合有正文出口，开关关掉时没有', () => {
  const thinkingOnly = entry({ text: '', thinking: THINK });

  const on = describeMessageBody(thinkingOnly, { showThinking: true });
  assert.equal(on.renderer, true, '有 thinking 就要交给渲染器（否则就是空框）');
  assert.equal(on.content, '', '正文是空串，不是 undefined');
  assert.equal(on.thinking, THINK, 'thinking 原样交给渲染器');
  assert.equal(on.error, null);

  const off = describeMessageBody(thinkingOnly, { showThinking: false });
  assert.equal(off.renderer, false, '开关关掉：没有东西可画');
  assert.equal(off.thinking, undefined, '内容不带给渲染器');
  assert.equal(off.error, null, '没有错误，也就没有错误行');
});

test('isTraceEntry 与气泡同一个判据：thinking-only 只在开关打开时进轨迹', () => {
  const thinkingOnly = entry({ text: '', thinking: THINK });
  assert.equal(isTraceEntry(thinkingOnly, { showThinking: true }), true);
  assert.equal(isTraceEntry(thinkingOnly, { showThinking: false }), false);

  // 空白 thinking 不算内容（旧实现也 trim）—— 不会因此多画一个框。
  assert.equal(isTraceEntry(entry({ text: '', thinking: '   \n ' }), { showThinking: true }), false);
});

// ---------------------------------------------------------------- 渲染层

test('thinking-only + showThinking=false：不产生气泡节点', async () => {
  const html = await bubble({ text: '', thinking: THINK }, { showThinking: false });
  assert.equal(html, '', '整条不画：既没有头像行，也没有那个空圆角框');
});

test('thinking-only + showThinking=true：画出气泡，且里面不是空的（思考卡片在里面）', async () => {
  const html = await bubble({ text: '', thinking: THINK });

  assert.match(html, /data-handoff-bubble="assistant"/, '气泡本体在');
  assert.match(html, /西启 · 开发/, '气泡头部在：显示真实执行者名称');
  assert.equal(html.includes('执行阶段产出'), false, '不再显示割裂的「执行阶段产出」标签');
  assert.match(html, /已完成深度思考/, 'thinking 有了渲染出口：思考折叠卡片');
  const body = visibleText(bubbleBody(html));
  assert.ok(body.length > 0, `气泡框里必须有可见文字，实际：${JSON.stringify(body)}`);
});

test('有正文时照旧：正文进 markdown，思考卡片跟着 showThinking 走', async () => {
  const text = '已经改完 `BotHandoffDialog.tsx` 的气泡分支。';

  const both = await bubble({ text, thinking: THINK });
  assert.match(both, /data-handoff-bubble="assistant"/);
  assert.match(both, /已经改完/);
  assert.match(both, /已完成深度思考/);

  const textOnly = await bubble({ text });
  assert.match(textOnly, /已经改完/);
  assert.doesNotMatch(textOnly, /已完成深度思考/, '没有 thinking 就不该有卡片');

  // 关掉思考展示：正文照画，卡片不画（正文里的 `<think>` 由渲染器自己剥离）。
  const thinkingOff = await bubble({ text, thinking: THINK }, { showThinking: false });
  assert.match(thinkingOff, /已经改完/);
  assert.doesNotMatch(thinkingOff, /已完成深度思考/);
});

test('只有附件 / 只有错误：都不是空框', async () => {
  const attachmentOnly = await bubble({
    role: 'bot-file',
    text: '',
    attachments: [{ name: 'trace.log', kind: 'file', url: '/uploads/trace.log', bytes: 2048 }],
  });
  assert.match(attachmentOnly, /data-attachment-list="1"/, '附件列表在');
  assert.match(attachmentOnly, /投递文件/);
  assert.match(visibleText(bubbleBody(attachmentOnly)), /trace\.log/, '框里是附件，不是空白');

  // 图片附件同样不能只剩空框：`<img>` 就是内容（`alt` 里有文件名）。
  const imageOnly = await bubble({
    role: 'bot-file',
    text: '',
    attachments: [{ name: 'shot.png', kind: 'image', url: '/uploads/shot.png', bytes: 2048 }],
  });
  assert.match(bubbleBody(imageOnly), /<img[^>]+src="\/uploads\/shot\.png"/);

  const errorOnly = await bubble({ text: '', thinking: '', error: '模型调用异常：upstream 502' });
  assert.match(errorOnly, /data-handoff-bubble="assistant"/);
  assert.match(errorOnly, /upstream 502/, '错误要画出来（主聊天是画的，控制台不能吞掉）');
});

test('真的什么都没有：不画（与 showThinking 无关）', async () => {
  assert.equal(await bubble({ text: '', thinking: '' }), '');
  assert.equal(await bubble({ text: '   ', thinking: '' }, { showThinking: false }), '');
});

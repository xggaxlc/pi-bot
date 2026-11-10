/**
 * 渲染测试基座（W-c0，07-web §3 Phase 0）。
 *
 * 这个文件是 `test/` 里**第一次真的跑 React 渲染**：之前的前端测试要么 import 纯函数，要么用
 * `fs.readFileSync` 读源码字符串做断言（`test/web-render-stability.test.ts` 第 10 行），一次 render 都没有。
 *
 * 方案：`react-dom/server` 的 `renderToStaticMarkup`（`test/helpers/web.ts` 的 `renderUi`）。
 * - 零新依赖：react / react-dom 用 `web/` 工作区装的那份（根 package 没有）；
 * - 不碰 DOM、不启服务、不联网：单文件 < 1 秒；
 * - 只做静态渲染（不跑 effect、不点按钮），所以断言分两层：**关键文本** + 必要的**结构**，
 *   不比对整棵 HTML 树（class 名一改就全红，那种测试只会被删掉）。
 *
 * 覆盖三种现有 entry（07-web §3 W-c0 的“工具卡 / 回执 / 报告块”），另加 `MessageRenderer` 的 markdown、
 * 代码高亮，以及 `report_to_user` 写入的 `app.note`（它长期被算进“报告块”，实际走的是横幅）。
 * W-c（memo）与 W-h0（一项工作一张卡）落地时，**这个文件就是它们的回归网**：改渲染先让这里红/绿。
 *
 * ⚠️ W-h0 之后：带 `entry.taskId` 的新数据会被聚合成一张工作卡（`test/web-render-workcard.test.ts`），
 * 所以本文件这三类 entry 的 fixture **故意不带 `taskId`** —— 它们钉的是**老数据的旧渲染器**（C7-14：旧
 * transcript 不会被迁移，必须一直能看）。新行为的断言全在 `test/web-render-workcard.test.ts`。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('components/ChatMessageList');
const { MessageRenderer } = await importWeb<{ MessageRenderer: any }>('components/MessageRenderer');

/** 只写渲染真的读到的字段；fixture 不做成假 store，缺字段就是组件没用到。 */
const BOT = { id: 'bot-a', name: '豆见' };
const PEER = { id: 'bot-b', name: 'AI对话采集' };

const T0 = 1_700_000_000_000;
let seq = 0;

const entry = (over: Record<string, unknown>): any => {
  seq += 1;
  return {
    id: String(seq),
    conversationId: 'conv-1',
    kind: 'app.chat',
    role: 'user',
    text: '',
    ts: T0,
    seq,
    ...over,
  };
};

/**
 * 渲染一份消息列表。`showTools` 对应 App 的开发者视图开关：**关掉时工具卡整块不渲染**
 * （07-web §5 的“隐藏内部术语”），所以断言工具卡时必须开着。
 */
const list = (entries: any[], extra: Record<string, unknown> = {}): any =>
  h(ChatMessageList, {
    entries,
    activeBot: BOT,
    allBots: [BOT, PEER],
    tasks: [],
    liveState: null,
    showTools: true,
    onSelectBot: () => {},
    ...extra,
  });

// ─────────────────────────────────────────── a. 工具卡（派单 / 通用工具调用）

test('工具卡：派单（assign_task）渲染成协作横幅，并解析出目标 Bot 名（老数据，没有 taskId）', async () => {
  const html = await renderUi(
    list([
      entry({
        kind: 'pi.tool-result',
        role: 'tool',
        toolName: 'assign_task',
        text: '[任务 #t1 已派给 AI对话采集] 干活',
        to: 'bot-b',
        failed: false,
      }),
    ]),
  );

  // 派单的结果是一行横幅（`BotHandoffBanner`）：只有**没有 `taskId` 的老数据**还是这个形态；
  // 新数据（`entry.taskId` 有值）在 W-h0 之后是一张工作卡，见 `test/web-render-workcard.test.ts`。
  assert.match(html, /animate-in fade-in/, '派单走横幅');
  assert.match(html, /已发消息给/);
  assert.match(html, /AI对话采集/, '目标 Bot 名从 entry.to 解析出来（不回退成“未知智能体”）');
});

test('工具卡：通用工具调用渲染成工具名 + 状态的卡片，正文默认折叠', async () => {
  const failed = await renderUi(
    list([
      entry({
        kind: 'pi.tool-result',
        role: 'tool',
        toolName: 'bash',
        text: 'npm test -- --watch',
        failed: true,
      }),
    ]),
  );

  assert.match(failed, /终端命令调用/, 'bash 的工具名被翻成人话');
  assert.match(failed, /失败/, 'entry.failed → 红色「失败」');
  assert.equal(failed.includes('npm test -- --watch'), false, '折叠态不渲染工具输出');

  const succeeded = await renderUi(
    list([entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'read', text: 'ok', failed: false })]),
  );
  assert.match(succeeded, /文件读取/);
  assert.match(succeeded, /完成/);
});

// ────────────────────────────────────────────────────── b. app.task-card 回执卡

test('app.task-card：派发卡显示派发对象、状态、标题、摘要与任务号（老数据，没有 taskId）', async () => {
  const html = await renderUi(
    list(
      [
        entry({
          kind: 'app.task-card',
          role: 'task-card',
          text: '[任务 #t2] 写周报',
          title: '写周报',
          summary: '三行结论',
          status: 'completed',
          cardDirection: 'outbound',
          from: 'bot-a',
          to: 'bot-b',
        }),
      ],
      // 老数据靠 board 行补任务号（`findTaskForEntry`），新数据自己带 `taskId`（走工作卡）。
      { tasks: [{ id: 't2', title: '写周报', status: 'completed', fromBotId: 'bot-a', toBotId: 'bot-b' }] },
    ),
  );

  assert.match(html, /派发任务给/);
  assert.match(html, /AI对话采集/);
  assert.match(html, /已完成/, '状态徽标来自 entry.status（board 行还没到时也一样）');
  assert.match(html, /写周报/);
  assert.match(html, /三行结论/);
  assert.match(html, /#t2/);
});

test('app.task-card：执行方的交付卡（inbound + delivered）换一种说法（老数据，没有 taskId）', async () => {
  const html = await renderUi(
    list([
      entry({
        kind: 'app.task-card',
        role: 'task-card',
        text: '[任务 #t2] 写周报',
        title: '写周报',
        status: 'completed',
        cardDirection: 'inbound',
        phase: 'delivered',
        from: 'bot-a',
        to: 'bot-b',
      }),
    ]),
  );

  assert.match(html, /已完成来自/);
  assert.match(html, /豆见/, 'inbound 卡指向派活的 Bot（entry.from），不是自己');
  assert.match(html, /写周报/);
});

// ───────────────────────────────────────────────────────────── c. 报告块

test('报告块（`[任务 #]` 交付报告）：默认折叠 —— 标题在外、正文不进 DOM（老数据，没有 taskId）', async () => {
  const html = await renderUi(
    list(
      [
        entry({
          role: 'user',
          kind: 'app.chat',
          text: '[任务 #t2] 写周报\n正文第一段：结论如下',
        }),
      ],
      {
        // 有 board 行时报告块多一个「详情」按钮（跳到工作详情）；没有行就不显示，免得点了没反应。
        tasks: [{ id: 't2', title: '写周报', status: 'completed', fromBotId: 'bot-a', toBotId: 'bot-b' }],
      },
    ),
  );

  assert.match(html, /\[任务 #t2\] 写周报/, '标题取正文首行');
  assert.match(html, /详情/, 'board 行到了才有「详情」');
  assert.equal(html.includes('正文第一段'), false, '折叠态不渲染报告正文（点开才渲染 MessageRenderer）');
});

test('report_to_user 写的 app.note 没有 taskId 时仍只出一条横幅，正文不渲染', async () => {
  const html = await renderUi(list([entry({ kind: 'app.note', role: 'note', text: '进度：已完成 3/5' })]));

  assert.match(html, /协作任务/, '没有目标 Bot 时横幅降级成中性文案');
  // W-h0 的边界（有意保留）：`report_to_user` 写进 **Bot 的 DM** 的那条 `app.note` 没有 `byTaskId`
  // （DM 不是任何任务的执行会话），没有聚合键就折不进工作卡 → 正文仍然不可见。
  // 带 `taskId` 的 app.note（写进工单会话的进展）已经进卡片、展开能看到正文
  // （`test/web-render-workcard.test.ts` 的「e」）。把 DM 里这条也变成可见，要等 Phase 1 的 C1-d
  // 把 `report_to_user` 改成结构化进展 entry（07-web §3 W-h）。
  assert.equal(html.includes('进度：已完成 3/5'), false, 'app.note 的正文当前不渲染');
});

// ─────────────────────────────────────────────── MessageRenderer（markdown / 高亮）

test('MessageRenderer：markdown 结构、代码块与高亮在无 DOM 环境渲染', async () => {
  const html = await renderUi(
    h(MessageRenderer, {
      content: '## 结论\n\n- 第一点\n- 第二点\n\n```ts\nconst answer = 42;\n```',
    }),
  );

  assert.match(html, /<h2[ >]/, 'markdown 标题');
  assert.match(html, /<li[ >]/, 'markdown 列表');
  // W-b 起高亮走 `PrismLight` + 别名解析：围栏写 `ts`，实际渲染用的是规范名 `typescript`（类名也跟着变）。
  assert.match(html, /language-typescript/, '代码块认出了语言');
  assert.match(html, /answer/, '代码块正文');
  // 高亮把 `const answer = 42;` 拆成了多个 span，所以只断言“有 Prism 的 token span”，不断言整句连续文本。
  assert.match(html, /class="token"/, 'Prism 高亮真的跑了（不是退化成纯文本）');
});

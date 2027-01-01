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

const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');
const { MessageRenderer } = await importWeb<{ MessageRenderer: any }>('features/chat/MessageRenderer');
const { ScheduledReportCard } = await importWeb<{ ScheduledReportCard: any }>('features/board/ScheduledReportCard');
const { stackScheduledReports } = await importWeb<{
  stackScheduledReports: (entries: any[]) => {
    stacks: Map<number, { head: any; older: any[]; olderIndexes: number[] }>;
    folded: Set<number>;
  };
}>('features/chat/lib/scheduled-report-stack');
const { skipReasonLabel } = await importWeb<{ skipReasonLabel: (reason?: string | null) => string }>(
  'lib/scheduleRun',
);
const { foldClientProcessEntries } = await import('../src/runtime/client-entry.js');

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

test('工具卡：没有 taskId 的成功派单（assign_task）不画匿名横幅；开发者视图按普通工具记录显示', async () => {
  const legacy = entry({
    kind: 'pi.tool-result',
    role: 'tool',
    toolName: 'assign_task',
    // 服务端算好的「这是派单」（W-w）：前端不再比对工具名。老 transcript 也一样能拿到 ——
    // `toThreadEntry` 读记录时现算，与写入时间无关。
    isDispatch: true,
    text: '[任务 #t1 已派给 AI对话采集] 干活',
    to: 'bot-b',
    failed: false,
  });

  const hidden = await renderUi(list([legacy], { showTools: false }));
  assert.equal(hidden.includes('已发消息给'), false, '普通视图不再画协作横幅');
  assert.equal(hidden.includes('协作任务'), false, '没有目标 Bot 时也不再画匿名按钮');
  assert.equal(hidden.includes('派发任务'), false, '普通视图不显示工具记录');

  const developer = await renderUi(list([legacy], { showTools: true }));
  assert.match(developer, /派发任务/, '开发者视图按普通工具记录显示，信息不丢');
  assert.equal(developer.includes('已发消息给'), false);
  assert.equal(developer.includes('协作任务'), false);
});

test('工具卡：失败的派单（assign_task）始终显示错误卡', async () => {
  const html = await renderUi(
    list(
      [
        entry({
          kind: 'pi.tool-result',
          role: 'tool',
          toolName: 'assign_task',
          isDispatch: true,
          text: '未知 Bot「bot-missing」，可用：bot-b',
          failed: true,
        }),
      ],
      { showTools: false },
    ),
  );
  assert.match(html, /派发任务/);
  assert.match(html, /失败/);
  assert.equal(html.includes('协作任务'), false);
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

  assert.match(failed, /执行本地命令/, 'bash 的工具名被翻成人话');
  assert.match(failed, /失败/, 'entry.failed → 红色「失败」');
  assert.equal(failed.includes('npm test -- --watch'), false, '折叠态不渲染工具输出');

  const succeeded = await renderUi(
    list([entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'read', text: 'ok', failed: false })]),
  );
  assert.match(succeeded, /读取文件/);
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

test('系统便签（app.note / app.followup-wake / app.webhooks-message）渲染正文，不再伪装成可点击的「协作任务」横幅', async () => {
  const noteHtml = await renderUi(list([entry({ kind: 'app.note', role: 'note', text: '主模型不可用，这个会话用 openai/gpt-5。' })]));
  assert.match(noteHtml, /role="note"/);
  assert.match(noteHtml, /主模型不可用，这个会话用 openai\/gpt-5。/);
  assert.equal(noteHtml.includes('协作任务'), false, '不再显示伪装的「协作任务」横幅');
  assert.equal(noteHtml.includes('<button'), false, '系统便签不可点击（不会弹出空白任务弹窗）');

  const wakeHtml = await renderUi(
    list([
      entry({
        kind: 'app.followup-wake',
        role: 'note',
        text: '跟进提醒',
        standalone: true,
        followupNotice: { reason: '检查分身进展', followUpId: 'fu_1', at: T0 },
      }),
    ]),
  );
  assert.match(wakeHtml, /data-followup-notice=/);
  assert.equal(wakeHtml.includes('data-thread-note'), false);
  assert.match(wakeHtml, /跟进提醒已触发/);
  assert.match(wakeHtml, /检查分身进展/);
  assert.equal(wakeHtml.includes('协作任务'), false);
  assert.equal(wakeHtml.includes('<button'), false);

  const emptyHtml = await renderUi(list([entry({ kind: 'app.note', role: 'note', text: '   ' })]));
  assert.equal(emptyHtml.includes('协作任务'), false);
  assert.equal(emptyHtml.includes('role="note"'), false, '空白 note 不留空行');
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

test('#962 MessageRenderer：正文 @Bot 渲染为可点击标签，不误伤代码、链接、图片 alt 与 URL', async () => {
  const bots = [
    { id: 'bot-zh', name: '助手' },
    { id: 'bot-cpp', name: 'C++' },
    { id: 'bot-en', name: 'bot' },
  ];
  const html = await renderUi(
    h(MessageRenderer, {
      content: [
        '请 @助手 检查，并让 @C++ 复核。',
        '',
        '| 负责 |',
        '| --- |',
        '| @助手 |',
        '',
        '> 引用 @C++',
        '',
        '- 列表 @bot',
        '- **加粗 _@助手_**',
      ].join('\n'),
      allBots: bots,
      onSelectBot: () => {},
    }),
  );

  const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
  assert.equal(buttons.length, 6, `应渲染 6 个 mention 按钮，实际：${html}`);
  assert.match(buttons[0]!, />助手</);
  assert.match(buttons[1]!, />C\+\+</);
  assert.match(buttons[2]!, />助手</);
  assert.match(buttons[3]!, />C\+\+</);
  assert.match(buttons[4]!, />bot</);
  assert.match(buttons[5]!, />助手</);
  assert.doesNotMatch(html, /data-bot-mention-id/, '内部标记属性不应泄漏到 DOM');
  assert.match(html, /<td[^>]*>[\s\S]*?<button\b[^>]*>[\s\S]*?>助手<[\s\S]*?<\/button>[\s\S]*?<\/td>/);
  assert.match(html, /<blockquote[^>]*>[\s\S]*?<button\b[^>]*>[\s\S]*?>C\+\+<[\s\S]*?<\/button>/);
  assert.match(html, /<li[^>]*>[\s\S]*?<button\b[^>]*>[\s\S]*?>bot<[\s\S]*?<\/button>/);
  assert.match(html, /<strong[^>]*>[\s\S]*?<em[^>]*><button\b[^>]*>[\s\S]*?>助手<[\s\S]*?<\/button><\/em><\/strong>/);

  const safeHtml = await renderUi(
    h(MessageRenderer, {
      content: [
        '行内 `@助手` 与 `@C++` 不转',
        '',
        '```text',
        '@助手 @C++',
        '```',
        '',
        '链接 [@助手](https://example.com/@助手) · 引用链接 [@C++][ref] · 图片 ![@助手](https://example.com/pic.png)',
        '裸链接 https://example.com/@助手 与 https://example.com/@C++ · 邮箱 foo@bot.com',
        '',
        '[ref]: https://example.com/@助手 "@bot"',
      ].join('\n'),
      allBots: bots,
      onSelectBot: () => {},
    }),
  );

  const safeButtons = safeHtml.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
  const mentionButtons = safeButtons.filter((btn) => !btn.includes('aria-label="复制代码"'));
  assert.deepEqual(mentionButtons, [], `代码/链接/引用定义/图片 alt/URL 内不应生成 mention 按钮：${safeHtml}`);
  assert.doesNotMatch(safeHtml, /data-bot-mention-id/);
  assert.match(safeHtml, /<code[^>]*>@助手<\/code>/);
  assert.match(safeHtml, /<code[^>]*>@C\+\+<\/code>/);
  assert.match(safeHtml, /<a\b[^>]*href="https:\/\/example\.com\/@(?:%E5%8A%A9%E6%89%8B|助手)"[^>]*>@助手<\/a>/);
  assert.match(safeHtml, /<a\b[^>]*href="https:\/\/example\.com\/@(?:%E5%8A%A9%E6%89%8B|助手)"[^>]*>@C\+\+<\/a>/);
  assert.match(safeHtml, /<img\b[^>]*alt="@助手"/);
  assert.match(safeHtml, /<a\b[^>]*href="mailto:foo@bot\.com"[^>]*>foo@bot\.com<\/a>/);

  const noMatchHtml = await renderUi(
    h(MessageRenderer, {
      content: '你好 @未知智能体，这里没有匹配项。',
      allBots: bots,
      onSelectBot: () => {},
    }),
  );
  assert.doesNotMatch(noMatchHtml, /<button\b/);
  assert.doesNotMatch(noMatchHtml, /data-bot-mention-id/);
});

test('MessageRenderer：仅半角 @ 前缀触发 Bot 提及，裸名与全角 ＠ 不误伤', async () => {
  const bots = [
    { id: 'bot-8rfn', name: '家' },
    { id: 'bot-11', name: '11' },
    { id: 'bot-zh', name: '助手' },
  ];
  const bareHtml = await renderUi(
    h(MessageRenderer, {
      content: '同一商家共 11 个，已经交给助手了，＠家 和 @110 都不算。',
      allBots: bots,
      onSelectBot: () => {},
    }),
  );
  assert.doesNotMatch(bareHtml, /<button\b/, `裸名、全角 ＠ 或词内前缀不应生成 mention 按钮：${bareHtml}`);
  assert.doesNotMatch(bareHtml, /data-bot-mention-id/);
  assert.match(bareHtml, /同一商家共 11 个/);

  const atHtml = await renderUi(
    h(MessageRenderer, {
      content: '@家 在吗？也叫一下 @11',
      allBots: bots,
      onSelectBot: () => {},
    }),
  );
  const buttons = atHtml.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
  assert.equal(buttons.length, 2, `应渲染 2 个 mention 按钮，实际：${atHtml}`);
  assert.match(buttons[0]!, />家</);
  assert.match(buttons[1]!, />11</);
  assert.doesNotMatch(atHtml, /data-bot-mention-id/, '内部标记属性不应泄漏到 DOM');
});

// ────────────────────────────────────── d. 定时汇报卡（S-a / 03-spec-scheduler §2.1）

/** 一条定时汇报（`app.scheduled-report`，字段同 `src/runtime/live-view.ts` 的投影）。 */
const report = (over: Record<string, unknown>): any =>
  entry({
    kind: 'app.scheduled-report',
    role: 'scheduled-report',
    scheduleId: 'sch-1',
    runId: `sr-${seq + 1}`,
    title: '每小时巡检',
    status: 'completed',
    deliver: 'card',
    runAt: T0,
    text: '巡检完成：0 告警',
    ...over,
  });

/** 某个字符串在 HTML 里出现几次（判断“几张卡”）。 */
const count = (html: string, needle: string): number => html.split(needle).length - 1;

/** D281：一串连续 `tool` 折成的一条摘要（客户端投影，不落库）——语义上就是那串工具的替身。 */
const processSummary = (over: Record<string, unknown> = {}): any =>
  entry({
    kind: 'app.process-summary',
    role: 'process-summary',
    text: '',
    processSummary: {
      startSeq: seq + 100,
      endSeq: seq + 103,
      thinkingCount: 0,
      toolCount: 4,
      failedCount: 0,
      toolSamples: [{ toolName: 'bash' }],
    },
    ...over,
  });

test('定时汇报卡：同一计划连续三次汇成一叠，展开后是「此前 2 次」；夹一条 assistant 就断开', async () => {
  const runs = [
    report({ text: '第一次：0 告警' }),
    report({ text: '第二次：0 告警' }),
    report({ text: '第三次：0 告警' }),
  ];

  const html = await renderUi(list(runs));
  assert.equal(count(html, '每小时巡检'), 1, '三张同构的卡收成一叠，只画最后一张（头）');
  assert.equal(html.includes('第一次'), false, '折叠的旧条默认不占正文');
  assert.match(html, /第三次：0 告警/, '头自己的正文照常显示（前 8 行）');
  assert.match(html, /展开此前 2 次/, '折叠了几条写在展开按钮上');
  assert.equal(html.includes('定时任务：'), false, '标题不再带「定时任务：」前缀');

  // 展开态：静态渲染点不了按钮，直接喂受控 prop（同 WorkCard 的测法）。
  const layout = stackScheduledReports(runs);
  assert.equal(layout.stacks.size, 1, '三条同一 scheduleId 的汇报建了一叠');
  assert.equal(layout.folded.size, 2, '其余两条折进头，不再单独成行');
  const stack = [...layout.stacks.values()][0];
  assert.equal(stack.head.text, '第三次：0 告警', '头是最后一条');
  const expandedHtml = await renderUi(
    h(ScheduledReportCard, { entry: stack.head, older: stack.older, expanded: true }),
  );
  assert.match(expandedHtml, /此前 2 次/);
  assert.match(expandedHtml, /第一次：0 告警/, '展开后每条旧汇报一行');
  assert.match(expandedHtml, /第二次：0 告警/);
  assert.match(expandedHtml, /已完成/, '归并行带状态词');

  // 中间夹一条 assistant：对话把两次汇报隔开了，不归并。
  const split = await renderUi(
    list([
      report({ text: '第一次：0 告警' }),
      entry({ kind: 'pi.assistant', role: 'assistant', text: '收到，我看一下' }),
      report({ text: '第二次：0 告警' }),
    ]),
  );
  assert.equal(count(split, '每小时巡检'), 2, '夹了 assistant 就是两张卡');
});

test('定时汇报卡：中间夹一条 process-summary（D281 的 tool 摘要）仍归并成一叠', async () => {
  const runs = [
    report({ text: '第一次：0 告警' }),
    processSummary(),
    report({ text: '第二次：0 告警' }),
  ];

  const layout = stackScheduledReports(runs);
  assert.equal(layout.stacks.size, 1, '摘要只是背景，不该把同一计划的两次汇报拆成两张卡');
  const stack = [...layout.stacks.values()][0];
  assert.equal(stack.headIndex, 2, '头仍是最后一条汇报');
  assert.deepEqual(stack.olderIndexes, [0], '更早那次折进头');
  assert.equal(layout.folded.has(0), true, '旧汇报的下标在 folded 里');
  assert.equal(layout.folded.has(1), false, '摘要本身和 tool 一样是背景，不折进汇报叠');

  const html = await renderUi(list(runs));
  assert.equal(count(html, '每小时巡检'), 1, '两张汇报卡收成一叠');
  assert.match(html, /展开此前 1 次/);
  assert.match(html, /第二次：0 告警/, '头自己的正文照常显示');
});

/**
 * #744：是否达到折叠阈值（`PROCESS_FOLD_MIN_ENTRIES`）不该影响归并。
 * 纯思考条目的 `role` 仍是 `assistant`（`text` 为空、`thinking` 非空），按 role 列白名单会把它当成断点。
 */
const pureThinking = (over: Record<string, unknown> = {}): any =>
  entry({ kind: 'pi.assistant', role: 'assistant', text: '', thinking: '先读一下看板状态', ...over });

const toolStep = (command: string): any =>
  entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: command, failed: false });

test('定时汇报卡：阈值下（过程没折成摘要）仍归并成一叠（#744）', async () => {
  const process = [pureThinking(), toolStep('curl -s /api/board'), toolStep('cat /tmp/report.json')];
  // 走服务端真实的折叠函数：3 条过程未达阈值，原样返回（不会生成 process-summary）。
  const raw = foldClientProcessEntries([
    report({ text: '第一次：0 告警' }),
    ...process,
    report({ text: '第二次：0 告警' }),
  ]);
  assert.equal(raw.length, 5, '3 条过程没到阈值，服务端不折叠');
  assert.equal(raw[1].role, 'assistant', '纯思考条目原样保留 assistant 角色');
  assert.equal(raw.some((item) => item.role === 'process-summary'), false, '没有摘要条目');

  const layout = stackScheduledReports(raw);
  assert.equal(layout.stacks.size, 1, '过程没折叠时，两次汇报仍是一叠');
  const stack = [...layout.stacks.values()][0];
  assert.equal(stack.headIndex, 4, '头是最后一条汇报');
  assert.deepEqual(stack.olderIndexes, [0], '更早那次折进头');
  assert.equal(layout.folded.has(0), true, '旧汇报的下标在 folded 里');
  for (const index of [1, 2, 3]) {
    assert.equal(layout.folded.has(index), false, `过程条目 ${index} 只是背景，不折进汇报叠`);
  }

  const html = await renderUi(list(raw));
  assert.equal(count(html, '每小时巡检'), 1, '阈值下也只画一张汇报卡');
  assert.match(html, /展开此前 1 次/);
  assert.match(html, /第二次：0 告警/, '头自己的正文照常显示');

  // 同一份过程再加一条：到达阈值、折成 process-summary，归并结果必须不变。
  const folded = foldClientProcessEntries([
    report({ text: '第一次：0 告警' }),
    ...process,
    toolStep('jq . /tmp/report.json'),
    report({ text: '第二次：0 告警' }),
  ]);
  assert.equal(folded.length, 3, '4 条过程到达阈值，折成一条摘要');
  assert.equal(folded[1].role, 'process-summary', '摘要角色是 process-summary');
  const foldedLayout = stackScheduledReports(folded);
  assert.equal(foldedLayout.stacks.size, 1, '折了之后照样是一叠');
  assert.deepEqual([...foldedLayout.stacks.keys()], [2], '头仍是最后一条汇报');
  assert.equal(count(await renderUi(list(folded)), '每小时巡检'), 1, '折叠态也只画一张汇报卡');

  // 列表 / SSE 的投影会丢掉思考正文、只留 `thinkingChars`（D264）：判据必须同样认过程。
  const compact = stackScheduledReports([
    report({ text: '第一次：0 告警' }),
    pureThinking({ thinking: '', thinkingChars: 42 }),
    toolStep('curl -s /api/board'),
    toolStep('cat /tmp/report.json'),
    report({ text: '第二次：0 告警' }),
  ]);
  assert.equal(compact.stacks.size, 1, '只带 thinkingChars 的思考条目同样是背景');
});

test('定时汇报卡：中间夹一条普通助手正文仍必须断开（内容不是背景）', async () => {
  const runs = [
    report({ text: '第一次：0 告警' }),
    entry({ kind: 'pi.assistant', role: 'assistant', text: '收到，我看一下', thinking: '顺手记一笔' }),
    report({ text: '第二次：0 告警' }),
  ];

  const layout = stackScheduledReports(runs);
  assert.equal(layout.stacks.size, 0, '有正文的 assistant 是内容，不穿透');
  assert.equal(layout.folded.size, 0, '两张汇报都不折');
  const html = await renderUi(list(runs));
  assert.equal(count(html, '每小时巡检'), 2, '必须画两张独立卡');
});

test('定时汇报卡：四态状态词、送达行与跟进按钮（旧 entry 没有 deliver 就都没有）', async () => {
  const failedHtml = await renderUi(list([report({ status: 'failed', text: '失败原因：模型超时' })]));
  assert.match(failedHtml, /没完成/, 'failed → 没完成');
  assert.match(failedHtml, /border-rose/, '失败是红边');
  assert.equal(count(failedHtml, 'data-follow'), 0, '只有成功的 card 才有跟进按钮');

  assert.match(await renderUi(list([report({ status: 'timeout' })])), /超时/);
  assert.match(await renderUi(list([report({ status: 'cancelled' })])), /已停止/);

  // 标题：`{title} · {M月D日 HH:mm}`，时间按计划时区（T0 = 2023-11-14T22:13:20Z → 上海 11月15日 06:13）。
  const cardHtml = await renderUi(
    list([report({})], { schedules: [{ id: 'sch-1', timezone: 'Asia/Shanghai' }] }),
  );
  assert.match(cardHtml, /每小时巡检 · 11月15日 06:13/, '标题带计划时区的时间');
  assert.match(cardHtml, /直接送到聊天/, 'deliver=card 的送达行');
  assert.equal(count(cardHtml, 'data-follow'), 1, '成功的 card 有跟进按钮');

  const wakeHtml = await renderUi(list([report({ deliver: 'wake' })]));
  assert.match(wakeHtml, /送到聊天并让 Bot 跟进/);
  assert.equal(count(wakeHtml, 'data-follow'), 0, 'wake 已经在跑完后叫醒过了，不再给按钮');

  // 旧 entry：没有 `deliver` → 送达行和跟进按钮都不渲染。
  const legacyHtml = await renderUi(list([report({ deliver: undefined })]));
  assert.equal(legacyHtml.includes('直接送到聊天'), false);
  assert.equal(legacyHtml.includes('送到聊天并让 Bot 跟进'), false);
  assert.equal(count(legacyHtml, 'data-follow'), 0);
});

test('定时汇报卡：正文 9 行才有「展开剩余」，8 行及以下没有', async () => {
  const body = (n: number): string =>
    Array.from({ length: n }, (_, i) => `第 ${i + 1} 行：一切正常`).join('\n');

  const nine = await renderUi(list([report({ text: body(9) })]));
  assert.match(nine, /展开剩余/);
  assert.equal(nine.includes('第 9 行'), false, '默认只显示前 8 行');
  assert.match(nine, /第 8 行/);

  const eight = await renderUi(list([report({ text: body(8) })]));
  assert.equal(eight.includes('展开剩余'), false, '8 行及以下不出现「展开剩余」');
  assert.match(eight, /第 8 行/, '8 行全都显示');
});

test('运行记录的跳过原因：skipped 不是失败，原因是人话', () => {
  assert.equal(skipReasonLabel('overlap'), '上一次还在跑，这次跳过');
  assert.equal(skipReasonLabel('restart-miss'), '停机超过 15 分钟，这次不补跑');
  assert.equal(skipReasonLabel(null), '这次跳过');
  assert.equal(skipReasonLabel('未来的新原因'), '这次跳过', '不认识的 reason 不编造');
});

test('用户长消息默认折叠并带「展开」按钮，短消息不折叠', async () => {
  const shortHtml = await renderUi(list([entry({ role: 'user', text: '帮我查一下今天的状态' })]));
  assert.equal(shortHtml.includes('aria-expanded'), false, '短消息不显示展开按钮');

  const longLines = Array.from({ length: 8 }, (_, i) => `${i + 1}. 这是第 ${i + 1} 条长消息内容`).join('\n');
  const longHtml = await renderUi(list([entry({ role: 'user', text: longLines })]));
  assert.match(longHtml, /aria-expanded="false"/, '多行长消息默认折叠');
  assert.match(longHtml, />展开</);

  const longSingleParagraph = '这是一段非常长的连续文本内容，'.repeat(25);
  const longParaHtml = await renderUi(list([entry({ role: 'user', text: longSingleParagraph })]));
  assert.match(longParaHtml, /aria-expanded="false"/, '超长单段消息也默认折叠');
});

test('纯图片消息（无文本 + 附件）渲染正常：不冒出 < /event> 残留文本气泡，单图采用固定宽高+object-cover且容器防溢出', async () => {
  const { cleanUserMessageText } = await import('../src/runtime/live-view.js');

  // 模拟真实存储格式（包含用户前缀信封与附件引导语）
  const rawModelNote = `< event kind="user_message" sender="human_user" time="2026/11/17 12:27:00 周二" timezone="Asia/Shanghai">

< /event>

这些文件已经在磁盘上。文本和图片可用 read 按路径读取。
- 图片 Screenshot_2026.webp（image/webp，64.2 KB）：/home/user/.pi-bot/uploads/Screenshot_2026.webp`;

  const cleanedText = cleanUserMessageText(rawModelNote);
  assert.equal(cleanedText, '', '清洗后文本为空串，不残留闭合标签');

  const html = await renderUi(
    list([
      entry({
        role: 'user',
        text: cleanedText,
        attachments: [{ name: 'Screenshot_2026.webp', kind: 'image', url: '/api/uploads/Screenshot_2026.webp' }],
      }),
    ]),
  );

  // 1. 断言绝对不出现 < /event> 文本残行或气泡
  assert.equal(html.includes('&lt; /event&gt;'), false, 'HTML 中不包含编码后的 < /event>');
  assert.equal(html.includes('&lt;/event&gt;'), false, 'HTML 中不包含编码后的 </event>');
  assert.equal(html.includes('< /event>'), false, 'HTML 中不包含 < /event>');
  assert.equal(html.includes('</event>'), false, 'HTML 中不包含 </event>');

  // 2. 断言图片缩略图存在，且单图 <img> class 必须同时包含确定像素宽高与 object-cover，不含 max-w-[min(、object-contain、w-auto
  const imgMatch = html.match(/<img[^>]+src="\/api\/uploads\/Screenshot_2026\.webp"[^>]+class="([^"]*)"/);
  assert.ok(imgMatch, '找到单图 img 标签');
  const imgClass = imgMatch[1];
  assert.match(imgClass, /w-36 h-36\s+sm:w-40 sm:h-40\s+object-cover/, '单图 img 包含固定像素宽高与 object-cover');
  assert.equal(imgClass.includes('max-w-[min('), false, '单图 img 不含 max-w-[min(');
  assert.equal(imgClass.includes('object-contain'), false, '单图 img 不含 object-contain');
  assert.equal(imgClass.includes('w-auto'), false, '单图 img 不含 w-auto');
  assert.equal(imgClass.includes('h-auto'), false, '单图 img 不含 h-auto');
  assert.equal(imgClass.includes('max-h-'), false, '单图 img 不含 max-h-*');

  // 3. 消息行容器与附件容器带 min-w-0 max-w-full 防溢出约束
  assert.match(html, /class="[^"]*group flex flex-col items-end gap-1\.5 min-w-0 max-w-full[^"]*"/, '用户消息行容器带 min-w-0 max-w-full');
  assert.match(html, /class="[^"]*min-w-0[^"]*"/, 'AttachmentList 外层容器带 min-w-0');
  assert.match(html, /class="[^"]*max-w-\[var\(--user-bubble-max-w,min\(85%,600px\)\)\][^"]*"/, 'AttachmentList 外层容器带统一最大宽度上限');
});

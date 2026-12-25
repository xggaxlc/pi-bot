/**
 * #638：历史话题查看器要跟主窗口同一套可见性判据 —— 独立的 `/skill:<name>`（正文为空）不能整个消失。
 *
 * 病根：`#634` 把斜杠指令从正文里剥进 `entry.slashCommand` 之后，`TopicHistoryDialog` 自己那份
 * `entry.text?.trim()` 判空没跟上：正文空了就被当空条目过滤，徽章根本没机会渲染，而主窗口看得见。
 *
 * 怎么测：
 *  1. 判据本身：`isTopicHistoryVisible`（历史弹窗直接调用它）与 `shouldRenderChatEntry`（主窗口用的）
 *     对同一组 user / assistant / bot-file 条目必须给出**一致**结论 —— 这就是 issue 建议的「统一判断」；
 *  2. 真的画出来：用 `react-test-renderer` 真挂 `TopicHistoryDialog`（fetch 桩喂一页历史），
 *     断言独立命令那一条的徽章在树上、空 user 条目不画；不是读源码。
 *
 * 负对照（已手工跑过，报告里贴了输出）：`TopicHistoryDialog` 还原成 `origin/master` 版本后，
 * 「历史弹窗真渲染」那条立刻变红（徽章一个也没有），前面几条纯判据仍然绿 —— 说明这条真渲染断言
 * 才是钉住 #638 的那一条。
 */
import assert from 'node:assert/strict';
import module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { h, importWeb, preloadMarkdownRuntime } from './helpers/web.js';
import { installMinimalDom, renderElement, renderer } from './helpers/web-render.js';

const { isTopicHistoryVisible, shouldRenderChatEntry } = await importWeb<{
  shouldRenderChatEntry: (entry: any, options?: { showThinking?: boolean }) => boolean;
  isTopicHistoryVisible: (entry: any, options?: { showThinking?: boolean; showTools?: boolean }) => boolean;
}>('features/chat/entry/rowModel');
const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');

const skillDemo = { kind: 'skill', name: 'demo', raw: '/skill:demo' };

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

const assistantEntry = (overrides: Record<string, unknown>): any => ({
  id: 'a1',
  conversationId: 'c1',
  kind: 'app.chat',
  role: 'assistant',
  text: '',
  ts: 1_700_000_000_000,
  seq: 2,
  ...overrides,
});

const botFileEntry = (overrides: Record<string, unknown>): any => ({
  id: 'f1',
  conversationId: 'c1',
  kind: 'app.bot-file',
  role: 'bot-file',
  text: '',
  ts: 1_700_000_000_000,
  seq: 3,
  ...overrides,
});

// ------------------------------------------------------------------ 判据一致性

test('#638 历史与主窗口对同一组 user / assistant / bot-file 条目给出完全一致的结论', () => {
  const cases: Array<{ label: string; entry: any }> = [
    { label: '独立 /skill', entry: userEntry({ text: '', slashCommand: skillDemo }) },
    { label: '带正文 /skill', entry: userEntry({ text: 'summarize notes', slashCommand: skillDemo }) },
    { label: '空 user', entry: userEntry({ text: '' }) },
    { label: '带正文 user', entry: userEntry({ text: '你好' }) },
    { label: '只有附件的 user', entry: userEntry({ text: '', attachments: [{ name: 'a.png', kind: 'image' }] }) },
    { label: '只有思考的 assistant', entry: assistantEntry({ thinking: '想一想' }) },
    { label: '空 assistant', entry: assistantEntry({ text: '   ' }) },
    { label: '报错的 assistant', entry: assistantEntry({ error: '模型挂了' }) },
    { label: '带附件的 bot-file', entry: botFileEntry({ attachments: [{ name: 'r.pdf', kind: 'file' }] }) },
    { label: '只有说明文字的 bot-file', entry: botFileEntry({ text: '这是你的文件' }) },
    { label: '空 bot-file', entry: botFileEntry({}) },
  ];

  for (const { label, entry } of cases) {
    for (const showThinking of [true, false]) {
      assert.equal(
        isTopicHistoryVisible(entry, { showThinking, showTools: false }),
        shouldRenderChatEntry(entry, { showThinking }),
        `历史与主窗口的判据漂了：${label}（showThinking=${showThinking}）`,
      );
    }
  }
});

test('#638 历史弹窗保留自己的两条差异：不画 divider，关掉工具时不画工具行', () => {
  const divider = { id: 'd1', conversationId: 'c1', kind: 'app.compaction', role: 'divider', text: '', ts: 1 };
  assert.equal(isTopicHistoryVisible(divider, { showTools: true }), false);

  const tool = {
    id: 't1',
    conversationId: 'c1',
    kind: 'app.chat',
    role: 'tool',
    toolName: 'bash',
    text: 'ok',
    ts: 1,
  };
  assert.equal(isTopicHistoryVisible(tool, { showTools: false }), false, '关掉工具时历史不画工具行');
  assert.equal(isTopicHistoryVisible(tool, { showTools: true }), true);

  // 其它结构化行（一行摘要）原本就是「有就画」，不能被统一判据顺手改掉。
  assert.equal(
    isTopicHistoryVisible({ id: 'n1', conversationId: 'c1', kind: 'app.note', role: 'note', text: '', ts: 1 } as any, {
      showTools: false,
    }),
    true,
  );
  assert.equal(
    isTopicHistoryVisible(
      { id: 'k1', conversationId: 'c1', kind: 'app.task-card', role: 'task-card', text: '', ts: 1 } as any,
      { showTools: false },
    ),
    true,
  );
});

test('#638 独立的斜杠命令判为可见，空 user 条目判为不可见', () => {
  assert.equal(shouldRenderChatEntry(userEntry({ text: '', slashCommand: skillDemo })), true, '主窗口：徽章就是内容');
  assert.equal(
    isTopicHistoryVisible(userEntry({ text: '', slashCommand: skillDemo }), { showThinking: true, showTools: false }),
    true,
    '历史：同样要可见',
  );
  assert.equal(isTopicHistoryVisible(userEntry({ text: '' }), { showThinking: true, showTools: false }), false);
});

test('#638 分页与 `alignSendFileEntries` 不会把「只有 slashCommand」的条目当空丢掉', async () => {
  const { cutTopicEntries } = await importWeb<{
    cutTopicEntries: <T extends { id: string; kind?: string }>(
      list: readonly T[],
      nextTopicId: string | null | undefined,
      alreadyHasContent: boolean,
    ) => { entries: T[]; stopped: boolean };
  }>('lib/topicBoundary');
  const { alignSendFileEntries } = await importWeb<{
    alignSendFileEntries: <T extends any>(entries: readonly T[]) => T[];
  }>('lib/processGroup');

  const slashOnly = userEntry({ id: 'p1', seq: 1, text: '', slashCommand: skillDemo });
  const reset = { id: 'p2', kind: 'pi.reset', conversationId: 'c1', role: 'system', text: '', seq: 2 };
  const nextTopicHead = userEntry({ id: 'p3', seq: 3, text: '下一段的第一条' });

  // 1. 独立命令算「本段已有内容」：段内后续出现的 `pi.reset` 就是下一段，必须截断。
  //    （若把它当空，`pi.reset` 会被并进同一段，历史里会多画出下一段的内容。）
  const cut = cutTopicEntries([slashOnly, reset, nextTopicHead], null, false);
  assert.deepEqual(cut.entries.map((entry: any) => entry.id), ['p1'], '独立命令是内容，`pi.reset` 才截断');
  assert.equal(cut.stopped, true);

  // 2. 服务端给了 `nextTopicId` 时按它截断，独立命令留在本段。
  const cutByNext = cutTopicEntries([slashOnly, nextTopicHead], 'p3', false);
  assert.deepEqual(cutByNext.entries.map((entry: any) => entry.id), ['p1']);
  assert.equal(cutByNext.stopped, true);

  // 3. `alignSendFileEntries` 只重排 send_file 那一类产物，独立命令既不被丢也不换位置。
  const aligned = alignSendFileEntries([
    slashOnly,
    { id: 'p4', kind: 'app.task-card', role: 'task-card', text: '任务', seq: 4 },
  ] as any[]);
  assert.deepEqual(aligned.map((entry: any) => entry.id), ['p1', 'p4']);
});

// ------------------------------------------------------------------ 真渲染

/**
 * 把 `@radix-ui/react-dialog` 换成直通替身（`test/helpers/renderer-dialog-stub.mjs`）。
 *
 * `installSsrDialogPortal()` 那份替身是给 `renderToStaticMarkup` 的：它仍然是**真** Radix 组件，只把 Portal
 * 拉平。`react-test-renderer` 会真跑 effect，真 Radix 的 Content 一挂载就去摸 `window.getComputedStyle` /
 * `document.body.getAttribute` / `createTextNode`，没有 jsdom 直接抛 —— 弹窗一条也画不出来。
 *
 * `module.registerHooks` 是**进程内**的（`node:test` 每个文件一个子进程），所以这段只影响本文件；
 * 因为模块缓存也是进程级的，注册必须发生在 import 弹窗模块**之前**。
 */
function installPassthroughDialog(): () => void {
  const stubUrl = pathToFileURL(path.join(path.dirname(new URL(import.meta.url).pathname), 'helpers', 'renderer-dialog-stub.mjs'))
    .href;
  // 先确认替身真的在：拼错路径时 `resolve` 会返回一个不存在的 url，报错信息离病根很远。
  assert.ok(stubUrl.includes('renderer-dialog-stub.mjs'));
  assert.equal(typeof module.registerHooks, 'function', '需要 Node 的 module.registerHooks（Node 24 才有）');
  const hook = module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@radix-ui/react-dialog') return { url: stubUrl, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  return () => hook.deregister();
}

/** 历史分页接口的桩：只回一页，`prevCursor` 为 null（读到这里就到底）。 */
const requests: string[] = [];

function installHistoryFetch(entries: any[]): () => void {
  const original = globalThis.fetch;
  requests.length = 0;
  (globalThis as unknown as Record<string, unknown>).fetch = async (input: any) => {
    requests.push(String(input));
    const body = { entries, prevCursor: null, nextCursor: null };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return () => {
    (globalThis as unknown as Record<string, unknown>).fetch = original;
  };
}

/**
 * 等到弹窗真的发出历史请求，并用 `act` 把后续 `setEntries` 等状态更新提交完再断言。
 * 不用固定 sleep：CI 高负载时固定 60ms 会偶发不够；上限 2s 内没发出请求则由下面的原断言报错。
 */
async function waitForHistoryRequest(): Promise<void> {
  await renderer.act(async () => {
    for (let i = 0; i < 200 && requests.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });
}

test('#638 历史弹窗真渲染：独立 `/skill` 出徽章、空 user 条目不出行、助手正文照旧在', async () => {
  const pageEntries = [
    userEntry({ id: 'h1', seq: 1, text: '', slashCommand: skillDemo }),
    userEntry({ id: 'h2', seq: 2, text: '' }),
    assistantEntry({ id: 'h3', seq: 3, text: '好的，我来处理。' }),
  ];

  const restoreDom = installMinimalDom();
  const restoreDialog = installPassthroughDialog();
  const restoreFetch = installHistoryFetch(pageEntries);
  let rendered: ReturnType<typeof renderElement> | undefined;
  try {
    // 注册 hook 之后才 import：这份 import 拿到的 Dialog 已经是直通替身。
    await preloadMarkdownRuntime();
    const { TopicHistoryDialog } = await importWeb<{ TopicHistoryDialog: any }>('features/sidebar/TopicHistoryDialog');

    rendered = renderElement(
      h(
        TooltipProvider,
        null,
        h(TopicHistoryDialog, {
          open: true,
          onOpenChange: () => {},
          conversationId: 'c1',
          topic: {
            id: 'h1',
            index: 1,
            startedAt: 1_700_000_000_000,
            entryCount: pageEntries.length,
            preview: 'demo',
            isCurrent: false,
          },
          allBots: [],
          // 与生产默认一致：历史里默认不画工具行。
          showTools: false,
          showThinking: true,
        }),
      ),
    );
    await waitForHistoryRequest();

    assert.ok(requests.length > 0, '弹窗必须真的去拉这一页（否则后面几条断言什么都没证明）');
    const json = rendered.json();
    // `toJSON()` 是 JSON 形态（`"data-user-slash-command":"skill"`），不是 SSR 的 HTML 属性写法。
    assert.ok(json.includes('"data-user-slash-command":"skill"'), '独立 /skill 要画徽章（#638）');
    assert.ok(json.includes('"demo"'), '徽章上写的是命令名');
    assert.ok(json.includes('好的，我来处理。'), '助手正文照旧渲染');
    assert.equal(json.includes('该话题没有可显示的内容'), false, '有内容时不该出现空态');

    // 空 user 条目（既没正文也没指令）仍然被过滤：整棵树里只有一条斜杠徽章。
    // （`data-chat-entry` 只挂在 Bot 侧的行上，用户气泡没有这个属性，所以徽章数是用户行的可靠计数。）
    const badges = rendered.root.findAll(
      (candidate: any) => typeof candidate.props?.['data-user-slash-command'] === 'string',
    );
    assert.equal(badges.length, 1, '只该有那一条 /skill，h2 是空条目不该画');
    const botRowIds = Array.from(rendered.root.findAll((candidate: any) => Boolean(candidate.props?.['data-chat-entry'])))
      .map((candidate: any) => String(candidate.props['data-chat-entry']));
    assert.deepEqual(botRowIds, ['h3'], '助手那一行照旧渲染');
  } finally {
    // 先卸载（Radix Tooltip 卸载时还会摸 `window`），再撤桩与 hook。
    rendered?.unmount();
    restoreFetch();
    restoreDialog();
    restoreDom();
  }
});

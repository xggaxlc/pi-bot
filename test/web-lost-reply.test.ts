import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';
import {
  findCalls,
  findAll,
  findEventListenerHandler,
  findFirst,
  parseWebSource,
  textOf,
} from './helpers/web-ast.js';

/**
 * 「页面刚打开就发消息，助手回复已落库、页面一直停在『正在生成回复…』」（PR #275 / D206 撞出的现场，W-q / D211）。
 *
 * 这里喂的是**实测的事件时序**（真浏览器 + 脚本化模型打出来的 console 时间线），不是编的：
 *
 * ```
 * onStart  3540  切 Bot → 窗口清空，发 GET /api/threads/:cid
 * post     3680  用户按 Enter → POST 先回，conversationId 到手
 * open     3682  客户端这才建 SSE
 * snapshot 3690  entries=[user]，live.running=true
 * entries  3749  ← 助手回复经 SSE 到达（pi.assistant, seq 6）
 * live     3751  running=true
 * live     3755  running=false
 * onLoaded 3759  ← 140ms 之前发出的首屏加载这才回来：entries=[user]，live.running=true
 * ```
 *
 * 最后一行把已经显示过的回复擦掉、把「正在生成回复…」按回去，而 `runtime.db` 里那条 `pi.assistant` 一直都在。
 * 5 次里 2 次，打字几秒的人工踩不到，机器和手快的用户会。
 */

const { transcriptWatermark, catchUpCursor, catchUpPath, applyTranscriptEntries, applyTranscriptLoad, applyTranscriptTopicWindow, CATCH_UP_LIMIT, earlierPath, EARLIER_PAGE } =
  await importWeb<any>('lib/transcriptSync');

const DM = 'c1';

type Entry = {
  id: string;
  conversationId: string;
  kind: string;
  role: string;
  text: string;
  ts: number;
  seq: number;
};

const entry = (over: Partial<Entry> & { id: string; seq: number }): Entry => ({
  conversationId: DM,
  kind: 'app.chat',
  role: 'user',
  text: 'ping',
  ts: 1_700_000_000_000,
  ...over,
});

/** 用户那条（seq 4）与助手回复（seq 6）：seq = entry id，与 `live-view.ts` 的 `toThreadEntry` 同口径。 */
const userEntry = entry({ id: '4', seq: 4, role: 'user', kind: 'app.chat', text: 'ping' });
const replyEntry = entry({ id: '6', seq: 6, role: 'assistant', kind: 'pi.assistant', text: 'smoke-ok' });

const live = (running: boolean) => ({ conversationId: DM, running, partial: '', tools: [] });

const emptyWindow = () => ({ entries: [] as Entry[], truncated: false, live: null as any });

const ids = (window: { entries: Entry[] }) => window.entries.map((item) => item.id);

/** 服务端 cursor 的口径（`src/routes/threads.ts` 的 `decodeHistoryCursor`）：base64url 的 `{after, order}`。 */
const decodeRawCursor = (raw: string): { after: number; order?: string } => {
  const padded = raw.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(raw.length / 4) * 4, '=');
  return JSON.parse(atob(padded));
};

const cursorOf = (path: string): { after: number; order?: string } =>
  decodeRawCursor(new URL(path, 'http://pi-bot.test').searchParams.get('cursor') ?? '');

// ------------------------------------------------------------------ 正控 A：实测时序

test('迟到的首屏加载不许擦掉已经经 SSE 到达的助手回复', () => {
  // t+10ms snapshot：只有用户那条，正在生成
  let window: any = applyTranscriptEntries(emptyWindow(), [userEntry], 1010).window;
  window = { ...window, live: live(true) };
  // t+69ms 助手回复经 SSE 到达
  window = applyTranscriptEntries(window, [replyEntry], 1069).window;
  // t+75ms live：这一轮结束了
  window = { ...window, live: live(false) };
  // t+79ms 140ms 之前发出的首屏加载这才回来（它读到的是更早的库）
  window = applyTranscriptLoad(window, { conversationId: DM, entries: [userEntry], truncated: false, live: live(true) }, DM, 1079);

  assert.deepEqual(ids(window), ['4', '6'], '助手回复必须还在：整表替换就是本 bug 的形状');
  assert.equal(window.entries[1].text, 'smoke-ok');
  assert.equal(window.live?.running, false, '「正在生成回复…」不许被一次更早的读按回来');
});

test('反控：SSE 还没说话时，首屏加载的 live 必须照写（否则切 Bot 后运行指示丢失）', () => {
  const window = applyTranscriptLoad(
    emptyWindow(),
    { conversationId: DM, entries: [userEntry], truncated: false, live: live(true) },
    null,
    1000,
  );
  assert.equal(window.live?.running, true, '没有 SSE 当前态时它是 live 的唯一来源');
  assert.deepEqual(ids(window), ['4']);
});

// ------------------------------------------------------------------ 正控 B：connected 之后按 seq 补拉

test('connected 之后按本地水位补拉，断线期间落库的 pi.assistant 会渲染出来', () => {
  // 断线前窗口里只有用户那条；SSE 断着，回复那条事件谁也没收到。
  const before: any = { ...emptyWindow(), entries: [userEntry], live: live(true) };
  const watermark = transcriptWatermark(before.entries);
  assert.equal(watermark, 4, '补拉起点 = 已经渲染到的最大 seq');

  // 服务端只回 seq > 4 的那些（这里就是那条助手回复）
  const page = { entries: [replyEntry], prevCursor: null };
  const after = applyTranscriptEntries(before, page.entries, 2000).window;

  assert.deepEqual(ids(after), ['4', '6']);
  assert.equal(after.entries[1].role, 'assistant');
});

test('反控：补拉是增量的（cursor 带 after + 只取一页），不是整页重拉', () => {
  const path = catchUpPath(DM, 4);
  assert.match(path, /^\/api\/threads\/c1\/entries\?/);
  assert.deepEqual(cursorOf(path), { after: 4, order: 'ascending' }, '必须从本地水位往新读，不是从头重拉');
  assert.deepEqual(decodeRawCursor(catchUpCursor(9)), { after: 9, order: 'ascending' });
  assert.equal(new URL(path, 'http://pi-bot.test').searchParams.get('limit'), String(CATCH_UP_LIMIT));
  // 后续页用服务端给的 `prevCursor` 原样带回去，不再自己造 after
  const next = catchUpPath(DM, 0, 'server-given-prev-cursor');
  assert.equal(new URL(next, 'http://pi-bot.test').searchParams.get('cursor'), 'server-given-prev-cursor');
});

test('反控：补拉重复送达 / 带着已经显示过的那条，都不许出现两条一样的', () => {
  let window: any = { ...emptyWindow(), entries: [userEntry, replyEntry], live: live(false) };
  // 服务端把已经显示过的那条也带回来了（边界重叠），并且同一页因为重连被送了两遍
  const page = [userEntry, replyEntry];
  window = applyTranscriptEntries(window, page, 3000).window;
  window = applyTranscriptEntries(window, page, 3001).window;

  assert.deepEqual(ids(window), ['4', '6'], '按 id 去重：不是把新条目追加在后面');
  assert.equal(window.entries.length, 2);
});

test('水位忽略乐观气泡（seq 是 MAX_SAFE_INTEGER），否则补拉永远返回空', () => {
  const optimistic = entry({ id: 'temp-1700000000000', seq: Number.MAX_SAFE_INTEGER, role: 'user' });
  assert.equal(transcriptWatermark([userEntry, optimistic]), 4);
  assert.equal(transcriptWatermark([]), 0);
});

// ------------------------------------------------------------------ 接线：规则真的在 App / useAppEvents 里被调用

const EVENTS = 'app/useAppEvents.ts';
const CONNECTED = 'app/events/systemHandlers.ts';
const APP = 'app/App.tsx';

function connectedHandler() {
  const wired = findEventListenerHandler(EVENTS, 'connected');
  assert.ok(wired !== undefined, `${EVENTS} 里找不到 es.addEventListener('connected', …)`);
  assert.equal(
    findCalls(wired.handler, 'handleConnected').length,
    1,
    'connected 监听必须把事件交给 handleConnected（注册留在 useAppEvents，逻辑在 events/）',
  );
  const fn = findFirst(
    parseWebSource(CONNECTED),
    'FunctionDeclaration',
    (node) => node.id?.name === 'handleConnected',
  );
  assert.ok(fn, `${CONNECTED} 里找不到 function handleConnected`);
  return fn;
}

test('App 的 connected 处理器对首连也补拉看板（不许再当成握手跳过）', () => {
  // D226：调用顺序与「在哪个回调里」都用 AST 看，不再切 900 个字符的源码窗口 —— 那个窗口一挪就切到隔壁处理器。
  const handler = connectedHandler();

  const catchUp = findCalls(handler, 'catchUpTranscriptRef.current');
  assert.equal(catchUp.length, 1, 'connected 里必须恰好补拉一次（catchUpTranscriptRef.current(conversationId)）');
  assert.equal(
    textOf(CONNECTED, catchUp[0].arguments?.[0]).replace(/\s+/g, ''),
    'conversationId',
    '补拉要带上当前会话',
  );

  assert.equal(findCalls(parseWebSource(APP), 'useAppEvents').length, 1, 'App.tsx 必须挂载 useAppEvents（且只挂一次）');
});

/**
 * #649：**首连不许再早退**。
 *
 * 这条替代了原来那个「补拉排在 `if (first) return;` 之前」的断言（那个守卫本身已被删掉）：
 * 首连早退时看板只能靠挂载期那一发，而服务端 `/api/events` 的初始化窗口会丢 `task` / `approval` 帧，
 * 而挂载那一发必然早于窗口结束 —— 两条路同时断，审批/工单卡片要等到下一次重连才出现。
 *
 * 结构与行为两半都钉着：这里钉「`connected` 处理器里无条件调一次 `loadTasksAndApprovals()`」，
 * 行为那一半在 `test/init-window-board-catchup.test.ts`（真连一条 SSE，窗口里真落一条审批）。
 */
test('#649：connected 处理器不再按「首连」早退，且恰好补拉一次看板', () => {
  const handler = connectedHandler();

  // 反控：`if (first && isReconnect) {…}` + `if (first) return;` 那一对的形状必须彻底消失。
  const earlyReturn = findFirst(
    handler,
    'IfStatement',
    (node) => node.consequent?.type === 'ReturnStatement' && textOf(CONNECTED, node.test) === 'first',
  );
  assert.equal(earlyReturn, undefined, '`if (first) return;` 是 #649 的病根，不许回来');

  // 正控：补拉一次，且不在任何 IfStatement 里（= 每条 connected 都会走到它）。
  const pulls = findCalls(handler, 'loadTasksAndApprovals');
  assert.equal(pulls.length, 1, `connected 里应当恰好一次 loadTasksAndApprovals()，实际 ${pulls.length} 次`);
  const guarded = findAll(handler, 'IfStatement').filter((node) => {
    const start = node.start;
    const end = node.end;
    return pulls[0].start >= start && pulls[0].end <= end;
  });
  assert.equal(guarded.length, 0, '补拉不许再被 `if (…)` 拦住（首连那一次最狠）');
});

test('App 的首屏 onLoaded 走 applyTranscriptLoad（不是整表替换）', () => {
  const program = parseWebSource('app/useConversationLoader.ts');
  const onLoaded = findAll(program, 'Property', (node) => (node.key?.name ?? node.key?.value) === 'onLoaded');
  assert.equal(onLoaded.length, 1, 'useConversationLoader.ts 里应当只有一个 onLoaded（首屏加载的落点）');
  const loader = onLoaded[0].value;

  assert.equal(
    findCalls(loader, 'applyTranscriptLoad').length,
    1,
    'onLoaded 必须走 applyTranscriptLoad（它负责保住 SSE 已经给到的 live / entries）',
  );

  // 整表替换的形状就是 `setEntries(orderEntries(result.entries))` / `setEntries(result.entries)`。
  // 只允许把 applyTranscriptLoad 算出来的那份 window 写回状态。
  const writes = findCalls(loader, 'setEntries');
  assert.ok(writes.length > 0, 'onLoaded 至少要把算好的 entries 写回状态');
  for (const write of writes) {
    const written = textOf('app/useConversationLoader.ts', write.arguments?.[0]).replace(/\s+/g, '');
    assert.ok(
      written.startsWith('window.'),
      `onLoaded 里的 setEntries 只能写 applyTranscriptLoad 的结果，实际写的是 ${written}`,
    );
  }
});

test('迟到的旧 snapshot 并进窗口，不得擦掉已经渲染的更新回复（D264 / W-q）', () => {
  let window = emptyWindow();
  window = applyTranscriptEntries(window, [userEntry, replyEntry], 2000).window;
  const staleSnapshot = applyTranscriptEntries(window, [userEntry], 3000).window;
  assert.deepEqual(ids(staleSnapshot), ['4', '6'], '旧快照与已有回复必须并集，不能整表替换');
  assert.equal(
    staleSnapshot.entries.find((item) => item.id === '6')?.text,
    'smoke-ok',
  );
});

test('applyTranscriptLoad：已经往上加载的更早页不会被首屏 50 条可见窗口清掉游标', () => {
  const older = entry({ id: '2', seq: 2, text: '更早' });
  const window = applyTranscriptLoad(
    {
      entries: [older, userEntry],
      truncated: true,
      live: null,
      entriesCursor: 'cursor-older',
    },
    { conversationId: DM, entries: [userEntry], truncated: true, live: live(false), entriesCursor: 'cursor-first-page' },
    null,
    1000,
  );
  assert.ok(ids(window).includes('2'), '已加载的更早条目必须保留');
  assert.equal(window.entriesCursor, 'cursor-older', '已有更早游标不得被首屏游标覆盖');
  assert.equal(window.truncated, true);
});


test('earlierPath 走 withinTopic=1，页大小与首屏对齐', () => {
  assert.equal(EARLIER_PAGE, 50);
  const path = earlierPath('conv-1', 'CUR');
  const url = new URL(path, 'http://pi-bot.test');
  assert.equal(url.pathname, '/api/threads/conv-1/entries');
  assert.equal(url.searchParams.get('withinTopic'), '1');
  assert.equal(url.searchParams.get('limit'), '50');
  assert.equal(url.searchParams.get('cursor'), 'CUR');
});

test('迟到的旧 snapshot 经 applyTranscriptTopicWindow 并集，不得擦掉已经渲染的更新回复（D264 / W-q）', () => {
  let window = emptyWindow();
  window = applyTranscriptTopicWindow(window, { entries: [userEntry, replyEntry] }, 2000).window;
  const stale = applyTranscriptTopicWindow(window, { entries: [userEntry], truncated: false, topicSeq: 0 }, 3000).window;
  assert.deepEqual(ids(stale), ['4', '6'], '同一话题的旧快照必须与已有回复并集');
  assert.equal(stale.entries.find((item) => item.id === '6')?.text, 'smoke-ok');
});

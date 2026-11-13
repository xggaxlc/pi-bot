import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb, readWebSource } from './helpers/web.js';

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

const { transcriptWatermark, catchUpCursor, catchUpPath, applyTranscriptEntries, applyTranscriptLoad, CATCH_UP_LIMIT } =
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

test('App 的 connected 处理器对首连也补拉（不许再当成握手跳过）', () => {
  const eventsSource = readWebSource('app/useAppEvents.ts');
  const handler = eventsSource.slice(
    eventsSource.indexOf("es.addEventListener('connected'"),
    eventsSource.indexOf("es.addEventListener('connected'") + 900,
  );
  assert.ok(handler.includes('catchUpTranscriptRef.current(conversationId)'), 'connected 里必须补拉');
  assert.ok(
    handler.indexOf('catchUpTranscriptRef.current(conversationId)') < handler.indexOf('if (first) return;'),
    '补拉必须排在 `first` 早退**之前**：首连漏的那一次最狠',
  );
  const appSource = readWebSource('app/App.tsx');
  assert.match(appSource, /useAppEvents\(/, 'App.tsx 必须挂载 useAppEvents');
});

test('App 的首屏 onLoaded 走 applyTranscriptLoad（不是整表替换）', () => {
  const source = readWebSource('app/App');
  assert.ok(source.includes('applyTranscriptLoad('), 'onLoaded 必须用 applyTranscriptLoad');
  assert.ok(
    !/onLoaded: \(result\) => \{[\s\S]{0,600}?setEntries\(orderEntries\(result\.entries\)\)/.test(source),
    'onLoaded 里不许再出现 setEntries(orderEntries(result.entries))（整表替换）',
  );
});

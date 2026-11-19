/**
 * PR #448（Bot 喜爱与删除保护）的**前端那一半**：侧栏「喜爱」点下去到底发什么请求、回来之后 store 怎么变。
 *
 * 为什么不是渲染菜单：侧栏那条菜单是 Radix `DropdownMenu.Content`，Portal + `useLayoutEffect` 在 SSR 下不挂载，
 * 渲染出来是一串空字符串 —— 硬测菜单 HTML 只会测到「空」。所以这里用 `renderToStaticMarkup` 真跑一次渲染，
 * 把 `useBotActions()` 的返回值捞出来，再直接调 `handleToggleBotFavorite`：请求通道（`api()`）、请求体、
 * store 的合并方式全是生产代码，一行不抄。
 *
 * 两条断言各配一条反控（写法见回执）：
 * 1. **请求体只有 `favorite`**：`PATCH /api/bots/<id>` 的 body 逐字等于 `{"favorite":true}`。多带一个字段
 *    （`pinned`、整只 Bot……）就是「切一下喜爱顺手改了别的东西」。
 * 2. **只合并 `favorite`**：响应体里别的字段（这里故意塞一个不一样的名字与 SOUL）不许盖掉 store 里那份；
 *    失败时 store 一个字节都不动（不是先乐观改再回滚）。
 */
import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { store, resetStore } = await importWeb<{
  store: { get(): { session: { bots: any[] } } };
  resetStore: () => void;
}>('store/state');

const { setBots } = await importWeb<{ setBots: (next: any) => void }>('app/appStore');

const { useBotActions } = await importWeb<{
  useBotActions: (params: {
    loadBootstrap: () => Promise<void>;
    onCreatedFromTemplate: () => void;
  }) => Record<string, any>;
}>('app/useBotActions');

const BOT_ID = 'bot-fav-wiring';
/** store 里那一只：`favorite` 没有（= 没被喜爱），名字与 SOUL 都是**本地那份**。 */
const ORIGINAL_BOT = { id: BOT_ID, name: '本地原名', soul: '# 本地 SOUL\n', pinned: false, favorite: undefined };

interface FetchCall {
  url: string;
  init: any;
  /** 请求体解析后的样子（没有 body 时是 `undefined`）。 */
  body: any;
}

const realFetch = globalThis.fetch;
const realError = console.error;
let calls: FetchCall[] = [];

/** 记账 fetch 桩：`Response` 是 Node 自带的，`api()` 走的就是它（`res.ok` / `res.text()`）。 */
function stubFetch(respond: () => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: any, init: any) => {
    const raw = init?.body;
    calls.push({
      url: String(input),
      init,
      body: typeof raw === 'string' ? JSON.parse(raw) : raw,
    });
    return await respond();
  }) as typeof fetch;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/**
 * 把 hook 的返回值捞出来：`renderToStaticMarkup` 会**真跑一次组件体**，`useCallback` 就是这个环境里的那份。
 * 只在开头渲染一次 —— 每个回调都是 `useCallback` 且不依赖 props，复用同一份不影响断言。
 */
let actions: Record<string, any> | undefined;
async function botActions(): Promise<Record<string, any>> {
  if (actions) return actions;
  const Probe = () => {
    actions = useBotActions({ loadBootstrap: async () => {}, onCreatedFromTemplate: () => {} });
    return null;
  };
  await renderUi(h(Probe));
  assert.ok(actions, '渲染没跑起来：`useBotActions()` 的返回值没捞到');
  return actions!;
}

beforeEach(() => {
  resetStore();
  setBots([{ ...ORIGINAL_BOT }]);
  calls = [];
  // 失败分支会 `console.error`：那是生产行为，不让它污染测试输出。
  console.error = () => {};
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
});

test('喜爱：PATCH 的 body 只有 favorite，成功时只合并 favorite', async () => {
  const { handleToggleBotFavorite } = await botActions();
  // 响应故意带一整套「看起来更权威」的字段：除 `favorite` 之外一个都不许进 store。
  stubFetch(() => json({ id: BOT_ID, name: '服务端改过的名字', soul: '# 服务端的 SOUL\n', pinned: true, favorite: true }));

  await handleToggleBotFavorite(BOT_ID, true);

  assert.equal(calls.length, 1, '一次点击只该发一个请求');
  const [call] = calls;
  assert.equal(call.url, `/api/bots/${encodeURIComponent(BOT_ID)}`);
  assert.equal(call.init.method, 'PATCH');
  assert.deepEqual(call.body, { favorite: true }, '请求体只许有 favorite（多一个字段就是顺手改了别的）');
  assert.deepEqual(Object.keys(call.body), ['favorite']);

  const bots = store.get().session.bots;
  assert.equal(bots.length, 1);
  assert.equal(bots[0].favorite, true, '成功之后 store 里应当变成已喜爱');
  assert.equal(bots[0].name, ORIGINAL_BOT.name, '响应里的名字不许盖掉 store 里那份（只合并 favorite）');
  assert.equal(bots[0].soul, ORIGINAL_BOT.soul, 'SOUL 同理');
  assert.equal(bots[0].pinned, false, 'pinned 同理');
});

test('喜爱：请求失败时 store 保持原值（不做乐观更新）', async () => {
  const { handleToggleBotFavorite } = await botActions();
  stubFetch(() => json({ error: '取消喜爱后可删除' }, 500));

  await handleToggleBotFavorite(BOT_ID, true);

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { favorite: true });
  assert.deepEqual(store.get().session.bots, [{ ...ORIGINAL_BOT }], '失败时 store 一个字节都不该动');
  assert.equal(store.get().session.bots[0].favorite, undefined);
});

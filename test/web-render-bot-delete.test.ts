/**
 * R-17 段 3（G-12 前端 / D209）：导出入口 + 删除弹窗的「连对话一起删」勾选。
 *
 * 后端两条路由段 1 / 段 2 就已经就绪（D196 导出 zip、D204 `?purgeConversations=1`），本单只补入口，
 * 所以这里的判据也分成两层（基座同 W-c0：`test/helpers/web.ts` 的 `renderToStaticMarkup`，不跑 effect、不处理点击）：
 *
 * - **显示**：两个弹窗的**受控**视图（`DeleteBotView` / `ExportBotView`）直接喂状态，断言 HTML。
 *   默认态则渲染真的 `DeleteBotDialog`（默认值只住在它里面，不给调用方口子）。
 * - **点下去发什么请求**：`lib/botData` 的纯函数 + 记账 fetch 桩。**默认勾没勾从渲染出来的 DOM 读**
 *   （`data-purge-intent="0|1"`），再喂给 `deleteBot()` —— 也就是说「默认不勾」被改成「默认勾上」时，
 *   下面那条「请求 URL 里不许有 purgeConversations」会当场变红，而不是只红一句文案断言。
 *
 * 五条反控（写错就红，突变对照见回执）：
 * 1. **默认不勾**：checkbox 未勾、按钮是「确认删除」、危险说明一个字都不出现。
 * 2. **反控 A**：不勾 → `DELETE /api/bots/<id>`，URL **逐字**不带 `purgeConversations`，body 也没有。
 * 3. **正控 B**：勾了 → `?purgeConversations=1`，按钮变「删除并清空对话」，危险说明出现。
 * 4. **导出文件名只认响应头**：前端不另拼（`bot-export-<id>.zip` 太容易被拼成另一个名字）。
 * 5. **失败不许空 `catch`**：500 / 404 都抛出服务端那句话，界面上有一行可断言的错误。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';
import { findLazyWirings, findMounts, findStaticImports, jsxAttrText } from './helpers/web-ast.js';

/**
 * Radix `Dialog.Portal` 在服务端渲染 null（container 靠 `useLayoutEffect` 置位），不换掉它整个弹窗都是空字符串。
 * 必须在 import 弹窗**之前**调（`helpers/web.ts` 的 `installSsrDialogPortal`，只对本文件生效）。
 */
installSsrDialogPortal();

const dialogs = await importWeb<{
  DeleteBotDialog: any;
  DeleteBotView: any;
  ExportBotDialog: any;
  ExportBotView: any;
}>('features/dialogs/BotDataDialogs');

const data = await importWeb<{
  PURGE_LABEL: string;
  PURGE_WARNING: string;
  DELETE_BUTTON_TEXT: string;
  DELETE_PURGE_BUTTON_TEXT: string;
  deleteButtonText: (purge: boolean) => string;
  deleteBotPath: (botId: string, purge: boolean) => string;
  deleteBot: (botId: string, purge: boolean) => Promise<void>;
  exportBotPath: (botId: string) => string;
  exportFileName: (header: string | null | undefined) => string | null;
  exportBotZip: (botId: string) => Promise<{ filename: string; fromHeader: boolean }>;
}>('lib/botData');

const BOT = { id: 'bot-dj7z', name: '豆见' };
const noop = () => {};
const asyncNoop = async () => {};

/** 「连对话一起删」勾没勾 —— 从渲染出来的 DOM 上读，而不是从测试自己的变量里读。 */
function purgeIntent(html: string): boolean {
  const matched = /data-purge-intent="([01])"/.exec(html);
  assert.ok(matched, `渲染结果里找不到 data-purge-intent（弹窗没画出来？）：${html.slice(0, 300)}`);
  return matched[1] === '1';
}

/** 确认按钮自己的 HTML：文案断言只认这一块（整段 HTML 里还有正文里的字）。 */
function confirmButton(html: string): string {
  const matched = /<button[^>]*data-testid="bot-delete-confirm"[\s\S]*?<\/button>/.exec(html);
  assert.ok(matched, `渲染结果里找不到删除确认按钮：${html.slice(0, 300)}`);
  return matched[0];
}

interface Call {
  url: string;
  method: string;
  body: any;
}

interface Reply {
  status: number;
  body?: any;
  headers?: Record<string, string>;
}

/**
 * 把 `globalThis.fetch` 换成记账桩（`lib/api` 的 `api()` 与 `lib/botData` 的裸 `fetch` 都在调用时读全局，
 * 所以都能拦到真请求）。`respond` 拿到这一条调用，返回 `{ status, body, headers }`。
 */
function stubFetch(respond: (call: Call) => Reply): { calls: Call[]; restore: () => void } {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  (globalThis as any).fetch = async (url: any, init: any = {}) => {
    const call: Call = {
      url: String(url),
      method: String(init.method ?? 'GET').toUpperCase(),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
    };
    calls.push(call);
    const reply = respond(call);
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      headers: new Headers(reply.headers ?? {}),
      json: async () => reply.body ?? {},
      text: async () => JSON.stringify(reply.body ?? {}),
      blob: async () => new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04])]),
    };
  };
  return {
    calls,
    restore: () => {
      (globalThis as any).fetch = original;
    },
  };
}

/** 假 DOM：`<a download>` 记忆桩 ——「最终 download 用的名字」在这里落账。 */
function stubDownload(): {
  saved: Array<{ url: string; filename: string }>;
  objectUrls: string[];
  restore: () => void;
} {
  const saved: Array<{ url: string; filename: string }> = [];
  const objectUrls: string[] = [];
  const originalCreate = (URL as any).createObjectURL;
  const originalRevoke = (URL as any).revokeObjectURL;
  const originalDocument = (globalThis as any).document;

  const anchor: any = { href: '', download: '', rel: '', style: {}, remove: noop };
  anchor.click = () => saved.push({ url: anchor.href, filename: anchor.download });

  (URL as any).createObjectURL = () => {
    const url = `blob:pi-bot-test-${objectUrls.length + 1}`;
    objectUrls.push(url);
    return url;
  };
  (URL as any).revokeObjectURL = noop;
  (globalThis as any).document = {
    createElement: () => anchor,
    body: { appendChild: noop },
  };

  return {
    saved,
    objectUrls,
    restore: () => {
      (URL as any).createObjectURL = originalCreate;
      (URL as any).revokeObjectURL = originalRevoke;
      (globalThis as any).document = originalDocument;
    },
  };
}

const renderDeleteDefault = (): Promise<string> =>
  renderUi(h(dialogs.DeleteBotDialog, { open: true, onOpenChange: noop, bot: BOT, onDelete: asyncNoop }));

const renderDeleteChecked = (over: Record<string, unknown> = {}): Promise<string> =>
  renderUi(
    h(dialogs.DeleteBotView, {
      open: true,
      onOpenChange: noop,
      botName: BOT.name,
      purgeConversations: true,
      onPurgeChange: noop,
      onConfirm: noop,
      ...over,
    }),
  );

const renderExport = (props: Record<string, unknown>): Promise<string> =>
  renderUi(h(dialogs.ExportBotView, { open: true, onOpenChange: noop, botName: BOT.name, status: 'idle', onExport: noop, ...props }));

// --------------------------------------------------------------- 默认态（铁律）

test('删除弹窗默认不勾：意图 0、按钮是普通「确认删除」、危险说明一个字都不出现', async () => {
  const html = await renderDeleteDefault();

  assert.ok(html.includes('role="dialog"'), '弹窗本体要真的渲染出来（不是空字符串）');
  assert.ok(html.includes('删除智能体「豆见」'), '标题写清是哪只 Bot');
  assert.equal(purgeIntent(html), false, '默认必须是「不勾」');

  const checkboxes = html.match(/<input[^>]*>/g) ?? [];
  assert.equal(checkboxes.length, 1, `弹窗里就一个勾选框：${checkboxes.join(' | ')}`);
  assert.match(checkboxes[0], /type="checkbox"/);
  assert.doesNotMatch(checkboxes[0], /checked/, '默认不勾：DOM 上不许有 checked');
  assert.ok(html.includes(data.PURGE_LABEL), '勾选框旁边要说人话（不是 purgeConversations）');

  const confirm = confirmButton(html);
  assert.ok(confirm.includes(data.DELETE_BUTTON_TEXT), `默认态按钮是「${data.DELETE_BUTTON_TEXT}」：${confirm}`);
  assert.ok(!confirm.includes(data.DELETE_PURGE_BUTTON_TEXT), '没勾就不许出现危险态文案');
  assert.ok(!html.includes(data.PURGE_WARNING), '危险说明只有勾了才出现');
  assert.ok(!html.includes('data-testid="bot-delete-purge-warning"'), '危险说明的容器也不许提前画出来');
  assert.ok(!html.includes('data-testid="bot-delete-error"'), '没失败就没有错误行');
});

// --------------------------------------------------------------- 反控 A / 正控 B

test('反控 A：不勾 → 请求 URL 逐字不含 purgeConversations，body 也没有', async () => {
  // 意图来自**真渲染出来的默认态**，不是测试自己写死的 false。
  const purgeConversations = purgeIntent(await renderDeleteDefault());
  assert.equal(purgeConversations, false);

  const stub = stubFetch(() => ({ status: 200, body: { ok: true } }));
  try {
    await data.deleteBot(BOT.id, purgeConversations);

    assert.equal(stub.calls.length, 1, '删除只打一次请求（不重试、不预检）');
    assert.equal(stub.calls[0].url, '/api/bots/bot-dj7z', '不勾时的 URL 与今天逐字相同');
    assert.ok(!stub.calls[0].url.includes('purgeConversations'), 'URL 里一个字都不许提到 purgeConversations');
    assert.equal(stub.calls[0].method, 'DELETE');
    assert.equal(stub.calls[0].body, undefined, '不勾时不带 body');
    // 同一句话由纯函数给出（组件拿的就是它），单独再钉一遍逐字。
    assert.equal(data.deleteBotPath(BOT.id, false), '/api/bots/bot-dj7z');
  } finally {
    stub.restore();
  }
});

test('正控 B：勾了 → 带 ?purgeConversations=1，按钮变危险态、危险说明出现', async () => {
  const html = await renderDeleteChecked();

  assert.equal(purgeIntent(html), true, '勾了之后意图是 1');
  assert.match(html, /<input[^>]*type="checkbox"[^>]*checked/, '勾上时 DOM 上必须有 checked');

  const confirm = confirmButton(html);
  assert.ok(confirm.includes(data.DELETE_PURGE_BUTTON_TEXT), `危险态按钮写「${data.DELETE_PURGE_BUTTON_TEXT}」：${confirm}`);
  assert.ok(!confirm.includes(`>${data.DELETE_BUTTON_TEXT}<`), '危险态不许还写普通「确认删除」');
  assert.ok(html.includes('data-testid="bot-delete-purge-warning"'), '勾了才出现危险说明');
  assert.ok(html.includes(data.PURGE_WARNING), '危险说明要说清「找不回来」');
  assert.equal(data.deleteButtonText(true), data.DELETE_PURGE_BUTTON_TEXT);
  assert.equal(data.deleteButtonText(false), data.DELETE_BUTTON_TEXT);

  const stub = stubFetch(() => ({ status: 200, body: { ok: true, purge: {} } }));
  try {
    await data.deleteBot(BOT.id, purgeIntent(html));
    assert.equal(stub.calls.length, 1, '删除只打一次请求');
    assert.equal(stub.calls[0].url, '/api/bots/bot-dj7z?purgeConversations=1', '勾了才带这个参数，值固定 1');
    assert.equal(stub.calls[0].method, 'DELETE');
    assert.equal(data.deleteBotPath('bot-a/b', true), '/api/bots/bot-a%2Fb?purgeConversations=1', 'id 要编码');
  } finally {
    stub.restore();
  }
});

test('删除失败：服务端那句话原样进错误行（500 / 404 都不许吞）', async () => {
  const stub500 = stubFetch(() => ({ status: 500, body: { error: '清理对话失败，Bot 仍保留在原处（重试是安全的）：磁盘满' } }));
  try {
    await assert.rejects(
      () => data.deleteBot(BOT.id, true),
      /清理对话失败，Bot 仍保留在原处/,
      '500 必须抛出来，弹窗才有得显示',
    );
    assert.equal(stub500.calls.length, 1, '失败不重试');
  } finally {
    stub500.restore();
  }

  const stub404 = stubFetch(() => ({ status: 404, body: { error: 'Bot 不存在' } }));
  try {
    await assert.rejects(() => data.deleteBot(BOT.id, false), /Bot 不存在/);
  } finally {
    stub404.restore();
  }

  const html = await renderDeleteChecked({ error: '清理对话失败，Bot 仍保留在原处（重试是安全的）：磁盘满' });
  assert.ok(html.includes('data-testid="bot-delete-error"'), '失败要有一行可断言的错误');
  assert.ok(html.includes('磁盘满'), '错误行写服务端那句话');
});

// --------------------------------------------------------------- 导出

test('导出：只打一次 /export，文件名用响应头里的那个（前端不另拼）', async () => {
  // 服务端命名规则（段 1 / D196）：`bot-export-<id>-<YYYY-MM-DD>.zip`。故意用一个前端猜不出来的日期。
  const servedName = 'bot-export-bot-dj7z-2026-11-12.zip';
  const stub = stubFetch(() => ({
    status: 200,
    headers: { 'content-disposition': `attachment; filename="${servedName}"`, 'content-type': 'application/zip' },
  }));
  const download = stubDownload();
  try {
    const file = await data.exportBotZip(BOT.id);

    assert.equal(stub.calls.length, 1, '点一次导出只打一次请求（不预检、不重试）');
    assert.equal(stub.calls[0].url, '/api/bots/bot-dj7z/export', 'GET /api/bots/:id/export');
    assert.equal(stub.calls[0].method, 'GET');
    assert.equal(file.filename, servedName, '文件名来自响应头');
    assert.equal(file.fromHeader, true);

    assert.equal(download.saved.length, 1, '只触发一次下载');
    assert.equal(download.saved[0].filename, servedName, '`<a download>` 用的就是响应头里那个名字');
    assert.equal(download.saved[0].url, download.objectUrls[0], '下载的是这一份 blob（object URL 只建一次）');
    // 反控：前端自己拼的那两个名字都不许出现。
    assert.notEqual(file.filename, `${BOT.id}.zip`);
    assert.notEqual(file.filename, `bot-export-${BOT.id}.zip`);
  } finally {
    download.restore();
    stub.restore();
  }
});

test('导出文件名解析：三种头形状都认，没有头就是 null（不编一个像服务端给的）', () => {
  assert.equal(data.exportFileName('attachment; filename="bot-export-a-2026-11-12.zip"'), 'bot-export-a-2026-11-12.zip');
  assert.equal(data.exportFileName('attachment; filename=bot-export-a.zip'), 'bot-export-a.zip');
  assert.equal(data.exportFileName("attachment; filename*=UTF-8''bot-export-%E8%B1%86.zip"), 'bot-export-豆.zip');
  assert.equal(data.exportFileName(null), null);
  assert.equal(data.exportFileName('attachment'), null);
  assert.equal(data.exportFileName('attachment; filename=""'), null);
  assert.equal(data.exportBotPath('bot-dj7z'), '/api/bots/bot-dj7z/export');
});

test('导出没有响应头时用兜底名字，并如实标记 fromHeader=false（不是「看起来像服务端给的」）', async () => {
  const stub = stubFetch(() => ({ status: 200, headers: {} }));
  const download = stubDownload();
  try {
    const file = await data.exportBotZip(BOT.id);
    assert.equal(file.fromHeader, false);
    assert.equal(file.filename, 'bot-export-bot-dj7z.zip');
    assert.equal(download.saved[0].filename, 'bot-export-bot-dj7z.zip');
  } finally {
    download.restore();
    stub.restore();
  }
});

test('导出失败（500 / 404）：抛出服务端那句话，不吞、不重试', async () => {
  for (const [status, message] of [
    [500, '导出失败：磁盘满了'],
    [404, 'Bot 不存在'],
  ] as Array<[number, string]>) {
    const stub = stubFetch(() => ({ status, body: { error: message } }));
    const download = stubDownload();
    try {
      await assert.rejects(() => data.exportBotZip(BOT.id), new RegExp(message), `${status} 必须抛出服务端那句话`);
      assert.equal(stub.calls.length, 1, `${status} 不重试`);
      assert.equal(download.saved.length, 0, '失败了不许触发下载（半个 zip 也不许）');
    } finally {
      download.restore();
      stub.restore();
    }
  }
});

test('导出界面的三态：忙态按钮、成功后显示服务端的文件名、失败一行红字', async () => {
  const busy = await renderExport({ status: 'busy' });
  assert.ok(busy.includes('data-testid="bot-export-start"'));
  assert.ok(busy.includes('正在打包…'), '忙态按钮要能看出在做事');
  assert.match(busy, /<button[^>]*data-testid="bot-export-start"[^>]*disabled/, '忙态按钮要禁用（别点两次打两个包）');
  assert.ok(!busy.includes('data-testid="bot-export-error"'));

  const done = await renderExport({ saved: { filename: 'bot-export-bot-dj7z-2026-11-12.zip', fromHeader: true } });
  assert.ok(done.includes('data-testid="bot-export-saved"'));
  assert.ok(done.includes('bot-export-bot-dj7z-2026-11-12.zip'), '界面上的文件名来自服务端');

  const failed = await renderExport({ status: 'error', error: '导出失败：磁盘满了' });
  assert.ok(failed.includes('data-testid="bot-export-error"'));
  assert.ok(failed.includes('导出失败：磁盘满了'));
  assert.ok(!failed.includes('data-testid="bot-export-saved"'), '失败时不许还挂着上一次的成功行');
});

test('导出弹窗自己渲染得出来（懒加载的默认态）：不发请求、没有错误行', async () => {
  const stub = stubFetch(() => ({ status: 200, headers: {} }));
  try {
    const html = await renderUi(h(dialogs.ExportBotDialog, { open: true, onOpenChange: noop, bot: BOT }));
    assert.ok(html.includes('role="dialog"'));
    assert.ok(html.includes('导出智能体「豆见」'));
    assert.ok(html.includes('不含密钥'), '要在点之前说清导出不含密钥');
    assert.equal(stub.calls.length, 0, 'SSR 不跑 effect、不点按钮：渲染本身不发请求');
    assert.ok(!html.includes('data-testid="bot-export-error"'));
  } finally {
    stub.restore();
  }
});

// --------------------------------------------------------------- 接线

test('接线：两颗入口都在侧栏 Bot 菜单里，都走 React.lazy（不在首屏闭包里）', () => {
  const wirings = findLazyWirings('features/sidebar/Sidebar.tsx');
  const deleteWiring = wirings.find((item) => item.tag === 'DeleteBotDialog');
  const exportWiring = wirings.find((item) => item.tag === 'ExportBotDialog');
  assert.ok(deleteWiring, '删除弹窗必须走 React.lazy（首屏只剩 30.4 KiB）');
  assert.equal(deleteWiring.module, 'features/dialogs/BotDataDialogs');
  assert.equal(deleteWiring.exportName, 'DeleteBotDialog');
  assert.ok(exportWiring, '导出弹窗同样懒加载');
  assert.equal(exportWiring.module, 'features/dialogs/BotDataDialogs');
  assert.equal(exportWiring.exportName, 'ExportBotDialog');
  assert.equal(
    findStaticImports('features/sidebar/Sidebar.tsx').filter(
      (statement) => !statement.typeOnly && statement.source.includes('BotDataDialogs'),
    ).length,
    0,
    '不许静态 import（那样两个弹窗都进首屏）',
  );

  const sidebar = readWebSource('features/sidebar/Sidebar.tsx');
  assert.ok(sidebar.includes('<span>导出智能体</span>'), 'Bot 菜单里要有「导出智能体」这一项');
  const [deleteMount] = findMounts('features/sidebar/Sidebar.tsx', 'DeleteBotDialog', { withAncestors: true });
  const [exportMount] = findMounts('features/sidebar/Sidebar.tsx', 'ExportBotDialog', { withAncestors: true });
  assert.equal(deleteMount?.condition, 'botToDelete', '删除弹窗要条件挂载');
  assert.equal(exportMount?.condition, 'botToExport', '导出弹窗要条件挂载');
  assert.equal(deleteMount?.skeleton, 'ModalSkeleton');
  assert.equal(exportMount?.skeleton, 'ModalSkeleton');
  assert.equal(jsxAttrText('features/sidebar/Sidebar.tsx', deleteMount?.node, 'onDelete'), 'onDeleteBot', '删除弹窗调的是侧栏传进来的删除函数');
});

const { executeDeleteBot } = await importWeb<{
  executeDeleteBot: (
    botId: string,
    options: { purgeConversations?: boolean } | undefined,
    context: { bots: any[]; activeBotId: string | null; loadBootstrap: () => Promise<void> },
  ) => Promise<void>;
}>('app/useBotActions');

const { resetStore, store } = await importWeb<{
  resetStore: () => void;
  store: { get: () => any };
}>('store/state');

test('接线：App 的删除函数把「勾没勾」原样交给 lib/botData，清掉关联状态并且失败要抛出来', async () => {
  const botActions = readWebSource('app/useBotActions.ts');
  assert.ok(
    findStaticImports('app/useBotActions.ts').some(
      (statement) => statement.names.includes('deleteBot') && statement.source.includes('lib/botData'),
    ),
    '删除请求只从 lib/botData 拿（URL 只有一个来源）',
  );
  const [sidebarMount] = findMounts('app/App.tsx', 'Sidebar', { withAncestors: true });
  assert.equal(
    jsxAttrText('app/App.tsx', sidebarMount?.node, 'onDeleteBot'),
    'botActions.handleDeleteBot',
    'App 必须把 useBotActions.handleDeleteBot 接给侧栏',
  );
  // 中间这一环以前是空的：App→hook 与 hook→lib 两头都钉了，「hook 真的在调那个纯函数」没人管。
  assert.match(
    botActions,
    /await executeDeleteBot\(botId, options,/,
    'handleDeleteBot 必须把「勾没勾」原样交给纯函数 executeDeleteBot（不然上面两条可以同时绿而功能是死的）',
  );

  // 行为验证：不传 purgeConversations 时请求不带参数；传 true 时带 ?purgeConversations=1；删光最后一只 Bot 清空 store；500 抛错。
  resetStore();
  let bootstrapReloads = 0;
  const stubOk = stubFetch(() => ({ status: 200, body: { ok: true } }));
  try {
    await executeDeleteBot('bot-dj7z', undefined, {
      bots: [{ id: 'bot-dj7z', name: '豆见' }],
      activeBotId: 'bot-dj7z',
      loadBootstrap: async () => {
        bootstrapReloads += 1;
      },
    });
    assert.equal(stubOk.calls.length, 1);
    assert.equal(stubOk.calls[0].url, '/api/bots/bot-dj7z');
    assert.equal(stubOk.calls[0].method, 'DELETE');
    assert.equal(bootstrapReloads, 1);
    assert.equal(store.get().session.activeBotId, null);
    assert.deepEqual(store.get().threads.entries, []);

    await executeDeleteBot(
      'bot-dj7z',
      { purgeConversations: true },
      {
        bots: [{ id: 'bot-dj7z', name: '豆见' }, { id: 'bot-other', name: '其他' }],
        activeBotId: 'bot-dj7z',
        loadBootstrap: async () => {},
      },
    );
    assert.equal(stubOk.calls[1].url, '/api/bots/bot-dj7z?purgeConversations=1');
    assert.equal(store.get().session.activeBotId, 'bot-other');
  } finally {
    stubOk.restore();
  }

  const stubFail = stubFetch(() => ({ status: 500, body: { error: '删除失败：磁盘满' } }));
  try {
    await assert.rejects(
      () =>
        executeDeleteBot('bot-dj7z', undefined, {
          bots: [{ id: 'bot-dj7z', name: '豆见' }],
          activeBotId: 'bot-dj7z',
          loadBootstrap: async () => {},
        }),
      /删除失败：磁盘满/,
      '失败要往上抛（弹窗才能显示原因，不许静默失败）',
    );
  } finally {
    stubFail.restore();
  }
});

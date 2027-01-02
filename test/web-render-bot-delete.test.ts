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
  BotDirLockedError: any;
  isBotDirLockedError: (error: unknown) => boolean;
  killBotDirLockersPath: (botId: string) => string;
  killBotDirLockers: (
    botId: string,
    pids: number[],
  ) => Promise<{ ok: boolean; killed: number[]; failed: Array<{ pid: number; message: string }> }>;
  defaultSelectedPids: (lockers: any[]) => number[];
  lockerKillable: (locker: any) => boolean;
  lockerReasonText: (locker: any) => string;
  MAX_KILL_LOCKERS: number;
  selectedLockerCount: (lockers: any[], selectedPids: number[]) => number;
  toggleLockerSelection: (lockers: any[], selectedPids: number[], pid: number) => number[];
  killButtonText: (selectedCount: number) => string;
  killLockersThenDelete: (input: {
    botId: string;
    pids: number[];
    lockers: any[];
    retryDelete: () => Promise<void>;
    kill?: (botId: string, pids: number[]) => Promise<{
      ok: boolean;
      killed: number[];
      failed: Array<{ pid: number; message: string }>;
    }>;
  }) => Promise<{
    deleted: boolean;
    killed: number[];
    failures: Array<{ pid: number; name: string; message: string }>;
    locked?: any;
    error?: Error;
  }>;
}>('lib/botData');

/** `withErrorCode` 也在这里测：它挂在 Error 上的 `body` 正是 409 那条路的地基。 */
const apiClient = await importWeb<{
  withErrorCode: (error: Error, body: unknown, status?: number) => Error & {
    code?: string;
    status?: number;
    body?: unknown;
  };
}>('lib/api/client');

/** 切界面语言：`DeleteBotView` 里的说明都走 `useI18n()`，断言「英文界面不出中文」只能真的换一次语言。 */
const i18n = await importWeb<{ setLocalePreference: (pref: string) => void }>('lib/i18n');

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
  const sidebar = readWebSource('features/sidebar/Sidebar.tsx');

  assert.match(
    sidebar,
    /const DeleteBotDialog = lazy\(\(\) =>\s*\n?\s*import\('\.\.\/dialogs\/BotDataDialogs'\)\.then\(\(m\) => \(\{ default: m\.DeleteBotDialog \}\)\),?\s*\n?\s*\);/,
    '删除弹窗必须走 React.lazy（首屏只剩 30.4 KiB）',
  );
  assert.match(
    sidebar,
    /const ExportBotDialog = lazy\(\(\) =>\s*\n?\s*import\('\.\.\/dialogs\/BotDataDialogs'\)\.then\(\(m\) => \(\{ default: m\.ExportBotDialog \}\)\),?\s*\n?\s*\);/,
    '导出弹窗同样懒加载',
  );
  assert.doesNotMatch(
    sidebar,
    /import\s*\{[^}]*\bBotDataDialogs\b[^}]*\}\s*from/,
    '不许静态 import（那样两个弹窗都进首屏）',
  );

  assert.ok(
    sidebar.includes('<span>导出智能体</span>') || sidebar.includes("<span>{t('sidebar.menu.export')}</span>"),
    'Bot 菜单里要有「导出智能体」这一项',
  );
  if (sidebar.includes("t('sidebar.menu.export')")) {
    const zhShell = readWebSource('lib/i18n/locales/zh-Hans/shell.ts');
    assert.ok(zhShell.includes("'sidebar.menu.export': '导出智能体'"), '简体中文目录的导出文案须一致');
  }
  assert.ok(sidebar.includes('onDelete={onDeleteBot}'), '删除弹窗调的是侧栏传进来的删除函数');
  // 只在点开时挂载（否则 lazy 的 chunk 一进页面就被拉下来）。
  assert.match(sidebar, /\{botToDelete \? \(\s*\n\s*<Suspense/, '删除弹窗要 `{botToDelete ? <Suspense>…` 条件挂载');
  assert.match(sidebar, /\{botToExport \? \(\s*\n\s*<Suspense/, '导出弹窗要 `{botToExport ? <Suspense>…` 条件挂载');
  assert.ok(
    sidebar.includes('<ModalSkeleton label="正在加载删除确认…" variant="sheet" />') ||
      sidebar.includes('<ModalSkeleton label={t(\'sidebar.loading.delete\')} variant="sheet" />'),
  );
  assert.ok(
    sidebar.includes('<ModalSkeleton label="正在准备导出…" variant="sheet" />') ||
      sidebar.includes('<ModalSkeleton label={t(\'sidebar.loading.export\')} variant="sheet" />'),
  );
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
  const app = readWebSource('app/App.tsx');

  assert.match(botActions, /import \{ deleteBot \} from '\.\.\/lib\/botData';/, '删除请求只从 lib/botData 拿（URL 只有一个来源）');
  assert.match(app, /onDeleteBot=\{botActions\.handleDeleteBot\}/, 'App 必须把 useBotActions.handleDeleteBot 接给侧栏');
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

// --------------------------------------------------------------- 被占用（Windows）

/**
 * 锁视图的 fixture：四种 kind 各一行，其中两行不能结束（`self` 与平台判了 `canKill:false` 的外部进程）。
 * 顺序就是服务端给的顺序（platform → external → possible → self），前端不再排一遍。
 */
interface LockerFixture {
  pid: number;
  name: string;
  kind: string;
  reason: string;
  files: string[];
  canKill: boolean;
  note?: string;
}

const LOCKERS: LockerFixture[] = [
  { pid: 4242, name: 'mcode.exe', kind: 'platform', reason: 'cwd', files: [], canKill: true, note: 'pi-bot 的 ACP 进程' },
  { pid: 5151, name: 'Code.exe', kind: 'external', reason: 'handle', files: ['home/a.txt', 'home/b.txt'], canKill: true },
  { pid: 6262, name: 'explorer.exe', kind: 'possible', reason: 'command-line', files: [], canKill: false },
  { pid: 1, name: 'pi-bot', kind: 'self', reason: 'cwd', files: [], canKill: false },
];

const renderLocked = (over: Record<string, unknown> = {}): Promise<string> =>
  renderUi(
    h(dialogs.DeleteBotView, {
      open: true,
      onOpenChange: noop,
      botName: BOT.name,
      purgeConversations: false,
      onPurgeChange: noop,
      onConfirm: noop,
      phase: 'locked',
      lockers: [],
      ...over,
    }),
  );

/** 一行占用者的 HTML（`<li data-testid="bot-delete-locker-<pid>">…</li>`）。 */
function lockerRow(html: string, pid: number): string {
  const matched = new RegExp(`<li[^>]*data-testid="bot-delete-locker-${pid}"[\\s\\S]*?<\\/li>`).exec(html);
  assert.ok(matched, `渲染结果里找不到 pid ${pid} 那一行：${html.slice(0, 400)}`);
  return matched[0];
}

/** 某个按钮自己的开标签（只有这里读 `disabled`，别被 className 里的 `disabled:opacity-50` 骗了）。 */
function buttonTag(html: string, testId: string): string {
  const matched = new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`).exec(html);
  assert.ok(matched, `渲染结果里找不到 ${testId} 按钮：${html.slice(0, 400)}`);
  return matched[0];
}

/** 「连对话一起删」那个勾选框自己的开标签。 */
function purgeInputTag(html: string): string {
  const label = /<label[^>]*data-testid="bot-delete-purge"[\s\S]*?<\/label>/.exec(html)?.[0] ?? '';
  const input = /<input[^>]*>/.exec(label)?.[0];
  assert.ok(input, `渲染结果里找不到「连对话一起删」的勾选框：${html.slice(0, 400)}`);
  return input;
}

test('被占用视图：列出进程、默认一个都不勾、按钮是「先勾选要结束的进程」且禁用', async () => {
  // 默认勾选来自**纯函数**，再喂给受控视图 —— 渲染出来的 DOM 就是用户在 Windows 上第一眼看到的东西。
  const html = await renderLocked({ lockers: LOCKERS, selectedPids: data.defaultSelectedPids(LOCKERS) });

  assert.ok(html.includes('role="dialog"'), '弹窗本体要真的渲染出来（不是空字符串）');
  assert.ok(html.includes('删除智能体「豆见」'), '标题不变');
  assert.ok(html.includes('data-testid="bot-delete-lockers"'), '被占用视图要有自己的容器');
  assert.ok(
    html.includes('删除被阻止：4 个进程正在使用这个 Bot 的目录'),
    `说明里要写清有几个进程：${html.slice(0, 400)}`,
  );

  // 每行：进程名、pid、原因（reason 三种写法各一句）。
  assert.ok(lockerRow(html, 4242).includes('mcode.exe'));
  assert.ok(lockerRow(html, 4242).includes('pid 4242'));
  assert.ok(lockerRow(html, 4242).includes('工作目录在这个 Bot 的目录里'));
  assert.ok(lockerRow(html, 5151).includes('占用了 home/a.txt'), '有文件时说占用了哪个文件');
  assert.ok(lockerRow(html, 6262).includes('命令行里出现了这个目录'));

  // 默认全不勾 —— 从 DOM 读，不看测试自己的变量。
  assert.doesNotMatch(html, /<input[^>]*\bchecked=""/, '默认态一个勾都不许有');
  assert.equal(
    (html.match(/<input[^>]*type="checkbox"/g) ?? []).length,
    5,
    '四个进程 + 「连对话一起删」共 5 个勾选框',
  );

  // 结束按钮：没勾时是那句引导语，而且点不动。
  assert.ok(buttonTag(html, 'bot-delete-kill').includes('disabled=""'), '没勾时按钮要禁用');
  assert.equal(data.killButtonText(0), '先勾选要结束的进程');
  assert.ok(html.includes(data.killButtonText(0)), '按钮文案来自 killButtonText（同一份）');
  assert.ok(!html.includes('结束选中的 0 个进程'), 'N=0 时不该说「结束选中的 0 个」');
  assert.ok(!html.includes('bot-delete-confirm'), '锁视图里确认按钮让位给结束按钮');
  assert.ok(!html.includes('data-testid="bot-delete-error"'), '刚进锁视图时没有错误行');

  // 自身 / 服务端判 canKill:false 的行：勾选框禁用 + 那句解释。
  for (const pid of [1, 6262]) {
    const row = lockerRow(html, pid);
    assert.match(/<input[^>]*>/.exec(row)?.[0] ?? '', /\bdisabled=""/, `pid ${pid} 不许勾`);
    assert.ok(row.includes('无法结束：会中断 pi-bot 本身'), `pid ${pid} 要有不能结束的解释`);
  }
  assert.doesNotMatch(
    /<input[^>]*>/.exec(lockerRow(html, 5151))?.[0] ?? '',
    /\bdisabled=""/,
    '能结束的行必须能勾',
  );

  // 外部程序的警告（有 external / possible 才出现）。
  assert.ok(html.includes('data-testid="bot-delete-locker-external-warning"'));
  assert.ok(html.includes('结束其他程序可能丢失它未保存的数据。'));

  // 「连对话一起删」：保留当前勾选但禁用（锁视图里改它，会让重试的删除与用户看到的不一致）。
  assert.match(purgeInputTag(html), /\bdisabled=""/, '锁视图里勾选不能改');
  assert.doesNotMatch(purgeInputTag(html), /\bchecked=""/, '默认不勾的铁律在锁视图里也成立');
});

test('被占用视图：勾选状态只由 props 决定，按钮文案与 killButtonText 同源，自身行伪造不生效', async () => {
  const html = await renderLocked({ lockers: LOCKERS, selectedPids: [5151, 6262] });

  assert.match(/<input[^>]*>/.exec(lockerRow(html, 5151))?.[0] ?? '', /\bchecked=""/, '勾了的那行 DOM 上要有 checked');
  assert.doesNotMatch(/<input[^>]*>/.exec(lockerRow(html, 4242))?.[0] ?? '', /\bchecked=""/);
  // canKill:false 的行就算被塞进 selectedPids 也不许画成勾上（这一行的 checkbox 是 disabled 的）。
  assert.doesNotMatch(
    /<input[^>]*>/.exec(lockerRow(html, 6262))?.[0] ?? '',
    /\bchecked=""/,
    'canKill:false 的行不许画成勾上',
  );

  assert.doesNotMatch(buttonTag(html, 'bot-delete-kill'), /\bdisabled=""/, '勾了就能点');
  assert.equal(data.killButtonText(2), '结束选中的 2 个进程并继续删除');
  assert.ok(html.includes(data.killButtonText(1)), '按钮文案与 killButtonText 同源（只数能结束的那一个）');
  assert.ok(buttonTag(html, 'bot-delete-kill').includes('data-purge-intent="0"'), '锁视图带着这次删除的勾选意图');

  // 就算调用方把「自身」的 pid 混进 selectedPids：DOM 里不许勾上，按钮也只数真的能结束的行。
  const forged = await renderLocked({ lockers: LOCKERS, selectedPids: [1, 5151] });
  assert.doesNotMatch(/<input[^>]*>/.exec(lockerRow(forged, 1))?.[0] ?? '', /\bchecked=""/, '自身行永远不会是勾上的');
  assert.ok(forged.includes('结束选中的 1 个进程并继续删除'), '按钮只数能结束的行');
});

test('被占用视图：扫不到进程也要说清楚，并给「重试删除」（勾选保留但禁用）', async () => {
  const html = await renderLocked({ lockers: [], purgeConversations: true });

  assert.ok(html.includes('data-testid="bot-delete-lockers"'), '扫不到人也是锁视图（不是「删掉了」）');
  assert.ok(html.includes('data-testid="bot-delete-scan-empty"'), '空列表要有自己的那句');
  assert.ok(html.includes('没能确定是哪个进程在占用'), '文案说清可能是终端/杀毒/权限');
  assert.ok(!html.includes('data-testid="bot-delete-kill"'), '没东西可勾就不摆结束按钮');

  const retry = buttonTag(html, 'bot-delete-retry');
  assert.doesNotMatch(retry, /\bdisabled=""/, '重试删除要能点（用户关掉占用后再点一次）');
  assert.ok(retry.includes('data-purge-intent="1"'), '重试的删除带的是用户原来那份勾选');
  assert.ok(html.includes('重试删除'));

  assert.match(purgeInputTag(html), /\bchecked=""/, '锁视图保留用户的勾选');
  assert.match(purgeInputTag(html), /\bdisabled=""/, '但不能改');
  assert.ok(html.includes('data-testid="bot-delete-purge-warning"'), '勾着就还显示危险说明');
});

/**
 * 唯一一种「全都不能结束」的列表：只有 pi-bot 服务自身（`kind:'self'` 且 `canKill:false`）。
 * 旧实现里这里是一行也勾不了、结束按钮永远 disabled、也没有别的入口 —— 用户只能取消，等于死路。
 */
const ONLY_SELF: LockerFixture[] = [{ pid: 1, name: 'pi-bot', kind: 'self', reason: 'cwd', files: [], canKill: false }];

test('被占用视图：一条能结束的都没有 → 底部换成「重试删除」，不是永远灰着的结束按钮', async () => {
  // 默认勾选仍然从纯函数来（这里即使有坑也应当是全不勾）。
  const html = await renderLocked({ lockers: ONLY_SELF, selectedPids: data.defaultSelectedPids(ONLY_SELF) });

  assert.ok(html.includes('data-testid="bot-delete-lockers"'), '仍然是锁视图（不是「删掉了」）');
  assert.ok(!html.includes('data-testid="bot-delete-scan-empty"'), '列表非空就不说「扫不到人」');
  assert.ok(html.includes('data-testid="bot-delete-locker-1"'), '那一行照旧画出来');
  assert.ok(lockerRow(html, 1).includes('无法结束：会中断 pi-bot 本身'), '行内那句解释保留');
  assert.match(/<input[^>]*>/.exec(lockerRow(html, 1))?.[0] ?? '', /\bdisabled=""/, '自身行不许勾');

  assert.ok(
    !html.includes('data-testid="bot-delete-kill"'),
    '一条能结束的都没有就不摆结束按钮（用户永远勾不了任何行，它只会永远灰着）',
  );
  const retry = buttonTag(html, 'bot-delete-retry');
  assert.doesNotMatch(retry, /\bdisabled=""/, '「重试删除」必须能点，否则还是死路');
  assert.ok(retry.includes('data-purge-intent="0"'), '重试的是原来那次删除（勾选由用户原来选的）');
  assert.ok(html.includes('重试删除'), '按钮文案复用现有那一句');
  assert.ok(!html.includes('先勾选要结束的进程'), '不再给一个永远点不动的引导语');

  // 勾着「连对话一起删」时同样如此，而且重试那一次要带上同一份勾选。
  const purging = await renderLocked({ lockers: ONLY_SELF, purgeConversations: true });
  assert.ok(buttonTag(purging, 'bot-delete-retry').includes('data-purge-intent="1"'), '重试删除带的是用户原来那份勾选');
  assert.ok(!purging.includes('data-testid="bot-delete-kill"'), '勾了「连对话一起删」也不是结束按钮');
  assert.match(purgeInputTag(purging), /\bchecked=""/, '锁视图保留用户的勾选');
  assert.match(purgeInputTag(purging), /\bdisabled=""/, '但不能改');
});

test('被占用视图：还有能结束的进程（平台 + 外部程序）→ 仍是「结束选中的 N 个进程」', async () => {
  const killableOnly = LOCKERS.filter((locker) => data.lockerKillable(locker));
  assert.deepEqual(
    killableOnly.map((locker) => locker.kind),
    ['platform', 'external'],
    'fixture 里能结束的正好是平台进程与外部程序两行',
  );

  const html = await renderLocked({ lockers: killableOnly, selectedPids: [4242] });
  assert.ok(html.includes('data-testid="bot-delete-kill"'), '有能勾的行就是结束按钮');
  assert.ok(!html.includes('data-testid="bot-delete-retry"'), '不许偷偷换成「重试删除」（那会绕过结束进程）');
  assert.ok(buttonTag(html, 'bot-delete-kill').includes('data-purge-intent="0"'), '带着这次删除的勾选意图');
  assert.ok(html.includes('结束选中的 1 个进程并继续删除'));

  // 混着一行不能结束的（explorer / self）也照旧是结束按钮：能勾的行存在就够了。
  const mixed = await renderLocked({ lockers: LOCKERS });
  assert.ok(mixed.includes('data-testid="bot-delete-kill"'));
  // P8：0 选中时「重试删除」作为次要按钮并列显示（用户已经在外面把进程关掉了），但它不替代结束按钮。
  assert.ok(mixed.includes('data-testid="bot-delete-retry"'), '0 选中时要给次要的「重试删除」');
  assert.match(buttonTag(mixed, 'bot-delete-kill'), /\bdisabled=""/, '0 选中时结束按钮仍是禁用的');
  assert.doesNotMatch(buttonTag(mixed, 'bot-delete-retry'), /\bdisabled=""/, '次要入口要能点');
});

test('被占用视图：结束中按钮 loading、取消禁用、文案不跳', async () => {
  const html = await renderLocked({ lockers: LOCKERS, selectedPids: [5151], phase: 'killing' });

  const kill = buttonTag(html, 'bot-delete-kill');
  assert.match(kill, /aria-busy="true"/, '结束中要有 loading');
  assert.match(kill, /\bdisabled=""/, '结束中不许连点（一次点击一次请求）');
  assert.ok(html.includes('结束选中的 1 个进程并继续删除'), 'loading 时文案不跳');
  assert.match(html, /<button[^>]*\bdisabled=""[^>]*>取消<\/button>/, '结束中不许关弹窗');
  assert.match(purgeInputTag(html), /\bdisabled=""/, '结束中勾选也不许改');
});

test('被占用视图：逐项失败原因与「列表已更新」都说得出来', async () => {
  const failed = await renderLocked({
    lockers: LOCKERS,
    killFailures: [{ pid: 5151, name: 'Code.exe', message: '权限不足' }],
    stillLocked: true,
  });
  assert.ok(failed.includes('data-testid="bot-delete-kill-error"'), '失败要有一块可断言的区域');
  assert.ok(failed.includes('data-testid="bot-delete-kill-failure-5151"'), '逐项失败各占一行');
  assert.ok(failed.includes('Code.exe（pid 5151）没能结束：权限不足'), '逐项原因用服务端那句话');
  assert.ok(failed.includes('data-testid="bot-delete-lockers-refreshed"'));
  assert.ok(failed.includes('还有进程占用，列表已更新。'));

  const request = await renderLocked({ lockers: LOCKERS, killError: '结束进程失败：只有 Windows 支持结束占用进程' });
  assert.ok(request.includes('data-testid="bot-delete-kill-error"'));
  assert.ok(request.includes('只有 Windows 支持结束占用进程'), '请求本身失败时显示服务端那句话');
  assert.ok(!request.includes('data-testid="bot-delete-lockers-refreshed"'), '没重试过就不说「列表已更新」');
});

test('被占用视图：列表被截断时说一句「可能不完整」，没截断就一个字都不多说', async () => {
  const truncated = await renderLocked({ lockers: LOCKERS, truncated: true });
  assert.ok(truncated.includes('data-testid="bot-delete-lockers-truncated"'), '截断提示要有自己的容器');
  assert.ok(
    truncated.includes('目录里文件太多，列表可能不完整；没列出来的进程也可能占着目录。'),
    `文案要说清「没列出来的也可能佔着」：${truncated.slice(0, 400)}`,
  );
  assert.ok(truncated.includes('data-testid="bot-delete-lockers"'), '列表照旧照画');

  // 不传 / 显式 false：不出现（默认态就是完整列表，不多吓一句）。
  for (const override of [{}, { truncated: false }]) {
    const normal = await renderLocked({ lockers: LOCKERS, ...override });
    assert.ok(!normal.includes('data-testid="bot-delete-lockers-truncated"'), '没截断就不出现截断提示');
    assert.ok(!normal.includes('列表可能不完整'), '文案也不许出现');
  }

  // 空列表 + truncated：已经有「没能确定是谁」那句，不叠两遍。
  const empty = await renderLocked({ lockers: [], truncated: true });
  assert.ok(empty.includes('data-testid="bot-delete-scan-empty"'));
  assert.ok(!empty.includes('data-testid="bot-delete-lockers-truncated"'), '空列表不叠截断提示');
});

// --------------------------------------------------------------- 勾选上限（#879）

/**
 * 上限提示那个 `<p>` 的开标签。它是**常驻**的 live region（未到上限也在，只是文本为空），
 * 所以「找不到」本身就是失败 —— 不能用 `includes` 判存在。
 */
function limitNoticeTag(html: string): string {
  const matched = /<p[^>]*data-testid="bot-delete-lockers-limit"[^>]*>/.exec(html);
  assert.ok(matched, `渲染结果里找不到常驻的上限提示节点：${html.slice(0, 400)}`);
  return matched[0];
}

/** 上限提示节点的文本：未到上限时为空串（节点仍在，`role=status` 一直在无障碍树里）。 */
function limitNoticeText(html: string): string {
  const matched = /<p[^>]*data-testid="bot-delete-lockers-limit"[^>]*>([\s\S]*?)<\/p>/.exec(html);
  assert.ok(matched, `渲染结果里找不到常驻的上限提示节点：${html.slice(0, 400)}`);
  return matched[1];
}

/**
 * 21 条**都能结束**的占用者：服务端全给 `canKill:true`，前端一条都不拦 —— 正是 issue #879 的现场
 * （列表 21 行全勾得动，接口最多 20 个，勾满就是整单 400 `invalid_pids`）。
 */
const MANY_KILLABLE: LockerFixture[] = Array.from({ length: data.MAX_KILL_LOCKERS + 1 }, (_, index) => ({
  pid: 7000 + index,
  name: `worker-${index + 1}.exe`,
  kind: 'external',
  reason: 'cwd',
  files: [],
  canKill: true,
}));

/** 从头依次勾 `count` 个 —— 走真正的勾选函数，不是测试自己 `slice` 出一份状态。 */
function selectFirst(lockers: LockerFixture[], count: number): number[] {
  let selected: number[] = data.defaultSelectedPids(lockers);
  for (const locker of lockers.slice(0, count)) {
    selected = data.toggleLockerSelection(lockers, selected, locker.pid);
  }
  return selected;
}

test('勾选上限：21 条能结束的进程只勾得进 20 个，第 21 个 checkbox 是禁用的', async () => {
  assert.equal(MANY_KILLABLE.length, 21, 'fixture 是 21 条能结束的进程（20 + 1）');

  // 默认 0 选中：一个勾都没有，也没到上限（提示与禁用都不许提前出现）。
  const fresh = await renderLocked({
    lockers: MANY_KILLABLE,
    selectedPids: data.defaultSelectedPids(MANY_KILLABLE),
  });
  assert.doesNotMatch(fresh, /<input[^>]*type="checkbox"[^>]*\bchecked=""/, '默认一个都不勾');
  assert.ok(fresh.includes(data.killButtonText(0)), '没勾时还是那句引导语');
  // live region 常驻：未到上限时节点就在、`role=status` 也在，只是文本为空（否则 NVDA / JAWS 在文本出现那一刻
  // 才看到节点，会漏播）。未到上限时用 `sr-only` 收掉视觉占位，不用 `hidden`（那会退出无障碍树）。
  assert.ok(fresh.includes('data-testid="bot-delete-lockers-limit"'), '未到上限时节点也在（live region 常驻）');
  assert.equal(limitNoticeText(fresh), '', '未到上限时文本为空');
  assert.match(limitNoticeTag(fresh), /\brole="status"/, '未到上限时节点仍是 role=status');
  assert.match(limitNoticeTag(fresh), /\bsr-only\b/, '空文本用 sr-only 收掉视觉占位');
  assert.doesNotMatch(limitNoticeTag(fresh), /\bmt-2\b/, '空文本不占视觉间距');
  assert.doesNotMatch(limitNoticeTag(fresh), /\bhidden\b/, '不用 hidden（会退出无障碍树）');
  assert.doesNotMatch(limitNoticeTag(fresh), /aria-live=/, '不叠加 aria-live');
  assert.doesNotMatch(
    /<input[^>]*>/.exec(lockerRow(fresh, 7020))?.[0] ?? '',
    /\bdisabled=""/,
    '没到上限时第 21 个也勾得动（不能提前全灰）',
  );

  // 勾满 20 个（勾选状态由真正的纯函数算出来，再喂给受控视图）。
  const twenty = selectFirst(MANY_KILLABLE, data.MAX_KILL_LOCKERS);
  assert.equal(twenty.length, 20, '前 20 条都勾上了');
  const full = await renderLocked({ lockers: MANY_KILLABLE, selectedPids: twenty });

  const last = /<input[^>]*>/.exec(lockerRow(full, 7020))?.[0] ?? '';
  assert.match(last, /\bdisabled=""/, '到上限后第 21 个勾不动');
  assert.doesNotMatch(last, /\bchecked=""/, '第 21 个没勾上');
  // 已勾的行必须还能取消（否则用户被锁死在满格上）。
  assert.doesNotMatch(
    /<input[^>]*>/.exec(lockerRow(full, 7000))?.[0] ?? '',
    /\bdisabled=""/,
    '已勾的行随时能取消',
  );
  assert.ok(full.includes('结束选中的 20 个进程并继续删除'), '按钮还是 20 个（不多不少）');

  // 真的点一下第 21 个：选中数不变。
  const afterClick = data.toggleLockerSelection(MANY_KILLABLE, twenty, 7020);
  assert.deepEqual(afterClick, twenty, '到上限之后「新增」被忽略');
  assert.equal(afterClick.length, 20);
  const clicked = await renderLocked({ lockers: MANY_KILLABLE, selectedPids: afterClick });
  assert.ok(clicked.includes('结束选中的 20 个进程并继续删除'), '点完按钮文案仍是 20');
  assert.equal(data.killButtonText(afterClick.length), '结束选中的 20 个进程并继续删除');
});

test('上限提示：勾满 20 个文本出现，取消一个文本变空但节点仍在（英文界面也不漏中文）', async () => {
  const twenty = selectFirst(MANY_KILLABLE, data.MAX_KILL_LOCKERS);
  const full = await renderLocked({ lockers: MANY_KILLABLE, selectedPids: twenty });

  assert.ok(full.includes('data-testid="bot-delete-lockers-limit"'), '到上限要有那行提示');
  const limitTag = limitNoticeTag(full);
  assert.match(limitTag, /\brole="status"/, `上限提示要 role=status，读屏才念：${limitTag}`);
  assert.doesNotMatch(limitTag, /aria-live=/, '不叠加 aria-live（role=status 已是 polite）');
  assert.match(limitTag, /\bmt-2\b/, '有文本时用原来的间距');
  assert.doesNotMatch(limitTag, /\bsr-only\b/, '有文本时不套 sr-only（要看得见）');
  assert.ok(
    limitNoticeText(full).includes('一次最多结束 20 个进程。先处理这些；删除仍被占用时再处理下一批。'),
    `提示要说清上限与「下一批」：${full.slice(0, 500)}`,
  );
  assert.ok(full.includes('data-testid="bot-delete-lockers"'), '列表照旧照画');

  // 取消一个：**文本**变空，但节点仍在、`role=status` 仍在（这次修的就是这个：live region 不跟着文案走）。
  const nineteen = data.toggleLockerSelection(MANY_KILLABLE, twenty, twenty[0]);
  assert.equal(nineteen.length, 19);
  const relaxed = await renderLocked({ lockers: MANY_KILLABLE, selectedPids: nineteen });
  assert.ok(relaxed.includes('data-testid="bot-delete-lockers-limit"'), '未到上限时节点仍在');
  assert.equal(limitNoticeText(relaxed), '', '未到上限时文本变空（不是节点消失）');
  assert.match(limitNoticeTag(relaxed), /\brole="status"/, '节点仍在无障碍树里且仍是 role=status');
  assert.match(limitNoticeTag(relaxed), /\bsr-only\b/, '空文本用 sr-only 收掉视觉占位');
  assert.ok(!relaxed.includes('一次最多结束 20 个进程'), '文案也不许留着');
  assert.doesNotMatch(
    /<input[^>]*>/.exec(lockerRow(relaxed, 7020))?.[0] ?? '',
    /\bdisabled=""/,
    '腾出一格后第 21 个勾得动',
  );
  assert.equal(data.toggleLockerSelection(MANY_KILLABLE, nineteen, 7020).length, 20, '19 + 1 = 20');

  // 英文界面：提示照出现，而且不漏中文。
  try {
    i18n.setLocalePreference('en');
    const en = await renderLocked({ lockers: MANY_KILLABLE, selectedPids: twenty });
    const hint = /<p[^>]*data-testid="bot-delete-lockers-limit"[^>]*>[\s\S]*?<\/p>/.exec(en)?.[0] ?? '';
    assert.ok(hint.includes('At most 20 processes'), `英文提示要说清上限：${hint}`);
    assert.doesNotMatch(hint, /[\u4e00-\u9fff]/, `英文界面不漏中文：${hint}`);
  } finally {
    i18n.setLocalePreference('zh-Hans');
  }
});

test('提交路径：勾满 20 个时提交的 pids 恰好 20（不截断、不自动改选、一次点击一次请求）', async () => {
  // 21 条全点一遍：第 21 个进不去。
  let selection: number[] = data.defaultSelectedPids(MANY_KILLABLE);
  for (const locker of MANY_KILLABLE) {
    selection = data.toggleLockerSelection(MANY_KILLABLE, selection, locker.pid);
  }
  assert.equal(selection.length, 20, '21 条全点一遍只进去 20 个');
  assert.deepEqual(
    selection,
    MANY_KILLABLE.slice(0, 20).map((locker) => locker.pid),
    '先进去的 20 个，不自动改选',
  );

  const stub = stubFetch(() => ({ status: 200, body: { ok: true, killed: selection, failed: [] } }));
  try {
    const outcome = await data.killLockersThenDelete({
      botId: BOT.id,
      pids: selection,
      lockers: MANY_KILLABLE,
      // 重试删除由桩接住：这里只数 kill 那条请求。
      retryDelete: async () => {},
    });
    assert.equal(stub.calls.length, 1, '一次点击一次请求（kill 一次）');
    assert.equal(stub.calls[0].url, '/api/bots/bot-dj7z/dir-lockers/kill', '路由不变');
    assert.equal(stub.calls[0].method, 'POST');
    assert.deepEqual(Object.keys(stub.calls[0].body), ['pids'], 'body 只有 pids');
    assert.equal(stub.calls[0].body.pids.length, 20, '发出去的正好 20 个');
    assert.ok(stub.calls[0].body.pids.length <= data.MAX_KILL_LOCKERS, '永远不超过服务端上限');
    assert.equal(outcome.deleted, true, '结束后自动重试同一次删除并成功');
  } finally {
    stub.restore();
  }
});

test('MAX_KILL_LOCKERS = 20：20 之后拒绝新增，取消与不能结束的行不受限', () => {
  assert.equal(data.MAX_KILL_LOCKERS, 20, '服务端 MAX_KILL_PIDS = 20，前端多一个就整单 400');

  // 常量只住在前端这一处，且不 import 后端实现（web/ 与根是两套 tsconfig）。
  const source = readWebSource('lib/botData.ts');
  assert.match(source, /export const MAX_KILL_LOCKERS = 20;/, '常量就在 lib/botData');
  assert.doesNotMatch(source, /from ['"][^'"]*delete-lockers/, '不从后端 import（值靠对齐，不靠耦合）');

  const twenty = selectFirst(MANY_KILLABLE, 20);
  assert.deepEqual(data.toggleLockerSelection(MANY_KILLABLE, twenty, 7020), twenty, '第 21 个：勾选原样返回');
  assert.equal(
    data.toggleLockerSelection(MANY_KILLABLE, twenty, 7020),
    twenty,
    '没变化就返回同一份（引用不变，React 不白重渲染）',
  );
  assert.deepEqual(data.toggleLockerSelection(MANY_KILLABLE, twenty, 7000), twenty.slice(1), '到上限也能取消');
  assert.deepEqual(data.toggleLockerSelection(LOCKERS, [], 6262), [], 'canKill:false 的行点了不算');
  assert.deepEqual(data.toggleLockerSelection(LOCKERS, [], 1), [], 'self 行点了也不算');
  assert.deepEqual(data.toggleLockerSelection(LOCKERS, [], 4242), [4242], '能结束的行照常勾');

  // 计数只数「能结束且勾上」的行（按钮文案与上限共用这一份）。
  assert.equal(data.selectedLockerCount(LOCKERS, [4242, 6262, 1]), 1, 'canKill:false / self 不算数');
  assert.equal(data.selectedLockerCount(MANY_KILLABLE, twenty), 20);
  assert.equal(data.selectedLockerCount(MANY_KILLABLE, []), 0);

  // 接线：弹窗的勾选走这个纯函数，视图的 disabled 与行为同一份判定。
  const dialogsSource = readWebSource('features/dialogs/BotDataDialogs.tsx');
  assert.match(
    dialogsSource,
    /setSelectedPids\(\(prev\) => toggleLockerSelection\(lockers, prev, pid\)\)/,
    'onToggleLocker 必须走纯函数（视图禁用与实际行为同源）',
  );
  assert.match(dialogsSource, /const atKillLimit = selectedCount >= MAX_KILL_LOCKERS;/, '上限判定用同一个常量');
  assert.match(dialogsSource, /disabled=\{!killable \|\| killing \|\| cappedOut\}/, '勾满后未勾的行 disabled');
});

/**
 * 服务端的 `locker.note` 是**中文字面量**（给工具 / 日志看）：平台进程那句「pi-bot 的 ACP 进程」、弱证据那句
 * 「命令行里出现了这个目录」。直接渲染它，英文 / 繁体界面就会漏出中文 —— 所以视图一个字都不读 `note`：
 * 平台行改用 `dialogs.botData.lockerPlatformNote`，`command-line` 的行已经由行内原因说了一遍，不叠第二句。
 *
 * 断言用哨兵 note 而不是「pi-bot 的 ACP 进程」：后者和 zh-Hans 译文一模一样，写错了也看不出来。
 */
test('被占用视图：平台行的说明走 i18n，服务端 note 原文不进 UI，命令行行不叠第二句', async () => {
  const PLATFORM_SERVER_NOTE = 'SERVER-NOTE-PLATFORM-不该进UI';
  const CMDLINE_SERVER_NOTE = 'SERVER-NOTE-CMDLINE-不该进UI';
  const lockers: LockerFixture[] = [
    {
      pid: 4242,
      name: 'mcode.exe',
      kind: 'platform',
      reason: 'cwd',
      files: [],
      canKill: true,
      note: PLATFORM_SERVER_NOTE,
    },
    {
      pid: 6262,
      name: 'explorer.exe',
      kind: 'possible',
      reason: 'command-line',
      files: [],
      canKill: false,
      note: CMDLINE_SERVER_NOTE,
    },
  ];

  const zh = await renderLocked({ lockers });
  const platformRow = lockerRow(zh, 4242);
  assert.ok(platformRow.includes('data-testid="bot-delete-locker-note-4242"'), '平台行要有自己那句说明');
  assert.ok(platformRow.includes('pi-bot 的 ACP 进程'), `平台行说的是本地化文案：${platformRow}`);
  assert.ok(!zh.includes('SERVER-NOTE-PLATFORM'), '服务端 note 原文一个字都不许进界面');

  const cmdlineRow = lockerRow(zh, 6262);
  assert.ok(!cmdlineRow.includes('data-testid="bot-delete-locker-note-6262"'), '命令行行不额外加 note');
  assert.equal((cmdlineRow.match(/命令行里出现了这个目录/g) ?? []).length, 1, '那句话说一遍就够');
  assert.ok(!zh.includes('SERVER-NOTE-CMDLINE'), '命令行行的服务端 note 同样不进界面');

  // 同一份列表、英文界面：平台行说英文，而且整行里一个汉字都没有（note 漏进来就会在这里红）。
  try {
    i18n.setLocalePreference('en');
    const en = await renderLocked({ lockers });
    const enPlatformRow = lockerRow(en, 4242);
    assert.ok(enPlatformRow.includes('data-testid="bot-delete-locker-note-4242"'), '英文界面同样有那句说明');
    assert.match(enPlatformRow, /ACP process/, `英文界面下平台行要说英文：${enPlatformRow}`);
    assert.doesNotMatch(enPlatformRow, /[\u4e00-\u9fff]/, `英文界面的平台行不许出现中文：${enPlatformRow}`);
    assert.doesNotMatch(lockerRow(en, 6262), /[\u4e00-\u9fff]/, '命令行那一行同样不许出现中文');
    assert.ok(!en.includes('SERVER-NOTE'), '英文界面里也不许出现服务端 note 原文');
  } finally {
    i18n.setLocalePreference('zh-Hans');
  }
});

test('接线：409 的 truncated 从 BotDirLockedError 进锁视图（state 每次 showLocked 覆盖）', () => {
  // SSR 不跑 effect、点不了按钮：state → view 这一跳只能从源码钉（行为侧已由上面的受控视图用例盖住）。
  const source = readWebSource('features/dialogs/BotDataDialogs.tsx');
  assert.match(
    source,
    /setTruncated\(locked\.truncated === true\)/,
    'showLocked 必须把这一份列表的 truncated 记下来（每次覆盖，不带上一份）',
  );
  assert.match(source, /truncated=\{truncated\}/, 'DeleteBotDialog 必须把它交给锁视图；不然提示永远不出现');
});

test('结束进程：POST /dir-lockers/kill，body 只有 pids，结果原样交回', async () => {
  const reply = { ok: false, killed: [4242], failed: [{ pid: 5151, message: '权限不足' }] };
  const stub = stubFetch(() => ({ status: 200, body: reply }));
  try {
    const result = await data.killBotDirLockers(BOT.id, [4242, 5151]);

    assert.equal(stub.calls.length, 1, '一次点击一次请求');
    assert.equal(stub.calls[0].url, '/api/bots/bot-dj7z/dir-lockers/kill');
    assert.equal(stub.calls[0].method, 'POST');
    assert.deepEqual(stub.calls[0].body, { pids: [4242, 5151] }, 'body 只有 pids');
    assert.deepEqual(result, reply, '逐项结果原样交回（不吞 failed）');
    assert.equal(data.killBotDirLockersPath('bot-a/b'), '/api/bots/bot-a%2Fb/dir-lockers/kill', 'id 要编码');
  } finally {
    stub.restore();
  }
});

test('删除被占用：409 转成 BotDirLockedError（列表完整、请求只有一次、purge 选择不变）', async () => {
  const body = {
    error: '删除失败：Bot 目录被 4 个进程占用。结束它们后可以继续删除。',
    code: 'bot_dir_locked',
    detail: "EPERM: operation not permitted, rename 'C:\\pi-bot\\bots\\bot-dj7z' -> 'C:\\pi-bot\\trash\\x'",
    lockers: LOCKERS,
  };
  const stub = stubFetch(() => ({ status: 409, body }));
  try {
    await assert.rejects(
      () => data.deleteBot(BOT.id, true),
      (err: any) => {
        assert.ok(data.isBotDirLockedError(err), '要认得出这是「被占用」而不是普通失败');
        assert.ok(err instanceof data.BotDirLockedError);
        assert.equal(err.name, 'BotDirLockedError');
        assert.equal(err.message, body.error, '文案还是服务端那句');
        assert.equal(err.detail, body.detail, '原始 rename 报错留着排查');
        assert.deepEqual(err.lockers, LOCKERS, '进程列表完整带上来');
        assert.equal(err.scanError, undefined, '没扫错就没有 scanError');
        return true;
      },
    );
    assert.equal(stub.calls.length, 1, '不重试、不预检');
    assert.equal(stub.calls[0].url, '/api/bots/bot-dj7z?purgeConversations=1', '被占用也是同一次 DELETE，参数不变');
    assert.equal(stub.calls[0].method, 'DELETE');
  } finally {
    stub.restore();
  }
});

test('删除被占用：409 但扫不到进程 / 普通 500 —— 两种都别认错', async () => {
  // 扫不到：仍然是被占用（空列表），不是「删掉了」。
  const empty = stubFetch(() => ({
    status: 409,
    body: { error: '删除失败：Bot 目录被占用，但没能确定是哪个进程。', code: 'bot_dir_locked', lockers: [] },
  }));
  try {
    await assert.rejects(
      () => data.deleteBot(BOT.id, false),
      (err: any) => {
        assert.ok(data.isBotDirLockedError(err));
        assert.deepEqual(err.lockers, [], '空列表照实交出去（界面走「重试删除」）');
        assert.equal(err.message, '删除失败：Bot 目录被占用，但没能确定是哪个进程。');
        return true;
      },
    );
  } finally {
    empty.restore();
  }

  // 普通失败（非 Windows / 别的错误码）：还是原来那种 Error，不许被当成「可结束进程」。
  const plain = stubFetch(() => ({ status: 500, body: { error: '删除失败：磁盘满' } }));
  try {
    await assert.rejects(
      () => data.deleteBot(BOT.id, false),
      (err: any) => {
        assert.equal(data.isBotDirLockedError(err), false, '500 不是被占用');
        assert.equal(err.message, '删除失败：磁盘满');
        assert.equal(err.lockers, undefined);
        return true;
      },
    );
  } finally {
    plain.restore();
  }
});

test('删除被占用：409 body 里的 truncated 进 BotDirLockedError（没这个字段时是 false）', async () => {
  const stub = stubFetch(() => ({
    status: 409,
    body: {
      error: '删除失败：Bot 目录被很多进程占用。结束它们后可以继续删除。',
      code: 'bot_dir_locked',
      lockers: LOCKERS,
      truncated: true,
    },
  }));
  try {
    await assert.rejects(
      () => data.deleteBot(BOT.id, false),
      (err: any) => {
        assert.ok(data.isBotDirLockedError(err));
        assert.equal(err.truncated, true, 'body 说只扫了一部分，前端就得知道（否则界面会当它是完整列表）');
        assert.deepEqual(err.lockers, LOCKERS, '列表照旧完整带上来');
        return true;
      },
    );
    assert.equal(stub.calls.length, 1, '不重试、不预检');
    assert.equal(stub.calls[0].url, '/api/bots/bot-dj7z', '被占用也是同一次 DELETE');
  } finally {
    stub.restore();
  }

  // 旧服务端 / body 里没这个字段：缺省 false，不编一个 true 出来。
  const plain = stubFetch(() => ({
    status: 409,
    body: { error: '删除失败：Bot 目录被占用，但没能确定是哪个进程。', code: 'bot_dir_locked', lockers: [] },
  }));
  try {
    await assert.rejects(
      () => data.deleteBot(BOT.id, false),
      (err: any) => {
        assert.equal(err.truncated, false, '没给就是「完整」（不是「可能不全」）');
        return true;
      },
    );
  } finally {
    plain.restore();
  }

  // 构造函数本身：只认 `true` 字面量。
  assert.equal(new data.BotDirLockedError('x').truncated, false, '不传就是 false');
  assert.equal(new data.BotDirLockedError('x', { truncated: true }).truncated, true);
  assert.equal(new data.BotDirLockedError('x', { truncated: 'yes' as any }).truncated, false, '字符串不算真');
});

test('结束进程后自动重试同一次删除：一次点击 = 一次 kill + 一次 DELETE', async () => {
  let deletes = 0;
  const kills: Array<{ botId: string; pids: number[] }> = [];
  const ok = await data.killLockersThenDelete({
    botId: BOT.id,
    pids: [4242],
    lockers: LOCKERS,
    retryDelete: async () => {
      deletes += 1;
    },
    kill: async (botId: string, pids: number[]) => {
      kills.push({ botId, pids });
      return { ok: true, killed: pids.slice(), failed: [] };
    },
  });

  assert.deepEqual(kills, [{ botId: BOT.id, pids: [4242] }], '只结束勾选的那一个');
  assert.equal(deletes, 1, '结束成功后自动重试一次删除（不用用户再点）');
  assert.deepEqual(ok, { deleted: true, killed: [4242], failures: [] });
});

test('结束进程后仍然 409 / 重试删除报错 / kill 请求失败：三种都交回去，不吞', async () => {
  const next = new data.BotDirLockedError('还有进程占用', {
    lockers: [{ pid: 9999, name: 'node.exe', kind: 'external', reason: 'cwd', files: [], canKill: true }],
  });
  const stillLocked = await data.killLockersThenDelete({
    botId: BOT.id,
    pids: [5151],
    lockers: LOCKERS,
    kill: async () => ({ ok: false, killed: [], failed: [{ pid: 5151, message: '权限不足' }] }),
    retryDelete: async () => {
      throw next;
    },
  });
  assert.equal(stillLocked.deleted, false);
  assert.equal(stillLocked.locked?.lockers[0]?.pid, 9999, '换的是服务端新扫的列表');
  assert.deepEqual(
    stillLocked.failures,
    [{ pid: 5151, name: 'Code.exe', message: '权限不足' }],
    '失败项要配上名字（服务端只回 pid）',
  );

  let deletes = 0;
  const other = await data.killLockersThenDelete({
    botId: BOT.id,
    pids: [4242],
    lockers: LOCKERS,
    kill: async () => ({ ok: true, killed: [4242], failed: [] }),
    retryDelete: async () => {
      deletes += 1;
      throw new Error('删除失败：磁盘满');
    },
  });
  assert.equal(other.deleted, false);
  assert.equal(other.error?.message, '删除失败：磁盘满', '非占用失败原样带出（界面显示服务端那句话）');
  assert.equal(deletes, 1);

  let killRequests = 0;
  await assert.rejects(
    () =>
      data.killLockersThenDelete({
        botId: BOT.id,
        pids: [4242],
        lockers: LOCKERS,
        kill: async () => {
          killRequests += 1;
          throw new Error('结束进程失败：只有 Windows 支持结束占用进程');
        },
        retryDelete: async () => {
          deletes += 1;
        },
      }),
    /只有 Windows 支持结束占用进程/,
    'kill 请求本身失败要往上抛（弹窗显示原因）',
  );
  assert.equal(killRequests, 1);
  assert.equal(deletes, 1, 'kill 失败时不许再去删一次');
});

test('纯函数：默认全不勾、能不能结束、行内原因、按钮文案', () => {
  assert.deepEqual(data.defaultSelectedPids(LOCKERS), [], '默认一个都不勾（含平台自己的 ACP 进程）');
  assert.deepEqual(data.defaultSelectedPids([]), []);

  assert.equal(data.lockerKillable(LOCKERS[0]), true);
  assert.equal(data.lockerKillable(LOCKERS[2]), false, 'canKill:false 的行不许结束');
  assert.equal(data.lockerKillable(LOCKERS[3]), false, 'self 永远不许结束');
  assert.equal(data.lockerKillable({ ...LOCKERS[0], kind: 'self' }), false, 'kind:self 即使 canKill:true 也不许');

  assert.equal(data.lockerReasonText(LOCKERS[1]), '占用了 home/a.txt');
  assert.equal(data.lockerReasonText(LOCKERS[0]), '工作目录在这个 Bot 的目录里');
  assert.equal(data.lockerReasonText(LOCKERS[2]), '命令行里出现了这个目录');
  assert.equal(data.lockerReasonText({ ...LOCKERS[1], files: [] }), '占用了这个 Bot 目录里的文件');

  assert.equal(data.killButtonText(0), '先勾选要结束的进程');
  assert.equal(data.killButtonText(1), '结束选中的 1 个进程并继续删除');
});

test('withErrorCode 多挂一个 body（message / code / status 行为不变）', () => {
  const body = { error: 'x', code: 'bot_dir_locked', lockers: [4242] };
  const err = apiClient.withErrorCode(new Error('服务端那句话'), body, 409);

  assert.equal(err.body, body, 'body 是原样挂上去的（同一个对象，不复制不裁剪）');
  assert.equal(err.code, 'bot_dir_locked');
  assert.equal(err.status, 409);
  assert.equal(err.message, '服务端那句话', '文案还是那一句');
  assert.equal(err.name, 'Error', '不换类型，老调用方不受影响');

  const plain = apiClient.withErrorCode(new Error('y'), null);
  assert.equal(plain.body, null, '没有响应体时是明确的 null');
  assert.equal(plain.code, undefined);
  assert.equal(plain.status, undefined);
});

/**
 * Bot 批量导入（跨实例迁移 v1，`docs/bot-transfer.md` §3.2 / §3.3 / §5）的前端口径。
 *
 * 三层（与导出那份同构）：
 * 1. **展示**：`ImportPanelView` 状态进、HTML 出 —— 确认按钮**只在预览之后**出现、预览表带改名与逐只警告、
 *    导入中按钮禁用、失败给服务端原话 + 一句怎么办 + 「重新选择」、结果带 created / failed / skipped 与备份路径；
 * 2. **请求**：预览是 multipart（字段 `file`）、提交是 JSON（`{ token, confirm: true }`），各**恰好一次**；
 * 3. **纯逻辑**：错误码 → 提示 / 是否必须重选、预览与结果的宽松归一、计数与摘要文案。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';
import { appearsBefore, findAll, findCalls, findMounts, jsxAttrText, parseWebSource } from './helpers/web-ast.js';
import { BOT_TRANSFER_ERROR_CODES, BOT_TRANSFER_LIMITS, BOT_TRANSFER_RESELECT_CODES } from '../src/contracts/bot-transfer.js';

const { ImportPanelView } = await importWeb<{ ImportPanelView: any }>('features/transfer/ImportPanel');
const { commitTransfer, previewTransferZip } = await importWeb<{
  commitTransfer: (token: string) => Promise<any>;
  previewTransferZip: (file: any) => Promise<any>;
}>('features/transfer/api');
const logic = await importWeb<{
  TRANSFER_ERROR_HINT: Record<string, string>;
  TRANSFER_ERROR_FALLBACK: string;
  commitProgressText: (preview: any) => string;
  confirmButtonLabel: (preview: any, committing: boolean) => string;
  initialImportState: () => any;
  normalizeCommitResult: (raw: unknown) => any;
  normalizePreview: (raw: unknown) => any;
  previewCountsText: (counts: any) => string;
  previewExpiryText: (expiresAt: number | undefined) => string;
  previewSourceText: (preview: any) => string;
  renamedCount: (preview: any) => number;
  resultBackupText: (result: any) => string;
  resultFailureHint: (result: any) => string;
  resultSummaryText: (result: any) => string;
  skippedText: (item: any) => string;
  transferErrorView: (error: unknown) => any;
}>('features/transfer/logic');

/**
 * 时区：本文件断言的是**具体钟点**（`16:10`、`2026-12-01 16:00`），而 `formatClock` / `formatTransferTime`
 * 按**本地时区**渲染。把本进程的时区钉死在东八区，期望值才在任何机器上都成立：UTC 机器（jp-arm 默认
 * `TZ=UTC`）上同一个时间戳会渲染成 `08:10`，那是机器的时区，不是产品的问题。
 *
 * 两个要点：
 * 1. 必须在下面 `PREVIEW` 构造之前赋值——它用 `new Date(2026, 11, 1, 16, 10)` 按**本地时区**取时间戳，
 *    晚一步就钉不住了（`expiresAt` 是 UTC 时间戳，取完再改时区，两边就对不上）；
 * 2. 没有把期望值改成迁就 UTC：那样东八区机器上反而验不到「按本地时区展示」这件事。
 */
process.env.TZ = 'Asia/Shanghai';

test('时区钉在 Asia/Shanghai：本文件的具体钟点才能跨机器成立', () => {
  assert.equal(new Date(2026, 11, 1, 16, 10).getTimezoneOffset(), -480, 'TZ 没生效（机器缺 tzdata？）');
});

// --------------------------------------------------------------------------- 夹具（字段与 §3.2 / §3.3 逐字对齐）

const PREVIEW = {
  token: 'tok-single-use',
  expiresAt: new Date(2026, 11, 1, 16, 10).getTime(),
  source: { piBotVersion: '0.40.1', exportedAt: '2026-12-01T08:00:00.000Z' },
  bots: [
    {
      sourceId: 'pi-bot',
      targetId: 'pi-bot',
      renamed: false,
      name: 'Pi Bot',
      counts: { memoryFiles: 3, skills: 2, conversations: 1, entries: 123 },
      warnings: [],
    },
    {
      sourceId: 'bot-gc2k',
      targetId: 'bot-gc2k-2',
      renamed: true,
      name: 'AI对话采集',
      counts: { memoryFiles: 1, skills: 0, conversations: 2, entries: 45 },
      warnings: ['权限设置未导入', '附件 2 个未导入'],
    },
  ],
  warnings: ['源版本 0.40.1 与目标 0.40.1 一致'],
};

const RESULT = {
  created: [{ sourceId: 'pi-bot', targetId: 'pi-bot' }],
  failed: [{ sourceId: 'bot-gc2k', error: '目录写入失败：EPERM' }],
  skipped: [{ sourceId: 'bot-old', reason: '只导 DM 主对话' }],
  backup: '/home/dev/.pi-bot/backups/import-20261201-160000',
  warnings: ['目标实例的 USER.md 已保留（不覆盖、不合并）', '权限设置未导入（用目标实例默认）'],
};

const stateOf = (over: Record<string, unknown> = {}): any => ({ ...logic.initialImportState(), ...over });

const render = (state: any): Promise<string> =>
  renderUi(h(ImportPanelView, { state, onPickFile: () => {}, onConfirm: () => {}, onReset: () => {} }));

const countOf = (html: string, needle: string): number => html.split(needle).length - 1;

const tagWithTestId = (html: string, testId: string): string => {
  const at = html.indexOf(`data-testid="${testId}"`);
  assert.ok(at >= 0, `页面上找不到 data-testid="${testId}"：${html.slice(0, 400)}`);
  return html.slice(html.lastIndexOf('<', at), html.indexOf('>', at) + 1);
};

const textOf = (html: string, testId: string): string => {
  const at = html.indexOf(`data-testid="${testId}"`);
  assert.ok(at >= 0, `页面上找不到 data-testid="${testId}"：${html.slice(0, 400)}`);
  const start = html.indexOf('>', at) + 1;
  return html.slice(start, html.indexOf('<', start));
};

// --------------------------------------------------------------------------- 展示：起始 / 上传中

test('起始态：只有一个选文件入口，确认按钮还没出现', async () => {
  const html = await render(stateOf());

  assert.ok(html.includes('data-testid="transfer-import-select"'), '选文件入口在');
  assert.ok(tagWithTestId(html, 'transfer-import-input').includes('accept=".zip,application/zip"'), '只收 zip');
  assert.equal(countOf(html, 'data-testid="transfer-import-confirm"'), 0, '没预览就不许出现确认按钮');
  assert.equal(countOf(html, 'data-testid="transfer-import-preview"'), 0);
  assert.ok(html.includes('还没选文件'), '占位说明能选什么');
  assert.equal(html.includes('undefined'), false);
});

test('上传解析中：有进行中的提示，选文件与确认都停用', async () => {
  const html = await render(stateOf({ phase: 'previewing', fileName: 'pi-bot-bots.zip' }));

  assert.ok(html.includes('data-testid="transfer-import-previewing"'));
  assert.ok(html.includes('正在上传并解析包内容'));
  assert.ok(tagWithTestId(html, 'transfer-import-input').includes('disabled=""'), '解析中不能再选一个文件');
  assert.equal(countOf(html, 'data-testid="transfer-import-confirm"'), 0);
  assert.ok(html.includes('pi-bot-bots.zip'), '选中的文件名要显示出来');
});

// --------------------------------------------------------------------------- 展示：预览

test('预览：逐只列 sourceId → targetId、改名标记、计数与逐只警告；确认按钮此刻才出现', async () => {
  const html = await render(stateOf({ phase: 'preview', preview: PREVIEW, fileName: 'pi-bot-bots.zip' }));

  assert.equal(countOf(html, 'data-testid="transfer-import-bot"'), 2, '两只 Bot 各一行');
  assert.equal(countOf(html, 'data-testid="transfer-import-renamed"'), 1, '只有同名冲突的那只带改名标记');
  assert.ok(html.includes('同名冲突，已改名'));
  assert.ok(html.includes('>bot-gc2k-2<'), '目标 id（改名后的）要显示');
  assert.ok(html.includes(logic.previewCountsText(PREVIEW.bots[0].counts)), '计数按 §3.2 的口径显示');
  assert.ok(html.includes('记忆 3 个文件 · 技能 2 个 · 会话 1 个（共 123 条消息）'));
  assert.equal(countOf(html, 'data-testid="transfer-import-warning"'), 2, '逐只警告一条不少');
  assert.ok(html.includes('附件 2 个未导入'));
  assert.equal(countOf(html, 'data-testid="transfer-import-global-warning"'), 1, '包级警告单独一块');
  assert.ok(html.includes('源版本 0.40.1 与目标 0.40.1 一致'));
  assert.ok(html.includes(logic.previewSourceText(PREVIEW)));
  assert.ok(html.includes(logic.previewExpiryText(PREVIEW.expiresAt)), '预览有效期写出来');

  assert.equal(countOf(html, 'data-testid="transfer-import-confirm"'), 1, '预览之后才出现确认按钮');
  assert.ok(
    html.includes(`>${logic.confirmButtonLabel(PREVIEW, false)}<`),
    '确认按钮的文案来自 confirmButtonLabel（有改名时给个数）',
  );
  assert.ok(html.includes('>确认导入 2 只（1 只改名）<'));
});

test('导入中：确认按钮禁用并换词，逐只行标注等待，顶部给进度说明', async () => {
  const html = await render(stateOf({ phase: 'committing', preview: PREVIEW, fileName: 'pi-bot-bots.zip' }));

  const confirm = tagWithTestId(html, 'transfer-import-confirm');
  assert.ok(confirm.includes('disabled=""'), '导入中不许重复提交（409 会拒同一个 token）');
  assert.ok(html.includes('>正在导入…<'), '导入中按钮换成进度文案');
  assert.ok(html.includes('data-testid="transfer-import-committing"'));
  assert.ok(html.includes(logic.commitProgressText(PREVIEW)), '进度说明带总数');
  assert.equal(countOf(html, 'data-testid="transfer-import-row-state"'), 2, '每一只都标出还在等');
  assert.ok(html.includes('等待创建…'));
});

// --------------------------------------------------------------------------- 展示：错误

test('版本不匹配：服务端原话 + 可照做的提示 + 「重新选择」，不再显示确认', async () => {
  const error = logic.transferErrorView(
    Object.assign(new Error('包版本 0.39.0 与当前实例 0.40.1 不一致'), { code: 'version_mismatch', status: 400 }),
  );
  const html = await render(stateOf({ phase: 'error', error, fileName: 'old.zip' }));

  assert.ok(html.includes('data-testid="transfer-import-error"'));
  assert.ok(html.includes('role="alert"'));
  assert.ok(html.includes('包版本 0.39.0 与当前实例 0.40.1 不一致'), '服务端原话原样显示');
  assert.equal(textOf(html, 'transfer-import-error-hint'), logic.TRANSFER_ERROR_HINT.version_mismatch);
  assert.ok(html.includes('data-testid="transfer-import-reselect"'), '必须给「重新选择」');
  assert.ok(html.includes('重新选择'));
  assert.equal(countOf(html, 'data-testid="transfer-import-confirm"'), 0, '要重选的错误不能再点确认');
  assert.equal(countOf(html, 'data-testid="transfer-import-preview"'), 0);
});

test('非重选类错误（网络）：也给「重新选择」，但文案不冒充版本/坏包', async () => {
  const error = logic.transferErrorView(new TypeError('Failed to fetch'));
  const html = await render(stateOf({ phase: 'error', error, preview: PREVIEW, fileName: 'pi-bot-bots.zip' }));

  assert.ok(html.includes(error.message), '网络失败也要显示一句人话');
  assert.match(error.message, /连不上服务/);
  assert.ok(html.includes(error.hint));
  assert.ok(html.includes('data-testid="transfer-import-reselect"'));
  assert.equal(countOf(html, 'data-testid="transfer-import-confirm"'), 1, '预览还在，可以再点确认');
  assert.ok(html.includes('data-testid="transfer-import-preview"'));
});

// --------------------------------------------------------------------------- 展示：结果

test('结果：created / failed / skipped 三份清单 + 备份路径 + 部分失败的处置建议', async () => {
  const html = await render(stateOf({ phase: 'done', result: RESULT, preview: PREVIEW }));

  assert.ok(html.includes('data-testid="transfer-import-result"'));
  assert.equal(textOf(html, 'transfer-import-summary'), '已创建 1 只 · 失败 1 只 · 跳过 1 只');
  assert.equal(countOf(html, 'data-testid="transfer-import-created"'), 1);
  assert.equal(countOf(html, 'data-testid="transfer-import-failed"'), 1);
  assert.equal(countOf(html, 'data-testid="transfer-import-skipped"'), 1);
  assert.ok(html.includes('目录写入失败：EPERM'), '失败原因是服务端原话');
  assert.ok(html.includes('只导 DM 主对话'));
  assert.ok(html.includes(RESULT.backup), '备份路径要能看到');
  assert.equal(
    countOf(html, 'data-testid="transfer-import-result-warning"'),
    2,
    '整包级说明（USER.md 保留 / 权限未导入）要逐条列出来',
  );
  assert.ok(html.includes('权限设置未导入'));
  assert.ok(html.includes(logic.resultFailureHint(RESULT)), '部分失败要给处置建议');
  assert.equal(countOf(html, 'data-testid="transfer-import-confirm"'), 0, '完成后不再显示确认');
  assert.equal(countOf(html, 'data-testid="transfer-import-again"'), 1, '给「再导入一个」');
  assert.equal(countOf(html, 'data-testid="transfer-import-preview"'), 0, '结果不叠在预览上');
});

test('结果：一只没失败时不出现处置建议（不制造焦虑）', async () => {
  const ok = { created: RESULT.created, failed: [], skipped: [], backup: RESULT.backup, warnings: RESULT.warnings };
  const html = await render(stateOf({ phase: 'done', result: ok }));

  assert.equal(countOf(html, 'data-testid="transfer-import-failed"'), 0);
  assert.equal(countOf(html, 'data-testid="transfer-import-skipped"'), 0);
  assert.equal(html.includes(logic.resultFailureHint(RESULT)), false);
});

test('窄屏结构：操作条吸底、预览列表自己滚、长 id 换行、不画表格', async () => {
  const html = await render(stateOf({ phase: 'preview', preview: PREVIEW }));

  assert.ok(html.includes('sticky bottom-0'), '底部操作条吸在滚动区底部');
  assert.ok(html.includes('max-h-[320px]'), '预览列表限高');
  assert.ok(html.includes('overflow-y-auto'), '列表自己纵向滚动');
  assert.ok(html.includes('break-all'), '长 id / 路径要能断行');
  assert.equal(html.includes('<table'), false, '窄屏不画表格');
});

// --------------------------------------------------------------------------- 请求

test('previewTransferZip：一次调用恰好一个 multipart POST，字段名 `file`', async () => {
  const original = globalThis.fetch;
  const calls: Array<{ url: string; init: any }> = [];
  (globalThis as any).fetch = async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 200, json: async () => PREVIEW };
  };
  try {
    const file = new File(['PK'], 'pi-bot-bots.zip', { type: 'application/zip' });
    const preview = await previewTransferZip(file);

    assert.equal(calls.length, 1, '一次调用 = 一次请求');
    assert.equal(calls[0].url, '/api/bots/transfer/preview');
    assert.equal(calls[0].init.method, 'POST');
    assert.ok(calls[0].init.body instanceof FormData, '预览是 multipart');
    const uploaded = (calls[0].init.body as FormData).get('file');
    assert.ok(uploaded instanceof File);
    assert.equal((uploaded as File).name, 'pi-bot-bots.zip');
    assert.equal(calls[0].init.headers, undefined, 'multipart 的 boundary 由浏览器自己带，别手写 Content-Type');
    assert.equal(preview.token, PREVIEW.token);
    assert.equal(preview.bots.length, 2);
  } finally {
    (globalThis as any).fetch = original;
  }
});

test('previewTransferZip：400 `bad_zip` 抛出带 code 的 Error（预览不会假装成功）', async () => {
  const original = globalThis.fetch;
  (globalThis as any).fetch = async () => ({
    ok: false,
    status: 400,
    json: async () => ({ error: '压缩包损坏，无法读取', code: 'bad_zip' }),
  });
  try {
    await assert.rejects(
      () => previewTransferZip(new File(['x'], 'bad.zip', { type: 'application/zip' })),
      (error: any) => {
        assert.equal(error.message, '压缩包损坏，无法读取');
        assert.equal(error.code, 'bad_zip');
        assert.equal(error.status, 400);
        return true;
      },
    );
  } finally {
    (globalThis as any).fetch = original;
  }
});

test('commitTransfer：一次调用恰好一个 JSON POST `{ token, confirm: true }`', async () => {
  const original = globalThis.fetch;
  const calls: Array<{ url: string; init: any }> = [];
  (globalThis as any).fetch = async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 200, text: async () => JSON.stringify(RESULT) };
  };
  try {
    const result = await commitTransfer('tok-single-use');

    assert.equal(calls.length, 1, '一次调用 = 一次请求（重复提交由后端 409 拒）');
    assert.equal(calls[0].url, '/api/bots/transfer/commit');
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].init.body), { token: 'tok-single-use', confirm: true });
    assert.equal(result.created[0].targetId, 'pi-bot');
    assert.equal(result.backup, RESULT.backup);
  } finally {
    (globalThis as any).fetch = original;
  }
});

// --------------------------------------------------------------------------- 接线：导入成功后刷新 Bot 列表（复核 MI-3）

/**
 * 复核 MI-3：导入完成后「导出 Bot」还列着打开设置时那份，要关弹窗重开才看到新 Bot。
 *
 * 这条**不从文案/字符串**上验，而是钉住四段接线（少一段行为就断，且断在哪一段肉眼很难看出来）：
 * 1. `useSettingsForm` 把「拉 Bot 列表」做成 `reloadBots`（仍是 `/api/bots`，失败退回 `allBots`），打开设置时调它；
 * 2. 它出现在 hook 的返回值里；
 * 3. `SettingsTabContent` → `TransferTab` → `ImportPanel` 一路把回调传下去；
 * 4. `ImportPanel` 只在**提交成功**那条分支里调一次，且在 `commitTransfer` 之后、`useCallback` 之内（不是渲染路径）。
 *
 * 真浏览器里「点一次确认就多一次 `/api/bots`、列表长出新的 id」由 `test/web-transfer-ui.test.ts` 验。
 */
test('接线：导入成功回 settings 的 reloadBots（SettingsTabContent → TransferTab → ImportPanel，提交分支里恰好一次）', () => {
  const HOOK = 'features/settings/modal/useSettingsForm.ts';
  const TAB_CONTENT = 'features/settings/modal/SettingsTabContent.tsx';
  const TRANSFER_TAB = 'features/transfer/TransferTab.tsx';
  const IMPORT_PANEL = 'features/transfer/ImportPanel.tsx';

  // 1. reloadBots 还是那一个 /api/bots，失败退回 props 给的名单；打开设置时调的就是它。
  const hook = parseWebSource(HOOK);
  const reloadDef = findAll(hook, 'VariableDeclarator', (node) => node.id?.name === 'reloadBots')[0];
  assert.ok(reloadDef !== undefined, 'useSettingsForm 里没有 reloadBots：导入成功后没有可以重取列表的入口');
  const reloadCalls = findCalls(reloadDef.init, 'api');
  assert.equal(reloadCalls.length, 1, 'reloadBots 应当只发一个请求');
  const reloadApiUrl = findAll(reloadCalls[0], 'Literal').map((node) => node.value);
  assert.ok(reloadApiUrl.includes('/api/bots'), `reloadBots 请求的不是 /api/bots：${JSON.stringify(reloadApiUrl)}`);
  assert.ok(
    findAll(reloadDef.init, 'Identifier').some((node) => node.name === 'allBotsRef'),
    'reloadBots 失败时要退回调用方给的 allBots（旁路数据不该挡住设置页）',
  );
  const openEffect = findAll(hook, 'CallExpression', (node) => node.callee?.name === 'useEffect').find((node) =>
    findAll(node, 'Identifier').some((inner) => inner.name === 'reloadBots'),
  );
  assert.ok(openEffect !== undefined, '「打开设置」的 effect 没有调用 reloadBots：首次打开就没有 Bot 列表');

  // 2. 暴露给迁移页。
  const returnedWithReload = findAll(hook, 'ObjectExpression').some((node) =>
    (node.properties ?? []).some(
      (property: any) => property.type === 'Property' && (property.key?.name ?? property.key?.value) === 'reloadBots',
    ),
  );
  assert.ok(returnedWithReload, 'reloadBots 没加进 useSettingsForm 的返回值');

  // 3. 一路传下去，而不是在迁移页里另发一个 /api/bots（判定与文案同源）。
  const [transferMount] = findMounts(TAB_CONTENT, 'TransferTab', { withAncestors: true });
  assert.ok(transferMount !== undefined, 'SettingsTabContent 里找不到 TransferTab 的挂载点');
  assert.equal(
    jsxAttrText(TAB_CONTENT, transferMount.node, 'onImported'),
    'form.reloadBots',
    'TransferTab 没有拿到 form.reloadBots：导入完成后不会重取列表',
  );

  const [importMount] = findMounts(TRANSFER_TAB, 'ImportPanel', { withAncestors: true });
  assert.ok(importMount !== undefined, 'TransferTab 里找不到 ImportPanel 的挂载点');
  assert.equal(jsxAttrText(TRANSFER_TAB, importMount.node, 'onImported'), 'onImported', 'TransferTab 没把 onImported 转给导入面板');

  const [exportMount] = findMounts(TRANSFER_TAB, 'ExportPanel', { withAncestors: true });
  assert.ok(exportMount !== undefined, 'TransferTab 里找不到 ExportPanel 的挂载点');
  assert.equal(jsxAttrText(TRANSFER_TAB, exportMount.node, 'bots'), 'bots', 'Bot 列表照旧往下传给导出面板');

  // 4. 提交成功后才调，且只调一处：渲染路径里调会让 /api/bots 每渲染一次被打一次。
  const panel = parseWebSource(IMPORT_PANEL);
  const callbackCalls = findCalls(panel, /^onImported$/);
  assert.equal(callbackCalls.length, 1, `onImported 应当恰好被调一次，实际 ${callbackCalls.length} 处`);
  const commitCall = findCalls(panel, 'commitTransfer')[0];
  assert.ok(commitCall !== undefined, 'ImportPanel 里找不到 commitTransfer 调用');
  assert.ok(appearsBefore(commitCall, callbackCalls[0]), 'onImported 要在提交成功之后调，不能抢在写盘前面');
  const inUseCallback = findCalls(panel, 'useCallback').some(
    (node) => callbackCalls[0].start > node.start && callbackCalls[0].end < node.end,
  );
  assert.ok(inUseCallback, 'onImported 只能在 confirm 的回调里调（渲染路径里调等于每次渲染都请求一次）');

  // 负对照：视图层不许碰它（SSR 展示层只认 props，回调是容器的事）。
  const view = findAll(panel, 'VariableDeclarator', (node) => node.id?.name === 'ImportPanelView')[0];
  assert.ok(view !== undefined, 'ImportPanel.tsx 里找不到 ImportPanelView');
  assert.equal(
    findAll(view.init, 'Identifier').some((node) => node.name === 'onImported'),
    false,
    '展示层不该出现 onImported：它只在容器提交成功后调',
  );
});

// --------------------------------------------------------------------------- 纯逻辑

test('错误码 → 提示 + 是否必须重选：契约里的每个码都有话说，且不多不少', () => {
  // 码表 / reselect 集合都来自 `src/contracts/bot-transfer.ts`（前端 import 的就是那一份），这里**不手抄**：
  // 契约新增码而文案表没跟上、或两边的 reselect 判定不一致，下面断言直接红。
  assert.deepEqual(
    Object.keys(logic.TRANSFER_ERROR_HINT).sort(),
    [...BOT_TRANSFER_ERROR_CODES].sort(),
    '文案表必须覆盖契约的每个码，且没有多余码',
  );

  for (const code of BOT_TRANSFER_ERROR_CODES) {
    assert.ok(logic.TRANSFER_ERROR_HINT[code], `${code} 缺少「怎么办」`);
    const view = logic.transferErrorView(Object.assign(new Error('服务端那句'), { code }));
    assert.equal(view.message, '服务端那句', 'message 永远是服务端原话');
    assert.equal(view.hint, logic.TRANSFER_ERROR_HINT[code]);
    assert.equal(
      view.reselect,
      BOT_TRANSFER_RESELECT_CODES.includes(code),
      `${code} 的「是否必须重新选包」与契约不一致`,
    );
  }

  // reselect 集合里不能有契约外的码（拼写错 / 废弃码会在这里暴露）。
  for (const code of BOT_TRANSFER_RESELECT_CODES) {
    assert.ok(BOT_TRANSFER_ERROR_CODES.includes(code), `reselect 集合里有契约外的码：${code}`);
  }

  // 文案里的上限数字也来自契约（`BOT_TRANSFER_LIMITS`），不是第三份手抄。
  assert.ok(
    logic.TRANSFER_ERROR_HINT.invalid_ids.includes(String(BOT_TRANSFER_LIMITS.maxBots)),
    'invalid_ids 的提示要带上契约的 maxBots',
  );
  assert.ok(
    logic.TRANSFER_ERROR_HINT.zip_too_large.includes(String(BOT_TRANSFER_LIMITS.zipMaxBytes / 1024 / 1024)),
    'zip_too_large 的提示要带上契约的 zipMaxBytes',
  );
  assert.ok(
    logic.TRANSFER_ERROR_HINT.too_many_files.includes(String(BOT_TRANSFER_LIMITS.maxFiles)),
    'too_many_files 的提示要带上契约的 maxFiles',
  );

  // 不认识的码 / 没有码：给兜底句，不猜。
  const unknown = logic.transferErrorView(new Error('网关超时'));
  assert.equal(unknown.hint, logic.TRANSFER_ERROR_FALLBACK);
  assert.equal(unknown.reselect, false);

  // 网络层：TypeError 说人话，不把 "Failed to fetch" 丢给用户。
  const network = logic.transferErrorView(new TypeError('Failed to fetch'));
  assert.match(network.message, /连不上服务/);
  assert.equal(network.reselect, false);
});

test('预览归一：缺数组 / 缺计数也不炸，缺的当空', () => {
  const sparse = logic.normalizePreview({ token: 't', bots: [{ sourceId: 'a' }] });
  assert.equal(sparse.bots.length, 1);
  assert.deepEqual(sparse.bots[0].counts, { memoryFiles: 0, skills: 0, conversations: 0, entries: 0 });
  assert.deepEqual(sparse.bots[0].warnings, []);
  assert.deepEqual(sparse.warnings, []);
  assert.equal(sparse.source.piBotVersion, '');

  const empty = logic.normalizePreview(null);
  assert.deepEqual(empty.bots, []);
  assert.equal(empty.token, '');
});

test('提交结果归一：三份清单缺一不可（缺了当空），跳过项没原因就只给 id', () => {
  const sparse = logic.normalizeCommitResult({ created: [], failed: [], skipped: [{ sourceId: 'bot-x' }] });
  // 契约里 `reason` 必填：归一缺的补空串，`skippedText` 仍然只给 id。
  assert.deepEqual(sparse.skipped, [{ sourceId: 'bot-x', reason: '' }]);
  assert.equal(sparse.backup, '');
  assert.deepEqual(sparse.warnings, []);
  assert.equal(logic.skippedText(sparse.skipped[0]), 'bot-x');
  assert.equal(logic.skippedText({ sourceId: 'bot-x', reason: '只导 DM 主对话' }), 'bot-x：只导 DM 主对话');
  assert.deepEqual(logic.normalizeCommitResult(null), {
    created: [],
    failed: [],
    skipped: [],
    backup: '',
    warnings: [],
  });
});

test('文案：计数 / 摘要 / 备份 / 确认按钮 / 进度都从纯函数来', () => {
  assert.equal(
    logic.previewCountsText({ memoryFiles: 0, skills: 0, conversations: 0, entries: 0 }),
    '记忆 0 个文件 · 技能 0 个 · 会话 0 个',
    '没有会话时不写「（共 0 条消息）」',
  );
  assert.equal(logic.resultSummaryText(RESULT), '已创建 1 只 · 失败 1 只 · 跳过 1 只');
  assert.equal(logic.resultSummaryText(null), '');
  assert.match(logic.resultBackupText(RESULT), /import-20261201-160000/);
  assert.match(logic.resultBackupText({ ...RESULT, backup: '' }), /没有返回备份路径/);
  assert.equal(logic.renamedCount(PREVIEW), 1);
  assert.equal(logic.confirmButtonLabel(PREVIEW, false), '确认导入 2 只（1 只改名）');
  assert.equal(logic.confirmButtonLabel(PREVIEW, true), '正在导入…');
  assert.match(logic.commitProgressText(PREVIEW), /正在逐只创建 2 只 Bot/);
  assert.equal(logic.previewExpiryText(PREVIEW.expiresAt), '预览有效至 16:10（10 分钟内提交）');
  assert.equal(logic.previewSourceText(PREVIEW), '包来自 pi-bot 0.40.1（导出于 2026-12-01 16:00），共 2 只 Bot');
  assert.equal(logic.previewSourceText(null), '');
});

// --------------------------------------------------------------------------- M3：侧栏刷新

/**
 * 导入成功后侧栏还是旧列表（M3）：设置页的 `reloadBots` 只更新了弹窗自己的 state，侧栏读的是全局
 * `session.bots`，要等下一次 bootstrap 才出现新 Bot。
 *
 * 钉住三件事：`reloadBots` 真的把结果推给全局 store、请求仍然只有一个、侧栏仍然读 `session.bots`
 * （否则这条接线就白接了）。
 */
test('M3：reloadBots 同时推给全局 store，导入成功后侧栏不用等 bootstrap', () => {
  const HOOK = 'features/settings/modal/useSettingsForm.ts';
  const hook = parseWebSource(HOOK);

  // 1. 从 app store 取 setBots（侧栏的唯一真相是 `session.bots`）。
  const storeImport = findAll(hook, 'ImportDeclaration').find((node: any) =>
    String(node.source?.value ?? '').endsWith('app/appStore'),
  ) as any;
  assert.ok(storeImport, 'useSettingsForm 没有引用 app store：那这份列表只活弹窗里');
  const setBotsSpecifier = (storeImport.specifiers ?? []).find((item: any) => item.imported?.name === 'setBots');
  assert.ok(setBotsSpecifier, '没从 app store 导入 setBots');
  const { local: localSpecifier } = setBotsSpecifier as { local?: { name?: string } };
  const globalSetterName = localSpecifier?.name ?? 'setBots';

  // 2. reloadBots 里恰好调一次（而且是拿接口返回的那份列表去推）。
  const reloadDef = findAll(hook, 'VariableDeclarator', (node) => node.id?.name === 'reloadBots')[0];
  assert.ok(reloadDef !== undefined, 'useSettingsForm 里没有 reloadBots');
  const globalCalls = findAll(reloadDef.init, 'CallExpression').filter(
    (node) => (node as any).callee?.name === globalSetterName,
  );
  assert.equal(globalCalls.length, 1, `reloadBots 推全局 store 的次数不对：${globalCalls.length}`);
  const arg = (globalCalls[0] as any).arguments?.[0];
  assert.equal(arg?.type, 'Identifier', '推给全局 store 的应当是接口返回的那份列表变量');
  const listName = arg.name;
  const listDecl = findAll(reloadDef.init, 'VariableDeclarator', (node) => node.id?.name === listName)[0];
  assert.ok(listDecl !== undefined, `reloadBots 里的 ${listName} 不是 api() 的结果`);
  assert.equal(findCalls(listDecl.init, 'api').length, 1, `${listName} 应当就是那一个 /api/bots 的结果`);

  // 3. 请求数不变（别为了刷新侧栏再打一次 /api/bots），失败路径仍然退回 props。
  assert.equal(findCalls(reloadDef.init, 'api').length, 1, 'reloadBots 应当只发一个请求');
  assert.ok(
    findAll(reloadDef.init, 'Identifier').some((node) => node.name === 'allBotsRef'),
    'reloadBots 失败时仍要退回调用方给的 allBots',
  );

  // 4. 侧栏读的确实是全局 store：这条接线要是被改回本地 state，上面三件事就都白做。
  const appSource = readWebSource('app/App.tsx');
  assert.match(appSource, /useSlice\(\(state\) => state\.session\.bots\)/, 'App 侧栏不再读 session.bots 了');
});

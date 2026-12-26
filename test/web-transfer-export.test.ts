/**
 * Bot 批量导出（跨实例迁移 v1，`src/contracts/bot-transfer.ts`）的前端口径。
 *
 * 三层：
 * 1. **接线**：`transfer` 页签是 lazy chunk、只在激活时挂载、`SETTINGS_TABS` 认得它（`assertSettingsTabWiring`）；
 * 2. **展示**：`ExportPanelView` 状态进、HTML 出（SSR 不跑 effect、点不了按钮，所以判定都得能从 props 喂出来）：
 *    没选 Bot 时导出禁用、三项默认勾选、错误行给服务端原话 + 一句怎么办、操作条吸底；
 * 3. **请求**：把 `globalThis.fetch` 换成记账桩，`exportBotsZip` 一次调用**恰好一个** `POST`，body 是 §3.1 的 JSON，
 *    文件名从 `Content-Disposition` 来（没有就用同形状兜底名）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';
import { assertSettingsTabWiring } from './helpers/settings-tabs.js';
import { BOT_TRANSFER_LIMITS } from '../src/contracts/bot-transfer.js';

const { ExportPanelView } = await importWeb<{ ExportPanelView: any }>('features/transfer/ExportPanel');
const { exportBotsZip } = await importWeb<{ exportBotsZip: (input: any) => Promise<any> }>(
  'features/transfer/api',
);
const logic = await importWeb<{
  DEFAULT_INCLUDE: any;
  defaultBundleFilename: (now?: Date) => string;
  downloadFilename: (disposition: string | null | undefined, fallback: string) => string;
  exportBarHint: (reason: string | null) => string;
  exportButtonLabel: (pending: boolean) => string;
  exportDisabledReason: (input: any) => string | null;
  exportRequestBody: (ids: readonly string[], include: any) => any;
  initialExportState: () => any;
  TRANSFER_ERROR_HINT: Record<string, string>;
  invertSelected: (selected: readonly string[], botIds: readonly string[]) => string[];
  selectAllIds: (botIds: readonly string[]) => string[];
  toggleSelectedId: (selected: readonly string[], id: string) => string[];
  transferErrorView: (error: unknown) => any;
  zipRejectView: (file: { name: string; size: number }) => any;
}>('features/transfer/logic');
const { TABS, TAB_GROUPS, TABS_WITHOUT_FOOTER } = await importWeb<{
  TABS: Array<{ id: string; label: string }>;
  TAB_GROUPS: Array<{ title: string; tabIds: string[] }>;
  TABS_WITHOUT_FOOTER: Set<string>;
}>('features/settings/modal/tabs');

const BOTS = [
  { id: 'pi-bot', name: 'Pi Bot', title: '日常事务', avatar: { icon: 'bot', color: '#10b981' } },
  { id: 'bot-gc2k', name: 'AI对话采集', title: '采集', avatar: { icon: 'bot', color: '#6366f1' } },
  { id: 'bot-dj7z', name: '豆见', title: '助理', avatar: { icon: 'bot', color: '#f59e0b' } },
];

const stateOf = (over: Record<string, unknown> = {}): any => ({ ...logic.initialExportState(), ...over });

const render = (state: any, bots: any[] = BOTS): Promise<string> =>
  renderUi(
    h(ExportPanelView, {
      bots,
      state,
      onToggleBot: () => {},
      onToggleAll: () => {},
      onInvert: () => {},
      onToggleInclude: () => {},
      onExport: () => {},
    }),
  );

const countOf = (html: string, needle: string): number => html.split(needle).length - 1;

/** 某个 testid 元素里的文本（SSR 不插注释，单个字符串子节点就是原文）。 */
const textOf = (html: string, testId: string): string => {
  const at = html.indexOf(`data-testid="${testId}"`);
  assert.ok(at >= 0, `页面上找不到 data-testid="${testId}"：${html.slice(0, 400)}`);
  const start = html.indexOf('>', at) + 1;
  return html.slice(start, html.indexOf('<', start));
};

/** 某个 testid 所在的标签本身（`<input …>` / `<button …>`，用来断言 `checked` / `disabled` / `title`）。 */
const tagWithTestId = (html: string, testId: string): string => {
  const at = html.indexOf(`data-testid="${testId}"`);
  assert.ok(at >= 0, `页面上找不到 data-testid="${testId}"：${html.slice(0, 400)}`);
  return html.slice(html.lastIndexOf('<', at), html.indexOf('>', at) + 1);
};

// --------------------------------------------------------------------------- 接线

test('页签接线：transfer 是 lazy chunk、只在激活时挂载、hash 路由认得它', () => {
  assertSettingsTabWiring({
    tabId: 'transfer',
    tag: 'TransferTab',
    module: 'features/transfer/TransferTab',
    why: '迁移页只有导出 / 导入两块，设置弹窗本体不该为它变大',
  });

  const tab = TABS.find((item) => item.id === 'transfer');
  assert.ok(tab !== undefined, 'TABS 里要有 transfer 一项');
  assert.equal(tab?.label, '迁移', '页签文案是「迁移」');

  const dataGroup = TAB_GROUPS.find((group) => group.title === '数据与用量');
  assert.ok(dataGroup?.tabIds.includes('transfer'), '「迁移」挂在「数据与用量」分组里');
  assert.ok(TABS_WITHOUT_FOOTER.has('transfer'), '迁移页没有可保存的设置，不该出现全局保存条');
});

test('导出请求体与按钮文案：ids 原样、include 三项、忙时换词', () => {
  assert.deepEqual(logic.exportRequestBody(['pi-bot'], logic.DEFAULT_INCLUDE), {
    ids: ['pi-bot'],
    include: { memory: true, skills: true, conversations: true },
  });
  assert.equal(logic.exportButtonLabel(false), '导出所选 Bot');
  assert.equal(logic.exportButtonLabel(true), '正在打包…');
});

// --------------------------------------------------------------------------- 展示：空 / 未选

test('没有 Bot：空态一句话，导出禁用且写明原因', async () => {
  const html = await render(stateOf(), []);

  assert.ok(html.includes('data-testid="transfer-export-empty"'));
  assert.ok(html.includes('当前没有可导出的 Bot'));
  assert.equal(countOf(html, 'data-testid="transfer-bot-option"'), 0, '空列表不画勾选框');
  assert.ok(
    tagWithTestId(html, 'transfer-export-action').includes('disabled=""'),
    '没有 Bot 时导出按钮必须是禁用的',
  );
  assert.ok(html.includes('当前没有可导出的 Bot'), '禁用原因写在操作条上');
});

test('未选 Bot：导出禁用（button[disabled] + title），全选 / 反选还在', async () => {
  const html = await render(stateOf());

  assert.equal(countOf(html, 'data-testid="transfer-bot-option"'), 3, '三只 Bot 都能勾');
  assert.equal(textOf(html, 'transfer-export-selected-count'), '已选 0 / 3 只');
  // 按钮禁用：`disabled=""` 与 `title` 都来自同一个 `exportDisabledReason`。
  const actionTag = tagWithTestId(html, 'transfer-export-action');
  assert.ok(actionTag.includes('disabled=""'), `未选 Bot 时按钮必须禁用：${actionTag}`);
  assert.ok(actionTag.includes('title="先勾选要导出的 Bot"'), `禁用原因要写进 title：${actionTag}`);
  assert.ok(html.includes('先勾选要导出的 Bot'), '操作条上也要看得到原因');
  assert.ok(html.includes('>全选<') && html.includes('>反选<'), '全选 / 反选按钮在');
  assert.equal(logic.exportDisabledReason({ selectedCount: 0, botCount: 3, pending: false }), '先勾选要导出的 Bot');
  assert.equal(
    logic.exportBarHint(null).includes(`一次最多 ${BOT_TRANSFER_LIMITS.maxBots} 只`),
    true,
    '能点时提示上限（数字来自契约），不是空白',
  );
});

test('选了 Bot：导出可用、勾选态与计数跟着走', async () => {
  const html = await render(stateOf({ selectedIds: ['pi-bot', 'bot-dj7z'] }));

  assert.equal(textOf(html, 'transfer-export-selected-count'), '已选 2 / 3 只');
  assert.ok(tagWithTestId(html, 'transfer-bot-option').includes('checked'), '第一只在选中态');
  assert.equal(tagWithTestId(html, 'transfer-export-action').includes('disabled=""'), false, '选了 Bot 就能点');
  // 已删除的旧 id 不算数：计数与禁用判定都按当前列表过滤。
  const stale = await render(stateOf({ selectedIds: ['bot-gone'] }));
  assert.equal(textOf(stale, 'transfer-export-selected-count'), '已选 0 / 3 只');
  assert.ok(tagWithTestId(stale, 'transfer-export-action').includes('disabled=""'), '只剩已删除的 id 时仍然禁用');
});

test('三项可选项默认全开（记忆 / 技能 / 会话）', async () => {
  const html = await render(stateOf());

  for (const key of ['memory', 'skills', 'conversations']) {
    assert.ok(tagWithTestId(html, `transfer-include-${key}`).includes('checked'), `${key} 默认勾选`);
  }
  assert.deepEqual(logic.DEFAULT_INCLUDE, { memory: true, skills: true, conversations: true });
});

test('导出中：按钮禁用 + 文案换「正在打包…」+ 转圈', async () => {
  const html = await render(stateOf({ selectedIds: ['pi-bot'], status: 'pending' }));

  assert.ok(tagWithTestId(html, 'transfer-export-action').includes('disabled=""'), '打包中不能再点（一次点击一次请求）');
  assert.equal(textOf(html, 'transfer-export-action-label'), '正在打包…');
  assert.ok(html.includes('animate-spin'), 'pending 要有转圈');
});

test('失败：服务端原话 + 一句怎么办，错误行 role=alert', async () => {
  const error = logic.transferErrorView(
    Object.assign(new Error('包体超过 4 GiB 上限'), { code: 'export_too_large', status: 413 }),
  );
  const html = await render(stateOf({ selectedIds: ['pi-bot'], status: 'error', error }));

  assert.ok(html.includes('role="alert"'));
  assert.ok(html.includes('data-testid="transfer-export-error"'));
  assert.ok(html.includes('包体超过 4 GiB 上限'), '服务端原话原样显示');
  assert.ok(html.includes(logic.TRANSFER_ERROR_HINT.export_too_large), '下面补一句可照做的提示');
  assert.equal(html.includes('data-testid="transfer-export-done"'), false, '失败时不显示「已生成」');
});

test('成功：显示下载文件名，不再显示错误', async () => {
  const html = await render(stateOf({ selectedIds: ['pi-bot'], downloadedAs: 'pi-bot-bots-20261201-080000.zip' }));

  assert.ok(html.includes('data-testid="transfer-export-done"'));
  assert.ok(html.includes('pi-bot-bots-20261201-080000.zip'));
  assert.equal(html.includes('data-testid="transfer-export-error"'), false);
});

test('窄屏结构：操作条吸底、Bot 列表自己滚、不画表格', async () => {
  const html = await render(stateOf({ selectedIds: ['pi-bot'] }));

  assert.ok(html.includes('sticky bottom-0'), '底部操作条要吸在滚动区底部');
  assert.ok(html.includes('max-h-[240px]'), '列表限高');
  assert.ok(html.includes('overflow-y-auto'), '列表自己纵向滚动');
  assert.equal(html.includes('<table'), false, '窄屏不画表格（表格最容易横向滚）');
});

// --------------------------------------------------------------------------- 请求

test('exportBotsZip：一次调用恰好一个 POST，body 是 §3.1 的 JSON，文件名取 Content-Disposition', async () => {
  const original = globalThis.fetch;
  const calls: Array<{ url: string; init: any }> = [];
  (globalThis as any).fetch = async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-disposition'
            ? 'attachment; filename="pi-bot-bots-20261201-080000.zip"'
            : null,
      },
      blob: async () => new Blob(['PK']),
      json: async () => ({}),
    };
  };
  try {
    const result = await exportBotsZip({
      ids: ['pi-bot', 'bot-dj7z'],
      include: { memory: true, skills: false, conversations: true },
    });
    assert.equal(calls.length, 1, '一次调用 = 一次请求');
    assert.equal(calls[0].url, '/api/bots/export');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      ids: ['pi-bot', 'bot-dj7z'],
      include: { memory: true, skills: false, conversations: true },
    });
    assert.equal(result.filename, 'pi-bot-bots-20261201-080000.zip');
    assert.ok(result.blob instanceof Blob);
  } finally {
    (globalThis as any).fetch = original;
  }
});

test('exportBotsZip：400 / 413 抛出的 Error 带 code 与 status（错误行据此查表）', async () => {
  const original = globalThis.fetch;
  (globalThis as any).fetch = async () => ({
    ok: false,
    status: 413,
    headers: { get: () => null },
    json: async () => ({ error: '导出包超过 4 GiB', code: 'export_too_large' }),
  });
  try {
    await assert.rejects(
      () => exportBotsZip({ ids: ['pi-bot'], include: logic.DEFAULT_INCLUDE }),
      (error: any) => {
        assert.equal(error.message, '导出包超过 4 GiB', '文案用服务端那句');
        assert.equal(error.code, 'export_too_large');
        assert.equal(error.status, 413);
        return true;
      },
    );
  } finally {
    (globalThis as any).fetch = original;
  }
});

// --------------------------------------------------------------------------- 纯逻辑

test('选择：勾选 / 取消 / 全选 / 反选都不打乱列表顺序', () => {
  const ids = BOTS.map((bot) => bot.id);
  assert.deepEqual(logic.toggleSelectedId([], 'pi-bot'), ['pi-bot']);
  assert.deepEqual(logic.toggleSelectedId(['pi-bot', 'bot-dj7z'], 'pi-bot'), ['bot-dj7z']);
  assert.deepEqual(logic.selectAllIds(ids), ids);
  assert.deepEqual(logic.invertSelected(['bot-gc2k'], ids), ['pi-bot', 'bot-dj7z'], '反选按列表顺序');
  assert.deepEqual(logic.invertSelected([], ids), ids);
  assert.deepEqual(logic.invertSelected(['bot-gone'], ids), ids, '已删除的 id 不参与');
});

test(`导出禁用判定：没选 / 空列表 / 打包中 / 超过 ${BOT_TRANSFER_LIMITS.maxBots} 只各有原因`, () => {
  assert.equal(logic.exportDisabledReason({ selectedCount: 1, botCount: 3, pending: false }), null);
  assert.equal(logic.exportDisabledReason({ selectedCount: 0, botCount: 3, pending: false }), '先勾选要导出的 Bot');
  assert.equal(logic.exportDisabledReason({ selectedCount: 0, botCount: 0, pending: false }), '当前没有可导出的 Bot');
  assert.equal(logic.exportDisabledReason({ selectedCount: 1, botCount: 3, pending: true }), '正在打包，请稍候…');
  // 边界与契约一致：正好到上限可点，多 1 只就拦。
  assert.equal(
    logic.exportDisabledReason({ selectedCount: BOT_TRANSFER_LIMITS.maxBots, botCount: 60, pending: false }),
    null,
  );
  assert.match(
    String(logic.exportDisabledReason({ selectedCount: BOT_TRANSFER_LIMITS.maxBots + 1, botCount: 60, pending: false })),
    new RegExp(`一次最多导出 ${BOT_TRANSFER_LIMITS.maxBots} 只`),
  );
});

test('文件名：优先 filename*、退回 filename，坏转义与缺失都用兜底名', () => {
  const fallback = 'pi-bot-bots-20261201-080000.zip';
  assert.equal(
    logic.downloadFilename('attachment; filename="pi-bot-bots-1.zip"', fallback),
    'pi-bot-bots-1.zip',
  );
  assert.equal(
    logic.downloadFilename("attachment; filename*=UTF-8''pi-bot-bots-%E4%B8%AD.zip", fallback),
    'pi-bot-bots-中.zip',
  );
  assert.equal(logic.downloadFilename('attachment', fallback), fallback);
  assert.equal(logic.downloadFilename(null, fallback), fallback);
  assert.equal(logic.downloadFilename("attachment; filename*=UTF-8''%E0%A4%A", fallback), fallback, '坏转义不抛');
  assert.equal(
    logic.defaultBundleFilename(new Date(2026, 11, 1, 8, 0, 0)),
    'pi-bot-bots-20261201-080000.zip',
    '兜底名与服务端同形状',
  );
});

test('选包预判（导出侧复用）：非 zip 与超大包都能给出可照做的一句', () => {
  assert.equal(logic.zipRejectView({ name: 'pi-bot-bots.zip', size: 1024 }), null);
  const notZip = logic.zipRejectView({ name: 'notes.txt', size: 1024 });
  assert.ok(notZip);
  assert.match(notZip.message, /只能选择 \.zip 包/);
  assert.equal(notZip.reselect, true);
  const tooLarge = logic.zipRejectView({ name: 'big.zip', size: BOT_TRANSFER_LIMITS.zipMaxBytes + 1 });
  assert.ok(tooLarge);
  assert.match(tooLarge.message, new RegExp(`超过 ${BOT_TRANSFER_LIMITS.zipMaxBytes / 1024 / 1024} MiB 上限`));
  assert.equal(tooLarge.reselect, true);
  // 正好等于契约上限：前端不拦（真正的判定在后端）。
  assert.equal(logic.zipRejectView({ name: 'exact.zip', size: BOT_TRANSFER_LIMITS.zipMaxBytes }), null);
});

test('会话历史范围预设：默认全部，选择裁剪范围后随 exportRequestBody 发送、关闭会话时不带范围参数', async () => {
  assert.equal(logic.conversationRangeOf(logic.DEFAULT_INCLUDE), 'all');

  const withTopics10 = logic.applyConversationRange(logic.DEFAULT_INCLUDE, 'topics_10');
  assert.equal(logic.conversationRangeOf(withTopics10), 'topics_10');
  assert.deepEqual(logic.exportRequestBody(['pi-bot'], withTopics10), {
    ids: ['pi-bot'],
    include: { memory: true, skills: true, conversations: true, recentTopics: 10 },
  });

  const withDays7 = logic.applyConversationRange(logic.DEFAULT_INCLUDE, 'days_7');
  assert.equal(logic.conversationRangeOf(withDays7), 'days_7');
  assert.deepEqual(logic.exportRequestBody(['pi-bot'], withDays7), {
    ids: ['pi-bot'],
    include: { memory: true, skills: true, conversations: true, recentDays: 7 },
  });

  // 取消勾选「会话」后，body 不再带 recentTopics / recentDays
  assert.deepEqual(logic.exportRequestBody(['pi-bot'], { ...withTopics10, conversations: false }), {
    ids: ['pi-bot'],
    include: { memory: true, skills: true, conversations: false },
  });

  const html = await renderUi(
    h(ExportPanelView, {
      bots: BOTS,
      state: { ...logic.initialExportState(), selectedIds: ['pi-bot'] },
      onToggleBot: () => {},
      onToggleAll: () => {},
      onInvert: () => {},
      onToggleInclude: () => {},
      onChangeConversationRange: () => {},
      onExport: () => {},
    }),
  );
  assert.match(html, /data-testid="transfer-conversation-range"/, '勾选会话时展示范围下拉框');
});

/**
 * 设置 → 浏览器（r14）：来源展示、同名排序、短 assetId 与刷新入口。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { BrowserPairingCard } = await importWeb<{ BrowserPairingCard: any }>(
  'features/settings/BrowserPairingCard',
);
const { becameVisible, browserAssetTitle, normalizeBrowserNameInput, renameBrowserAsset, shouldAutoRefresh, sortBrowserAssets } =
  await importWeb<{
    becameVisible: (prev: string, next: string) => boolean;
    browserAssetTitle: (label: string) => string;
    normalizeBrowserNameInput: (raw: string) => { ok: boolean; label?: string; code?: string };
    renameBrowserAsset: <T extends { assetId: string; label: string }>(assets: T[], assetId: string, label: string) => T[];
    shouldAutoRefresh: (last: number, now: number, min?: number) => boolean;
    sortBrowserAssets: <T extends { assetId: string; connected: boolean; lastSeenAt: number }>(assets: T[]) => T[];
  }>('features/settings/browserAssets');

const requests: Array<{ url: string; method: string; body?: string }> = [];

function installFetch(assets: unknown[]): void {
  const original = globalThis.fetch;
  (globalThis as unknown as Record<string, unknown>).fetch = async (input: unknown, init?: any) => {
    const url = String(input);
    const method = String(init?.method ?? 'GET').toUpperCase();
    const rawBody = typeof init?.body === 'string' ? init.body : undefined;
    requests.push({ url, method, ...(rawBody ? { body: rawBody } : {}) });
    let body: unknown;
    if (url === '/api/ext/status') {
      body = { ok: true, extId: 'mkdjchmmpggknnjmnnijedpmfbnlgpgp', assets };
    } else if (url.endsWith('/rename')) {
      let label = '';
      try {
        label = String((JSON.parse(rawBody ?? '{}') as { label?: unknown }).label ?? '');
      } catch {
        label = '';
      }
      body = { ok: true, assetId: decodeURIComponent(url.split('/').slice(-2)[0] ?? ''), label };
    } else if (url === '/api/ext/extension/info') {
      body = { ok: true, version: '0.1.0', extId: 'x', filename: 'x.zip', localPath: '/tmp/ext', downloadUrl: '/x.zip' };
    } else {
      body = { ok: true, revoked: 1 };
    }
    return {
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as unknown as Response;
  };
  (globalThis as unknown as Record<string, unknown>).__restoreFetchR14 = original;
}

function restoreFetch(): void {
  (globalThis as unknown as Record<string, unknown>).fetch = (
    globalThis as unknown as Record<string, unknown>
  ).__restoreFetchR14;
}

const asset = (over: Record<string, unknown>): any => ({
  assetId: 'asset_x',
  label: '浏览器',
  connected: false,
  createdAt: 0,
  lastSeenAt: 0,
  revoked: false,
  ...over,
});

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

function textOf(tree: any): string {
  return JSON.stringify(tree.toJSON());
}

test('pure: list title is the browser name only; rename updates local state; empty rejected', () => {
  assert.equal(browserAssetTitle('  办公室 Mac 的 Chrome  '), '办公室 Mac 的 Chrome');
  assert.equal(browserAssetTitle(''), '浏览器');
  assert.deepEqual(normalizeBrowserNameInput('  新  名字  '), { ok: true, label: '新 名字' });
  assert.deepEqual(normalizeBrowserNameInput('   '), { ok: false, code: 'name_required' });
  assert.equal(Array.from(normalizeBrowserNameInput('名'.repeat(40)).label!).length, 30);

  const before = [
    { assetId: 'asset_a', label: '旧名字' },
    { assetId: 'asset_b', label: '另一个' },
  ];
  const after = renameBrowserAsset(before, 'asset_a', '新名字');
  assert.equal(after[0]!.label, '新名字');
  assert.equal(after[1]!.label, '另一个');
  assert.equal(before[0]!.label, '旧名字', '不得原地修改');
});

test('pure: connected first, then lastSeenAt desc, then assetId', () => {
  const sorted = sortBrowserAssets([
    { assetId: 'asset_b', connected: false, lastSeenAt: 900 },
    { assetId: 'asset_c', connected: true, lastSeenAt: 100 },
    { assetId: 'asset_a', connected: true, lastSeenAt: 300 },
    { assetId: 'asset_d', connected: true, lastSeenAt: 300 },
  ]);
  assert.deepEqual(
    sorted.map((a) => a.assetId),
    ['asset_a', 'asset_d', 'asset_c', 'asset_b'],
  );
});

test('pure: visibility restore and auto-refresh throttle', () => {
  assert.equal(becameVisible('hidden', 'visible'), true);
  assert.equal(becameVisible('visible', 'visible'), false);
  assert.equal(becameVisible('visible', 'hidden'), false);
  assert.equal(shouldAutoRefresh(0, 10_000), true);
  assert.equal(shouldAutoRefresh(10_000, 10_500), false);
  assert.equal(shouldAutoRefresh(10_000, 12_000), true);
});

test('card: names only (no short code), source shown, connected first', async () => {
  requests.length = 0;
  installFetch([
    asset({ assetId: 'asset_old0000', label: '旧浏览器', connected: false, lastSeenAt: 100 }),
    asset({
      assetId: 'asset_local9tq2',
      label: '办公室 Mac 的 Chrome',
      connected: true,
      lastSeenAt: 50,
      origin: 'local',
      remoteAddress: '127.0.0.1',
    }),
    asset({
      assetId: 'asset_remote9tq3',
      label: '家里的 Windows Edge',
      connected: true,
      lastSeenAt: 200,
      origin: 'remote',
      remoteAddress: '203.0.113.10',
      remoteMachineName: 'jp-arm',
    }),
  ]);
  let tree: any;
  try {
    await act(async () => {
      tree = create(h(BrowserPairingCard));
    });
    await settle();
    const text = textOf(tree);
    assert.ok(text.includes('办公室 Mac 的 Chrome'), '列表标题应是浏览器名称');
    assert.ok(text.includes('家里的 Windows Edge'), '列表标题应是浏览器名称');
    assert.equal(text.includes('…9tq2'), false, '不得显示 assetId 尾码');
    assert.equal(text.includes('…9tq3'), false, '不得显示 assetId 尾码');
    assert.equal(text.includes('…0000'), false, '不得显示 assetId 尾码');
    assert.ok(text.includes('jp-arm（203.0.113.10）'), '命中远程机器应显示机器名（IP）');
    assert.ok(text.includes('来源：本机'), '本机连接应显示来源');
    assert.equal(text.includes('来源：…'), false, '未连接资产不显示来源');
    const remoteAt = text.indexOf('家里的 Windows Edge');
    const localAt = text.indexOf('办公室 Mac 的 Chrome');
    const oldAt = text.indexOf('旧浏览器');
    assert.ok(remoteAt >= 0 && localAt > remoteAt && oldAt > localAt, '已连接优先、按上次连接时间倒序');
    assert.equal(tree.root.findAllByProps({ 'data-testid': 'browser-refresh' }).length, 1);
  } finally {
    await act(async () => tree?.unmount());
    restoreFetch();
  }
});

test('card r17: inline rename saves with Enter, updates local list, rejects empty', async () => {
  requests.length = 0;
  installFetch([
    asset({ assetId: 'asset_rename9tq2', label: '办公室 Mac 的 Chrome', connected: true, origin: 'local' }),
    asset({ assetId: 'asset_other0001', label: '家里的 Windows Edge', connected: false }),
  ]);
  let tree: any;
  try {
    await act(async () => {
      tree = create(h(BrowserPairingCard));
    });
    await settle();

    const renameBtn = tree.root.findByProps({ 'data-testid': 'browser-asset-rename-asset_rename9tq2' });
    await act(async () => {
      renameBtn.props.onClick();
    });
    const input = tree.root.findByProps({ 'data-testid': 'browser-asset-rename-input-asset_rename9tq2' });
    assert.equal(input.props.value, '办公室 Mac 的 Chrome', '改名输入应预填当前名称');
    await act(async () => {
      input.props.onChange({ target: { value: '  会议室 Chrome  ' } });
    });
    await act(async () => {
      input.props.onKeyDown({ key: 'Enter', preventDefault() {} });
    });
    await settle();

    const renames = requests.filter((r) => r.url.endsWith('/rename'));
    assert.equal(renames.length, 1, '回车应发一次改名请求');
    assert.equal(renames[0]!.method, 'POST');
    assert.equal(renames[0]!.url, '/api/ext/assets/asset_rename9tq2/rename');
    assert.deepEqual(JSON.parse(renames[0]!.body ?? '{}'), { label: '会议室 Chrome' });
    const text = textOf(tree);
    assert.ok(text.includes('会议室 Chrome'), '改名成功后本地列表应立即更新');
    assert.equal(text.includes('办公室 Mac 的 Chrome'), false, '旧名字应消失');

    // 空名：不发请求，显示错误。
    const before = requests.filter((r) => r.url.endsWith('/rename')).length;
    await act(async () => {
      tree.root.findByProps({ 'data-testid': 'browser-asset-rename-asset_other0001' }).props.onClick();
    });
    const emptyInput = tree.root.findByProps({ 'data-testid': 'browser-asset-rename-input-asset_other0001' });
    await act(async () => {
      emptyInput.props.onChange({ target: { value: '   ' } });
    });
    await act(async () => {
      emptyInput.props.onKeyDown({ key: 'Enter', preventDefault() {} });
    });
    await settle();
    assert.equal(requests.filter((r) => r.url.endsWith('/rename')).length, before, '空名不得发请求');
    assert.ok(textOf(tree).includes('浏览器名称不能为空'), '空名应有提示');

    // Esc 取消编辑，不写回。
    await act(async () => {
      emptyInput.props.onKeyDown({ key: 'Escape', preventDefault() {} });
    });
    assert.equal(tree.root.findAllByProps({ 'data-testid': 'browser-asset-rename-input-asset_other0001' }).length, 0);
  } finally {
    await act(async () => tree?.unmount());
    restoreFetch();
  }
});

test('card: refresh button re-requests status', async () => {
  requests.length = 0;
  installFetch([asset({ assetId: 'asset_refresh1', connected: true, origin: 'local' })]);
  let tree: any;
  try {
    await act(async () => {
      tree = create(h(BrowserPairingCard));
    });
    await settle();
    const before = requests.filter((r) => r.url === '/api/ext/status').length;
    assert.equal(before, 1);
    const refresh = tree.root.findByProps({ 'data-testid': 'browser-refresh' });
    await act(async () => {
      refresh.props.onClick();
    });
    await settle();
    const after = requests.filter((r) => r.url === '/api/ext/status').length;
    assert.equal(after, 2, '点击刷新应重新请求状态');
  } finally {
    await act(async () => tree?.unmount());
    restoreFetch();
  }
});

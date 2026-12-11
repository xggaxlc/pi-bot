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
const { becameVisible, browserAssetShortCode, shouldAutoRefresh, sortBrowserAssets } = await importWeb<{
  becameVisible: (prev: string, next: string) => boolean;
  browserAssetShortCode: (assetId: string) => string;
  shouldAutoRefresh: (last: number, now: number, min?: number) => boolean;
  sortBrowserAssets: <T extends { assetId: string; connected: boolean; lastSeenAt: number }>(assets: T[]) => T[];
}>('features/settings/browserAssets');

const requests: Array<{ url: string; method: string }> = [];

function installFetch(assets: unknown[]): void {
  const original = globalThis.fetch;
  (globalThis as unknown as Record<string, unknown>).fetch = async (input: unknown, init?: any) => {
    const url = String(input);
    const method = String(init?.method ?? 'GET').toUpperCase();
    requests.push({ url, method });
    const body =
      url === '/api/ext/status'
        ? { ok: true, extId: 'mkdjchmmpggknnjmnnijedpmfbnlgpgp', assets }
        : url === '/api/ext/extension/info'
          ? { ok: true, version: '0.1.0', extId: 'x', filename: 'x.zip', localPath: '/tmp/ext', downloadUrl: '/x.zip' }
          : { ok: true, revoked: 1 };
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
  label: '扩展登录',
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

test('pure: short asset code keeps the last four characters', () => {
  assert.equal(browserAssetShortCode('asset_gnvDbujqn9tq2'), '…9tq2');
  assert.equal(browserAssetShortCode(' asset_abcd '), '…abcd');
  assert.equal(browserAssetShortCode(''), '');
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

test('card: same-name browsers are sorted, show source and short code', async () => {
  requests.length = 0;
  installFetch([
    asset({ assetId: 'asset_old0000', connected: false, lastSeenAt: 100 }),
    asset({ assetId: 'asset_local9tq2', connected: true, lastSeenAt: 50, origin: 'local', remoteAddress: '127.0.0.1' }),
    asset({
      assetId: 'asset_remote9tq3',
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
    assert.ok(text.includes('…9tq3'), '远程浏览器应显示短码');
    assert.ok(text.includes('…9tq2'), '本机浏览器应显示短码');
    assert.ok(text.includes('jp-arm（203.0.113.10）'), '命中远程机器应显示机器名（IP）');
    assert.ok(text.includes('来源：本机'), '本机连接应显示来源');
    assert.equal(text.includes('来源：…9tq'), false, '未连接资产不显示来源');
    const remoteAt = text.indexOf('…9tq3');
    const localAt = text.indexOf('…9tq2');
    const oldAt = text.indexOf('…0000');
    assert.ok(remoteAt >= 0 && localAt > remoteAt && oldAt > localAt, '已连接优先、按上次连接时间倒序');
    assert.equal(tree.root.findAllByProps({ 'data-testid': 'browser-refresh' }).length, 1);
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

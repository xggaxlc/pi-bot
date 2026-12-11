/**
 * 设置 → 浏览器：列表管理 + 清理未连接记录。
 *
 * 口径：
 * - 列表展示全部未撤销资产（label、连接状态、上次连接时间、撤销）；不再有连接入口。
 * - 有未连接记录才出现清理入口；进入页面**不许**自动发清理请求。
 * - 点击后先出二次确认，确认才 POST `/api/ext/assets/cleanup-disconnected`。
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
  (globalThis as unknown as Record<string, unknown>).__restoreFetch = original;
}

function restoreFetch(): void {
  (globalThis as unknown as Record<string, unknown>).fetch = (
    globalThis as unknown as Record<string, unknown>
  ).__restoreFetch;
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

test('list: shows assets with status and last-seen; no connection entry', async () => {
  requests.length = 0;
  installFetch([
    asset({ assetId: 'asset_connected', connected: true, label: '扩展登录' }),
    asset({ assetId: 'asset_stale', connected: false, label: '旧浏览器' }),
    asset({ assetId: 'asset_revoked', connected: false, revoked: true, label: '已撤销' }),
  ]);
  let tree: any;
  try {
    await act(async () => {
      tree = create(h(BrowserPairingCard));
    });
    await settle();
    const text = textOf(tree);
    assert.ok(text.includes('扩展登录'));
    assert.ok(text.includes('旧浏览器'));
    assert.equal(text.includes('已撤销'), false, '已撤销资产不得出现在列表');
    assert.ok(text.includes('已连接'));
    assert.ok(text.includes('未连接'));
    assert.ok(text.includes('上次连接'));
    assert.equal(text.includes('连接此浏览器'), false, '不得再有连接入口');
  } finally {
    await act(async () => tree?.unmount());
    restoreFetch();
  }
});

test('cleanup: confirm triggers exactly one POST and never runs on mount', async () => {
  requests.length = 0;
  installFetch([
    asset({ assetId: 'asset_connected', connected: true }),
    asset({ assetId: 'asset_stale', connected: false }),
  ]);
  let tree: any;
  try {
    await act(async () => {
      tree = create(h(BrowserPairingCard));
    });
    await settle();

    assert.equal(textOf(tree).includes('清理未连接记录'), true, '存在未连接记录时应显示清理入口');
    assert.equal(
      requests.some((r) => r.url === '/api/ext/assets/cleanup-disconnected'),
      false,
      '进入页面不得自动清理',
    );

    const open = tree.root.findByProps({ 'data-testid': 'browser-cleanup-open' });
    await act(async () => {
      open.props.onClick();
    });
    assert.equal(textOf(tree).includes('已连接的浏览器不受影响'), true, '需要二次确认文案');
    assert.equal(
      requests.some((r) => r.url === '/api/ext/assets/cleanup-disconnected'),
      false,
      '展开确认时还不能发清理请求',
    );

    const confirm = tree.root.findByProps({ 'data-testid': 'browser-cleanup-confirm' });
    await act(async () => {
      confirm.props.onClick();
    });
    await settle();
    const cleanups = requests.filter((r) => r.url === '/api/ext/assets/cleanup-disconnected');
    assert.equal(cleanups.length, 1, '确认后只发一次清理请求');
    assert.equal(cleanups[0].method, 'POST');
  } finally {
    await act(async () => tree?.unmount());
    restoreFetch();
  }
});

test('cleanup: no entry when every asset is connected', async () => {
  requests.length = 0;
  installFetch([asset({ assetId: 'asset_connected', connected: true })]);
  let tree: any;
  try {
    await act(async () => {
      tree = create(h(BrowserPairingCard));
    });
    await settle();
    assert.equal(textOf(tree).includes('清理未连接记录'), false);
    assert.equal(tree.root.findAllByProps({ 'data-testid': 'browser-cleanup-open' }).length, 0);
    assert.equal(
      requests.some((r) => r.url === '/api/ext/assets/cleanup-disconnected'),
      false,
    );
  } finally {
    await act(async () => tree?.unmount());
    restoreFetch();
  }
});

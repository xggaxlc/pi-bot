/**
 * 设置 → 浏览器：存量孤儿记录的「清理未连接的配对记录」按钮。
 *
 * 口径：
 * - 有未连接的本机记录才出现入口；进入页面**不许**自动发清理请求。
 * - 点击后先出二次确认，确认才 POST `/api/ext/assets/cleanup-disconnected`。
 * - 没有未连接记录（只剩已连接/远程）时入口不渲染。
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

// 远程资产不在线时组件会起 3s 轮询：Node 里没有 window，补最小实现让 effect 能跑。
if (typeof (globalThis as unknown as Record<string, unknown>).window === 'undefined') {
  (globalThis as unknown as Record<string, unknown>).window = {
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    location: { protocol: 'http:', host: '127.0.0.1:3214' },
  };
}

const EXT_ID = 'mkdjchmmpggknnjmnnijedpmfbnlgpgp';
const requests: Array<{ url: string; method: string }> = [];

function installFetch(assets: unknown[]): void {
  const original = globalThis.fetch;
  (globalThis as unknown as Record<string, unknown>).fetch = async (input: unknown, init?: any) => {
    const url = String(input);
    const method = String(init?.method ?? 'GET').toUpperCase();
    requests.push({ url, method });
    const body =
      url === '/api/ext/status'
        ? { ok: true, extId: EXT_ID, assets }
        : url === '/api/ext/extension/info'
          ? { ok: true, version: '0.1.0', extId: EXT_ID, filename: 'x.zip', localPath: '/tmp/ext', downloadUrl: '/x.zip' }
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
  label: '网页一键配对',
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

test('cleanup: button shows only with disconnected local assets, confirm triggers one POST', async () => {
  requests.length = 0;
  installFetch([
    asset({ assetId: 'asset_connected', connected: true }),
    asset({ assetId: 'asset_stale', connected: false }),
    asset({ assetId: 'asset_remote', connected: false, machineId: 'mac', machineName: 'Mac' }),
  ]);
  let tree: any;
  try {
    await act(async () => {
      tree = create(h(BrowserPairingCard));
    });
    await settle();

    assert.equal(textOf(tree).includes('清理未连接的配对记录'), true, '存在未连接本机记录时应显示清理入口');
    assert.equal(
      requests.some((r) => r.url === '/api/ext/assets/cleanup-disconnected'),
      false,
      '进入页面不得自动清理',
    );

    const open = tree.root.findByProps({ 'data-testid': 'browser-cleanup-open' });
    await act(async () => {
      open.props.onClick();
    });
    assert.equal(textOf(tree).includes('已连接的和远程绑定不受影响'), true, '需要二次确认文案');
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

test('cleanup: no entry when every local asset is connected', async () => {
  requests.length = 0;
  installFetch([asset({ assetId: 'asset_connected', connected: true })]);
  let tree: any;
  try {
    await act(async () => {
      tree = create(h(BrowserPairingCard));
    });
    await settle();
    assert.equal(textOf(tree).includes('清理未连接的配对记录'), false);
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

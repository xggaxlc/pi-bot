/**
 * v0.40.64 审查：设置页「撤销」二次确认与撤销失败提示。
 * - 浏览器配对卡：点「撤销」先出确认（对象名 + 影响），确认后才 POST；撤销失败写入独立 revokeError，不污染加载错误。
 * - 外部 MCP 客户端：同样先确认再撤销；撤销进行中所有撤销按钮禁用。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { BrowserPairingCard } = await importWeb<{ BrowserPairingCard: any }>('features/settings/BrowserPairingCard');
const { ExternalMcpSection } = await importWeb<{ ExternalMcpSection: any }>('features/settings/ExternalMcpSection');

type Handler = (url: string, method: string) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;
const requests: Array<{ url: string; method: string }> = [];

function installFetch(handler: Handler): void {
  (globalThis as unknown as Record<string, unknown>).__restoreFetch = globalThis.fetch;
  (globalThis as unknown as Record<string, unknown>).fetch = async (input: unknown, init?: any) => {
    const url = String(input);
    const method = String(init?.method ?? 'GET').toUpperCase();
    requests.push({ url, method });
    const { status, body } = await handler(url, method);
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as unknown as Response;
  };
}

function restoreFetch(): void {
  (globalThis as unknown as Record<string, unknown>).fetch = (globalThis as unknown as Record<string, unknown>).__restoreFetch;
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

const textOf = (tree: any): string => JSON.stringify(tree.toJSON());

const asset = {
  assetId: 'asset_a',
  label: '我的浏览器',
  connected: true,
  createdAt: 0,
  lastSeenAt: 0,
  revoked: false,
};

test('浏览器配对：撤销先二次确认，确认后才 POST；撤销失败显示独立错误而不显示加载失败', async () => {
  requests.length = 0;
  installFetch((url) => {
    if (url === '/api/ext/status') return { status: 200, body: { ok: true, assets: [asset] } };
    if (url.includes('/revoke')) return { status: 500, body: { error: 'boom' } };
    return { status: 200, body: { ok: true } };
  });
  let tree: any;
  try {
    await act(async () => {
      tree = create(h(BrowserPairingCard));
    });
    await settle();
    await act(async () => {
      tree.root.findByProps({ 'data-testid': 'browser-asset-revoke-asset_a' }).props.onClick();
    });
    assert.equal(requests.some((r) => r.url.includes('/revoke')), false, '展开确认前不能发撤销请求');
    const confirmText = textOf(tree);
    assert.ok(confirmText.includes('我的浏览器'), '确认文案应写明对象名');
    assert.ok(confirmText.includes('重新登录'), '确认文案应写明影响');

    await act(async () => {
      tree.root.findByProps({ 'data-testid': 'browser-asset-revoke-confirm-btn-asset_a' }).props.onClick();
    });
    await settle();
    const revokes = requests.filter((r) => r.url === '/api/ext/assets/asset_a/revoke');
    assert.equal(revokes.length, 1);
    assert.equal(revokes[0].method, 'POST');
    assert.equal(tree.root.findAllByProps({ 'data-testid': 'browser-revoke-error' }).length, 1, '撤销失败应显示独立错误');
    assert.equal(tree.root.findAllByProps({ 'data-testid': 'browser-load-error' }).length, 0, '撤销失败不得写入加载错误');
    assert.ok(textOf(tree).includes('撤销浏览器授权失败'));
  } finally {
    await act(async () => tree?.unmount());
    restoreFetch();
  }
});

test('外部 MCP 客户端：撤销先二次确认；撤销进行中禁用全部撤销按钮', async () => {
  requests.length = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  installFetch(async (url) => {
    if (url === '/api/external-mcp/clients') {
      return {
        status: 200,
        body: {
          clients: [
            { clientId: 'c1', clientName: 'Claude Code', clientType: 'dcr', scope: 'mcp:tools', authorizedAt: 0 },
            { clientId: 'c2', clientName: 'Codex', clientType: 'dcr', scope: 'mcp:tools', authorizedAt: 0 },
          ],
        },
      };
    }
    if (url === '/api/external-mcp/clients/revoke') {
      await gate;
      return { status: 200, body: { ok: true } };
    }
    return { status: 200, body: {} };
  });
  let tree: any;
  try {
    await act(async () => {
      tree = create(h(ExternalMcpSection));
    });
    await settle();
    const buttons = () => tree.root.findAllByProps({ 'data-testid': 'external-mcp-revoke-client' });
    assert.equal(buttons().length, 2);
    await act(async () => {
      buttons()[0].props.onClick();
    });
    assert.equal(requests.some((r) => r.url.endsWith('/revoke')), false, '确认前不能撤销');
    const confirm = tree.root.findByProps({ 'data-testid': 'external-mcp-revoke-confirm' });
    assert.ok(JSON.stringify(confirm.children ? textOf(tree) : '').includes('Claude Code'));

    await act(async () => {
      tree.root.findByProps({ 'data-testid': 'external-mcp-revoke-confirm-btn' }).props.onClick();
    });
    await settle();
    assert.equal(requests.filter((r) => r.url.endsWith('/revoke')).length, 1);
    assert.ok(buttons().every((b: any) => b.props.disabled === true), '撤销进行中所有撤销按钮禁用');
    assert.equal(tree.root.findByProps({ 'data-testid': 'external-mcp-revoke-confirm-btn' }).props.disabled, true);
    await act(async () => {
      release?.();
    });
    await settle();
    assert.equal(tree.root.findAllByProps({ 'data-testid': 'external-mcp-revoke-confirm' }).length, 0, '成功后收起确认');
  } finally {
    await act(async () => tree?.unmount());
    restoreFetch();
  }
});

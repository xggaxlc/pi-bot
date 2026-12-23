import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, webRoot } from './helpers/web.js';
import { installMinimalDom } from './helpers/web-render.js';

const { useEditBotForm } = await importWeb<{
  useEditBotForm: (options: {
    bot: { id: string; name: string } | null;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onSaved: () => Promise<void>;
  }) => {
    loading: boolean;
    globalConcurrency: number;
    concurrencyDraft: string;
    globalShowThinking: boolean;
    globalShowTools: boolean;
  };
}>('features/bot-editor/useEditBotForm');

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer') as {
  act: (fn: () => void | Promise<void>) => Promise<void>;
  create: (element: any) => any;
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('useEditBotForm: settings GET 503 falls back globalConcurrency to DEFAULT_BOT_CONCURRENCY (6)', async () => {
  const restoreDom = installMinimalDom();
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const origFetch = globalThis.fetch;
  const requested: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requested.push(url);
    if (url === '/api/bots/bot-ok/settings') {
      return jsonResponse({
        schema: [{ key: 'runtime.concurrency', default: 6 }],
        defaults: { 'runtime.concurrency': 3, 'ui.showThinking': false, 'ui.showTools': true },
        overrides: { 'runtime.concurrency': 4 },
      });
    }
    if (url === '/api/bots/bot-503/settings') {
      return jsonResponse({ error: 'Service Unavailable' }, 503);
    }
    if (url === '/api/bots/bot-ok' || url === '/api/bots/bot-503') {
      const id = url.endsWith('bot-ok') ? 'bot-ok' : 'bot-503';
      return jsonResponse({ id, name: id, soul: '', memory: { text: '', used: 0, limit: 4000 } });
    }
    if (url === '/api/security') return jsonResponse({ policy: { preset: 'standard' } });
    if (url === '/api/settings') return jsonResponse({ values: {} });
    if (url === '/api/plugins') return jsonResponse({});
    if (url.startsWith('/api/skills/')) return jsonResponse({ private: [], shared: [] });
    throw new Error(`Unexpected fetch URL in test: ${url}`);
  }) as typeof fetch;

  let latest: ReturnType<typeof useEditBotForm> | null = null;
  function Harness({ bot }: { bot: { id: string; name: string } }) {
    latest = useEditBotForm({
      bot,
      open: true,
      onOpenChange: () => {},
      onSaved: async () => {},
    });
    return null;
  }

  let tree: any;
  const waitLoaded = async () => {
    for (let i = 0; i < 20; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      if (latest && !latest.loading) return;
    }
  };

  try {
    await act(async () => {
      tree = create(h(Harness, { bot: { id: 'bot-ok', name: 'OK Bot' } }));
    });
    await waitLoaded();
    assert.ok(requested.includes('/api/bots/bot-ok/settings'));
    assert.equal(latest!.loading, false);
    assert.equal(latest!.globalConcurrency, 3, 'Sanity check: 200 settings response applies global concurrency');
    assert.equal(latest!.concurrencyDraft, '4');
    assert.equal(latest!.globalShowThinking, false);
    assert.equal(latest!.globalShowTools, true);

    await act(async () => {
      tree.update(h(Harness, { bot: { id: 'bot-503', name: 'Fallback Bot' } }));
    });
    await waitLoaded();
    assert.ok(requested.includes('/api/bots/bot-503/settings'));
    assert.equal(latest!.loading, false);
    assert.equal(latest!.globalConcurrency, 6, '503 settings response must fall back to DEFAULT_BOT_CONCURRENCY (6)');
    assert.equal(latest!.concurrencyDraft, '');
    assert.equal(latest!.globalShowThinking, true);
    assert.equal(latest!.globalShowTools, false);
  } finally {
    if (tree) {
      await act(async () => tree.unmount());
    }
    globalThis.fetch = origFetch;
    restoreDom();
  }
});

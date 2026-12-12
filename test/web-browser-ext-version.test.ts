/**
 * 设置 → 浏览器：版本可见性的三态（+「装的比平台新」不催更新、未连接不显示假版本）。
 *
 * 口径（用户原话）：卡片顶部一行「最新版本 v0.2.0（平台内置）」全局一个；每条连接第二行追加
 * 「· 当前版本 v0.1.0」；当前 < 最新 → 提示「有新版本，请更新」+ 步骤；一致 → 「已是最新版本」；
 * 老扩展没上报 → 「版本未知（旧版扩展，建议更新）」；当前 > 最新 → 不催更新，只标注平台内置版本较旧。
 *
 * 怎么测：`react-test-renderer` 真挂 `BrowserPairingCard`（真跑 effect），`fetch` 桩喂 `/api/ext/status`，
 * 断言渲染出来的文本（`toJSON()`），不 grep 源码。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb } from './helpers/web.js';
import { h, installMinimalDom, renderElement } from './helpers/web-render.js';

const { BrowserPairingCard } = await importWeb<{ BrowserPairingCard: any }>('features/settings/BrowserPairingCard');
const { LOCALE_MESSAGES, setLocalePreference } = await importWeb<{
  LOCALE_MESSAGES: Record<string, Record<string, string>>;
  setLocalePreference: (preference: string) => string;
}>('lib/i18n');

function installStatusFetch(body: unknown): () => void {
  const globals = globalThis as unknown as Record<string, unknown>;
  const original = globals.fetch;
  globals.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  return () => {
    globals.fetch = original;
  };
}

/** 一轮宏任务足够：fetch 桩是同步 resolve 的，effect 里 `await api()` 后 setState 落地。 */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 60));

function asset(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    assetId: 'asset_1',
    label: 'macOS · Chrome',
    connected: true,
    connectedAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    lastSeenAt: 1_700_000_000_000,
    revoked: false,
    origin: 'local',
    version: '0.1.0',
    versionState: 'outdated',
    ...overrides,
  };
}

async function renderWith(body: unknown): Promise<{ text: () => string; close: () => void }> {
  const restoreDom = installMinimalDom();
  // 显式钉住语言：断言的是用户看到的中文文案，不赌测试机语言 / localStorage。
  setLocalePreference('zh-Hans');
  const restoreFetch = installStatusFetch(body);
  const rendered = renderElement(h(BrowserPairingCard));
  await settle();
  return {
    text: () => rendered.json(),
    close: () => {
      rendered.unmount();
      restoreFetch();
      restoreDom();
    },
  };
}

test('有更新：顶部显示最新版本（平台内置）、每条显示当前版本，并给出具体更新步骤', async () => {
  const view = await renderWith({ ok: true, builtinVersion: '0.2.0', assets: [asset()] });
  try {
    const text = view.text();
    assert.match(text, /最新版本 v0\.2\.0（平台内置）/, '顶部要显示平台内置的最新版本');
    assert.match(text, /当前版本 v0\.1\.0/, '每条连接要显示扩展上报的当前版本');
    assert.match(text, /有新版本，请更新/);
    assert.match(text, /下载最新包 → 替换扩展目录 → 在扩展管理页点「重新加载」/, '要给可照做的步骤');
    assert.match(text, /「最新版本」指当前平台内置的扩展版本，平台升级后这个数会变。/);
  } finally {
    view.close();
  }
});

test('已最新：显示「已是最新版本」，不催更新', async () => {
  const view = await renderWith({
    ok: true,
    builtinVersion: '0.2.0',
    assets: [asset({ version: '0.2.0', versionState: 'upToDate' })],
  });
  try {
    const text = view.text();
    assert.match(text, /当前版本 v0\.2\.0/);
    assert.match(text, /已是最新版本/);
    assert.doesNotMatch(text, /有新版本，请更新/);
  } finally {
    view.close();
  }
});

test('老扩展没上报版本：显示「当前版本未知」+ 旧版建议，不当成错误', async () => {
  const view = await renderWith({
    ok: true,
    builtinVersion: '0.2.0',
    assets: [asset({ version: undefined, versionState: 'unknown' })],
  });
  try {
    const text = view.text();
    assert.match(text, /当前版本未知/);
    assert.match(text, /版本未知（旧版扩展，建议更新）/);
    assert.doesNotMatch(text, /有新版本，请更新/);
  } finally {
    view.close();
  }
});

test('装的比平台新：只显示当前版本，标注平台内置较旧，不催更新', async () => {
  const view = await renderWith({
    ok: true,
    builtinVersion: '0.2.0',
    assets: [asset({ version: '0.3.0', versionState: 'newer' })],
  });
  try {
    const text = view.text();
    assert.match(text, /当前版本 v0\.3\.0/);
    assert.match(text, /（平台内置版本较旧）/);
    assert.doesNotMatch(text, /有新版本，请更新/);
    assert.doesNotMatch(text, /Up to date/);
  } finally {
    view.close();
  }
});

test('多条连接各自判定，互不影响；未连接的不显示版本行', async () => {
  const view = await renderWith({
    ok: true,
    builtinVersion: '0.2.0',
    assets: [
      asset({ assetId: 'asset_old', label: '旧版 Chrome', version: '0.1.0', versionState: 'outdated' }),
      asset({ assetId: 'asset_new', label: '新版 Chrome', version: '0.2.0', versionState: 'upToDate' }),
      asset({
        assetId: 'asset_off',
        label: '离线 Chrome',
        connected: false,
        origin: undefined,
        version: undefined,
        versionState: 'unknown',
      }),
    ],
  });
  try {
    const text = view.text();
    assert.match(text, /当前版本 v0\.1\.0/, '旧版那条要有当前版本');
    assert.match(text, /当前版本 v0\.2\.0/, '新版那条也要有当前版本');
    assert.match(text, /有新版本，请更新/);
    assert.match(text, /已是最新版本/);
    // 离线那条：只有「未连接」，没有版本字样（版本只对活连接有意义）。
    assert.equal((text.match(/当前版本 v/g) ?? []).length, 2, '未连接的记录不该显示当前版本');
    assert.equal((text.match(/版本未知（旧版扩展/g) ?? []).length, 0, '未连接的记录不该显示版本未知提示');
  } finally {
    view.close();
  }
});

test('一条都没连：最新版本照常显示，不出现「当前版本」', async () => {
  const view = await renderWith({ ok: true, builtinVersion: '0.2.0', assets: [] });
  try {
    const text = view.text();
    assert.match(text, /最新版本 v0\.2\.0（平台内置）/);
    assert.doesNotMatch(text, /当前版本 v/);
    assert.match(text, /还没有浏览器连接/);
  } finally {
    view.close();
  }
});

test('三语文案都在，且占位符与步骤完整（en / zh-Hans / zh-Hant 同步）', () => {
  const keys = [
    'settings.browser.builtinVersion',
    'settings.browser.builtinVersionNote',
    'settings.browser.currentVersion',
    'settings.browser.currentVersionUnknown',
    'settings.browser.versionUpToDate',
    'settings.browser.versionOutdated',
    'settings.browser.versionUnknownHint',
    'settings.browser.builtinOlder',
  ];
  for (const locale of ['en', 'zh-Hans', 'zh-Hant']) {
    const catalog = LOCALE_MESSAGES[locale]!;
    for (const key of keys) {
      assert.equal(typeof catalog[key], 'string', `${locale} 缺 ${key}`);
      assert.ok((catalog[key] ?? '').trim().length > 0, `${locale} 的 ${key} 不能为空`);
    }
    assert.match(catalog['settings.browser.builtinVersion']!, /\{version\}/, `${locale} 的最新版本要带版本占位符`);
    assert.match(catalog['settings.browser.currentVersion']!, /\{version\}/, `${locale} 的当前版本要带版本占位符`);
  }
  assert.match(LOCALE_MESSAGES['zh-Hans']!['settings.browser.versionOutdated']!, /重新加载/);
  assert.match(LOCALE_MESSAGES['zh-Hant']!['settings.browser.versionOutdated']!, /重新載入/);
  assert.match(LOCALE_MESSAGES['zh-Hans']!['settings.browser.builtinVersion']!, /最新版本 v\{version\}（平台内置）/);
  assert.match(LOCALE_MESSAGES['zh-Hans']!['settings.browser.currentVersion']!, /当前版本 v\{version\}/);
});

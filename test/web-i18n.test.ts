/**
 * 界面语言（i18n）的判定与回退口径。
 *
 * 判据（任务已拍板，改动前先看这里）：
 * 1. 只有三种语言：zh-Hans / zh-Hant / en；香港、台湾、澳门共用一份繁体，不拆 zh-HK / zh-TW。
 * 2. 浏览器标签：zh-Hans / zh-CN / zh-SG / 无地区 zh → 简体；zh-Hant / zh-TW / zh-HK / zh-MO → 繁体；
 *    en / en-* → 英语；认不出（fr、ja 等）→ 英语。
 * 3. 设置里显式选过就压过浏览器。
 * 4. 缺译文一律回退英语，绝不回退中文；三种目录的 key 必须完全一致。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb, readWebSource } from './helpers/web.js';
import { listWebSources } from './helpers/web-ast.js';

const i18n = await importWeb<{
  matchLocaleTag: (tag: unknown) => string | null;
  resolveBrowserLocale: (nav?: { languages?: readonly string[]; language?: string } | null) => string;
  resolveEffectiveLocale: (pref: string, nav?: { languages?: readonly string[] } | null) => string;
  translateFromCatalog: (
    catalogs: Record<string, Partial<Record<string, string>>>,
    locale: string,
    key: string,
    params?: Record<string, string | number>,
  ) => string;
  setLocalePreference: (pref: string) => string;
  getActiveLocale: (nav?: { languages?: readonly string[] } | null) => string;
  resetLocaleStateForTests: () => void;
  formatShortDateTime: (date: Date, sameDay: boolean, locale?: string) => string;
  LOCALE_MESSAGES: Record<string, Record<string, string>>;
}>('lib/i18n');

test('zh-HK 与 zh-TW 都解析成同一份 zh-Hant', () => {
  assert.equal(i18n.matchLocaleTag('zh-HK'), 'zh-Hant');
  assert.equal(i18n.matchLocaleTag('zh-TW'), 'zh-Hant');
  assert.equal(i18n.matchLocaleTag('zh-MO'), 'zh-Hant');
  assert.equal(i18n.matchLocaleTag('zh-Hant'), 'zh-Hant');
  assert.equal(i18n.resolveBrowserLocale({ languages: ['zh-HK'] }), 'zh-Hant');
  assert.equal(i18n.resolveBrowserLocale({ languages: ['zh-TW'] }), 'zh-Hant');
});

test('zh-CN / zh-SG / 无地区 zh 解析成 zh-Hans', () => {
  assert.equal(i18n.matchLocaleTag('zh-CN'), 'zh-Hans');
  assert.equal(i18n.matchLocaleTag('zh-SG'), 'zh-Hans');
  assert.equal(i18n.matchLocaleTag('zh'), 'zh-Hans');
  assert.equal(i18n.resolveBrowserLocale({ languages: ['zh-CN'] }), 'zh-Hans');

  const date = new Date(2026, 10, 22, 20, 33);
  assert.equal(i18n.formatShortDateTime(date, true, 'zh-Hans'), '今天 20:33');
  assert.equal(i18n.formatShortDateTime(date, true, 'zh-Hant'), '今天 20:33');
  assert.equal(i18n.formatShortDateTime(date, true, 'en'), 'Today 20:33');
  assert.equal(i18n.formatShortDateTime(date, false, 'zh-Hans'), '11月22日 20:33');
});

test('en 与 en-* 解析成英语，认不出的语言也回退英语', () => {
  assert.equal(i18n.resolveBrowserLocale({ languages: ['en'] }), 'en');
  assert.equal(i18n.resolveBrowserLocale({ languages: ['en-GB'] }), 'en');
  assert.equal(i18n.resolveBrowserLocale({ languages: ['fr-FR'] }), 'en');
  assert.equal(i18n.resolveBrowserLocale({ languages: ['ja-JP'] }), 'en');
  assert.equal(i18n.resolveBrowserLocale({ languages: [] }), 'en');
  assert.equal(i18n.resolveBrowserLocale(null), 'en');
});

test('navigator.languages 优先，认不出第一项时继续看后面的标签', () => {
  assert.equal(i18n.resolveBrowserLocale({ languages: ['fr-FR', 'zh-TW'], language: 'en-US' }), 'zh-Hant');
  assert.equal(i18n.resolveBrowserLocale({ languages: ['en-US'], language: 'zh-CN' }), 'en');
  assert.equal(i18n.resolveBrowserLocale({ language: 'zh-CN' }), 'zh-Hans');
});

test('设置里显式选择压过浏览器', () => {
  try {
    i18n.resetLocaleStateForTests();
    assert.equal(i18n.getActiveLocale({ languages: ['zh-HK'] }), 'zh-Hant', 'auto 时仍跟随浏览器');
    i18n.setLocalePreference('en');
    assert.equal(i18n.getActiveLocale({ languages: ['zh-CN'] }), 'en');
    i18n.setLocalePreference('zh-Hant');
    assert.equal(i18n.getActiveLocale({ languages: ['en-US'] }), 'zh-Hant');
    i18n.setLocalePreference('zh-Hans');
    assert.equal(i18n.getActiveLocale({ languages: ['zh-HK'] }), 'zh-Hans');
  } finally {
    i18n.resetLocaleStateForTests();
  }
});

test('缺译文回退英语，不回退中文', () => {
  const catalogs = {
    en: { 'demo.key': 'English text' },
    'zh-Hans': { 'demo.key': '简体文案' },
    'zh-Hant': {},
  };
  assert.equal(i18n.translateFromCatalog(catalogs, 'zh-Hant', 'demo.key'), 'English text');
  assert.equal(i18n.translateFromCatalog(catalogs, 'zh-Hans', 'demo.key'), '简体文案');
  assert.equal(i18n.translateFromCatalog(catalogs, 'zh-Hant', 'demo.absent'), 'demo.absent');
});

test('三种语言的 key 完全一致', () => {
  const expected = Object.keys(i18n.LOCALE_MESSAGES.en).sort();
  for (const locale of ['zh-Hans', 'zh-Hant']) {
    const actual = Object.keys(i18n.LOCALE_MESSAGES[locale] ?? {}).sort();
    assert.deepEqual(actual, expected, `${locale} 的 key 与 en 不一致`);
  }
});

test('源码里每个静态 t(\'key\') 都能在三种目录里查到', () => {
  const missing: string[] = [];
  const staticCall = /\bt\(\s*['"]([^'"]+)['"]/g;
  for (const relative of listWebSources()) {
    if (relative.startsWith('lib/i18n/')) continue;
    const source = readWebSource(relative);
    for (const match of source.matchAll(staticCall)) {
      const key = match[1]!;
      if (!/^[A-Za-z][\w.]*[A-Za-z0-9]$/.test(key)) continue;
      for (const locale of ['en', 'zh-Hans', 'zh-Hant']) {
        if (!(key in i18n.LOCALE_MESSAGES[locale])) {
          missing.push(`${relative}: ${locale} 缺 ${key}`);
        }
      }
    }
  }
  assert.deepEqual([...new Set(missing)], [], '缺 key 时页面会直接显示 key 本身');
});

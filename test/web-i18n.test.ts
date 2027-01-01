/**
 * 界面语言（i18n）的判定与回退口径。
 *
 * 判据（任务已拍板，改动前先看这里）：
 * 1. 只有三种语言：zh-Hans / zh-Hant / en；香港、台湾、澳门共用一份繁体，不拆 zh-HK / zh-TW。
 * 2. 浏览器标签：zh-Hans / zh-CN / zh-SG / 无地区 zh → 简体；zh-Hant / zh-TW / zh-HK / zh-MO → 繁体；
 *    en / en-* → 英语；认不出（fr、ja 等）→ 英语。
 * 3. 设置里显式选过就压过浏览器。
 * 4. 缺译文一律回退英语，绝不回退中文；三种目录的 key 必须完全一致。
 * 5. 切换语言要立刻换掉**已渲染**的文案：memo 里算出来的阶段名 / 工具摘要、模块级缓存的分组标题、
 *    组件 state 里的时间戳都得跟着重建，不能等下一次数据变化或刷新。
 */

import assert from 'node:assert/strict';
import module from 'node:module';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { h, importWeb, preloadMarkdownRuntime, readWebSource, webRoot } from './helpers/web.js';
import { listWebSources } from './helpers/web-ast.js';
import { SETTINGS } from '../src/domain/settings.js';
import { installMinimalDom } from './helpers/web-render.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const modelMenu = await importWeb<{
  buildMenuGroups: (
    models: readonly { id: string; name: string; provider: string }[],
    searchQuery: string,
    allowed: Set<string> | null,
    currentModelKey: string | null | undefined,
  ) => { provider: string; label: string; models: { id: string; name: string; provider: string }[] }[];
}>('lib/modelMenu');
const { modelKey } = await importWeb<{ modelKey: (model: { provider: string; id: string }) => string }>(
  'lib/modelIdentity',
);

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
  formatUptime: (seconds: number, locale?: string) => string;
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

test('运行时间按三种语言各自的单位格式化', () => {
  assert.equal(i18n.formatUptime(415, 'zh-Hans'), '6 分钟 55 秒');
  assert.equal(i18n.formatUptime(415, 'zh-Hant'), '6 分鐘 55 秒');
  assert.equal(i18n.formatUptime(415, 'en'), '6m 55s');
  assert.equal(i18n.formatUptime(90061, 'zh-Hans'), '1 天 1 小时 1 分钟 1 秒');
  assert.equal(i18n.formatUptime(90061, 'zh-Hant'), '1 天 1 小時 1 分鐘 1 秒');
  assert.equal(i18n.formatUptime(90061, 'en'), '1d 1h 1m 1s');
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

test('三种语言的 key 完全一致且拆分子文件之间无重复 key', async () => {
  const expected = Object.keys(i18n.LOCALE_MESSAGES.en).sort();
  for (const locale of ['zh-Hans', 'zh-Hant']) {
    const actual = Object.keys(i18n.LOCALE_MESSAGES[locale] ?? {}).sort();
    assert.deepEqual(actual, expected, `${locale} 的 key 与 en 不一致`);
  }

  const fsMod = await import('node:fs');
  const pathMod = await import('node:path');
  const { parseSync } = await import('oxc-parser');
  const barrels = new Set(['index.ts', 'settingsCore.ts', 'settingsIntegrations.ts', 'dialogs.ts']);
  for (const locale of ['en', 'zh-Hans', 'zh-Hant']) {
    const dir = pathMod.join(webRoot, 'src', 'lib', 'i18n', 'locales', locale);
    const seen = new Map<string, string>();
    const duplicates: string[] = [];
    for (const file of fsMod.readdirSync(dir).filter((f) => f.endsWith('.ts') && !barrels.has(f)).sort()) {
      const fullPath = pathMod.join(dir, file);
      const src = fsMod.readFileSync(fullPath, 'utf8');
      const parsed = parseSync(fullPath, src);
      assert.equal(parsed.errors.length, 0, `${locale}/${file} parse error`);
      const exportDecl = parsed.program.body.find((s: any) => s.type === 'ExportNamedDeclaration') as any;
      let init = exportDecl?.declaration?.declarations?.[0]?.init;
      if (init?.type === 'TSAsExpression') init = init.expression;
      for (const prop of init?.properties ?? []) {
        if (prop.type !== 'Property') continue;
        const key = prop.key.type === 'Literal' ? String(prop.key.value) : String(prop.key.name);
        const prev = seen.get(key);
        if (prev) duplicates.push(`${locale}: ${key} in ${prev} & ${file}`);
        else seen.set(key, file);
      }
    }
    assert.deepEqual(duplicates, [], `${locale} 拆分子文件间存在重复 key`);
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

test('SETTINGS 中走 SettingControl 的 spec.<key>.label / hint 在三种语言目录里齐全', () => {
  const missing: string[] = [];
  // group === 'browser' 的开关由 browserCapability.ts 从契约文案独立渲染，不走 tDynamic('spec.*')。
  for (const spec of SETTINGS.filter((item) => item.group !== 'browser')) {
    const labelKey = `spec.${spec.key}.label`;
    for (const locale of ['en', 'zh-Hans', 'zh-Hant']) {
      if (!i18n.LOCALE_MESSAGES[locale]?.[labelKey]?.trim()) {
        missing.push(`${locale} 缺 ${labelKey}`);
      }
      if (spec.hint) {
        const hintKey = `spec.${spec.key}.hint`;
        if (!i18n.LOCALE_MESSAGES[locale]?.[hintKey]?.trim()) {
          missing.push(`${locale} 缺 ${hintKey}`);
        }
      }
    }
  }
  assert.deepEqual(missing, [], 'SETTINGS 缺三语译文时 SettingControl 会回退中文');
  // 确保 PR #934 调整过的默认预算文案与 SETTINGS.default 一致，避免提示与真实默认值漂移。
  for (const key of ['swarm.maxDepth', 'swarm.maxChildrenPerMember', 'swarm.maxMembers', 'swarm.maxConcurrent', 'swarm.maxAutoWakes', 'swarm.maxBoardMessages']) {
    const spec = SETTINGS.find((item) => item.key === key)!;
    const expectedNum = String(spec.default);
    for (const locale of ['en', 'zh-Hans', 'zh-Hant']) {
      const hint = i18n.LOCALE_MESSAGES[locale]?.[`spec.${key}.hint`] ?? '';
      assert.ok(hint.includes(expectedNum), `${locale} 的 spec.${key}.hint 应包含默认值 ${expectedNum}，实际：${hint}`);
    }
  }
});

test('切语言后「当前使用」分组标题按调用时的语言重取，不缓存模块加载时译文', () => {
  const models = [{ provider: 'openai', id: 'gpt-5', name: 'GPT 5' }];
  const currentKey = modelKey(models[0]!);
  try {
    i18n.setLocalePreference('zh-Hans');
    const zh = modelMenu.buildMenuGroups(models, '', new Set(), currentKey);
    i18n.setLocalePreference('en');
    const en = modelMenu.buildMenuGroups(models, '', new Set(), currentKey);
    i18n.setLocalePreference('zh-Hant');
    const hant = modelMenu.buildMenuGroups(models, '', new Set(), currentKey);

    assert.equal(zh[0]?.label, '当前使用');
    assert.equal(en[0]?.label, 'In use');
    assert.equal(hant[0]?.label, '目前使用');
    assert.notEqual(zh[0]?.label, en[0]?.label, '同一模块连续调用必须按当前语言取文案');
  } finally {
    i18n.setLocalePreference('zh-Hans');
  }
});

test('切语言后 EntryTimestamp 重新格式化，不停在挂载时的语言', async () => {
  const { EntryTimestamp } = await importWeb<{ EntryTimestamp: any }>('components/EntryTimestamp');
  const ts = Date.now() - 5_000;
  i18n.setLocalePreference('en');
  let tree: any;
  try {
    await act(async () => {
      tree = create(h(EntryTimestamp, { ts }));
    });
    assert.equal(tree.toJSON(), 'Just now');

    await act(async () => {
      i18n.setLocalePreference('zh-Hans');
    });
    assert.equal(tree.toJSON(), '刚刚');

    await act(async () => {
      i18n.setLocalePreference('zh-Hant');
    });
    assert.equal(tree.toJSON(), '剛剛');
  } finally {
    if (tree) {
      await act(async () => {
        tree.unmount();
      });
    }
    i18n.setLocalePreference('zh-Hans');
  }
});

test('切语言后设置页 ExtensionsTab 内核插件区块标题按新语言重建', async () => {
  const { ExtensionsTab } = await importWeb<{ ExtensionsTab: any }>('features/settings/ExtensionsTab');
  i18n.setLocalePreference('zh-Hans');
  let tree: any;
  try {
    await act(async () => {
      tree = create(h(ExtensionsTab, { bots: [] }));
    });
    const zh = JSON.stringify(tree.toJSON());
    assert.ok(zh.includes('内核插件'));
    await act(async () => {
      i18n.setLocalePreference('en');
    });
    const en = JSON.stringify(tree.toJSON());
    assert.ok(en.includes('Kernel Plugins'));
    assert.equal(en.includes('内核插件'), false);
  } finally {
    if (tree) {
      await act(async () => {
        tree.unmount();
      });
    }
    i18n.setLocalePreference('zh-Hans');
  }
});

test('切语言后当前聊天的工作卡「最新」行按新语言重建', async () => {
  const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');
  const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');
  await preloadMarkdownRuntime();
  const restoreDom = installMinimalDom();
  const bot = { id: 'bot-a', name: '豆见' };
  const entries = [
    {
      id: 'e1',
      conversationId: 'c1',
      kind: 'app.task-card',
      role: 'task-card',
      taskId: 't1',
      title: '写周报',
      text: '写周报',
      summary: '已完成 3/5',
      status: 'running',
      cardDirection: 'outbound',
      from: 'bot-a',
      to: 'bot-b',
      ts: 1_700_000_000_000,
      seq: 1,
    },
  ];
  i18n.setLocalePreference('zh-Hans');
  let tree: any;
  try {
    await act(async () => {
      tree = create(
        h(
          TooltipProvider,
          null,
          h(ChatMessageList, {
            entries,
            activeBot: bot,
            allBots: [bot, { id: 'bot-b', name: 'AI' }],
            tasks: [],
            liveState: null,
            showThinking: true,
            showTools: true,
            onSelectBot: () => {},
          }),
        ),
      );
    });
    const zh = JSON.stringify(tree.toJSON());
    assert.ok(zh.includes('状态更新：已完成 3/5'), '中文卡片最新行应包含本地化阶段名');

    await act(async () => {
      i18n.setLocalePreference('en');
    });
    const en = JSON.stringify(tree.toJSON());
    assert.ok(en.includes('Update：已完成 3/5'), '切语言后卡片最新行的阶段名必须重建');
    assert.equal(en.includes('状态更新'), false, '旧语言的阶段名不能残留');
  } finally {
    if (tree) {
      await act(async () => {
        tree.unmount();
      });
    }
    restoreDom();
    i18n.setLocalePreference('zh-Hans');
  }
});

test('切语言后当前聊天的折叠过程组工具摘要按新语言重建', async () => {
  const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');
  const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');
  await preloadMarkdownRuntime();
  const restoreDom = installMinimalDom();
  const bot = { id: 'bot-a', name: '豆见' };
  const entries = [
    { id: 'u1', conversationId: 'c1', kind: 'app.chat', role: 'user', text: '跑一下', ts: 1_699_999_999_000, seq: 1 },
    { id: 'a1', conversationId: 'c1', kind: 'app.chat', role: 'assistant', text: '', thinking: '先读一下', ts: 1_700_000_001_000, seq: 2 },
    { id: 't1', conversationId: 'c1', kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: 'ok', ts: 1_700_000_002_000, seq: 3 },
    { id: 'a2', conversationId: 'c1', kind: 'app.chat', role: 'assistant', text: '好了', ts: 1_700_000_003_000, seq: 4 },
  ];
  i18n.setLocalePreference('zh-Hans');
  let tree: any;
  try {
    await act(async () => {
      tree = create(
        h(
          TooltipProvider,
          null,
          h(ChatMessageList, {
            entries,
            activeBot: bot,
            allBots: [bot],
            tasks: [],
            liveState: null,
            showThinking: true,
            showTools: true,
            onSelectBot: () => {},
          }),
        ),
      );
    });
    const zh = JSON.stringify(tree.toJSON());
    assert.ok(zh.includes('已完成思考与 1 次操作'), '中文摘要应存在');
    assert.ok(zh.includes('执行本地命令'), '中文工具标签应存在');

    await act(async () => {
      i18n.setLocalePreference('en');
    });
    const en = JSON.stringify(tree.toJSON());
    assert.ok(en.includes('Thought & ran 1 operations'), '切语言后摘要文案必须重建');
    assert.ok(en.includes('Run Local Command'), '切语言后工具摘要标签必须重建');
    assert.equal(en.includes('执行本地命令'), false, '旧语言的工具标签不能残留');
  } finally {
    if (tree) {
      await act(async () => {
        tree.unmount();
      });
    }
    restoreDom();
    i18n.setLocalePreference('zh-Hans');
  }
});

test('切语言后历史话题弹窗的折叠过程组工具摘要按新语言重建', async () => {
  const stubUrl = pathToFileURL(
    path.join(path.dirname(new URL(import.meta.url).pathname), 'helpers', 'renderer-dialog-stub.mjs'),
  ).href;
  const hook = module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@radix-ui/react-dialog') return { url: stubUrl, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  const { TopicHistoryDialog } = await importWeb<{ TopicHistoryDialog: any }>('features/sidebar/TopicHistoryDialog');
  const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');
  await preloadMarkdownRuntime();
  const restoreDom = installMinimalDom();
  const originalFetch = globalThis.fetch;
  (globalThis as unknown as Record<string, unknown>).fetch = async () => {
    const entries = [
      { id: 'u1', conversationId: 'c1', kind: 'app.chat', role: 'user', text: '跑一下', ts: 1_699_999_999_000, seq: 1 },
      { id: 'a1', conversationId: 'c1', kind: 'app.chat', role: 'assistant', text: '', thinking: '先读一下', ts: 1_700_000_001_000, seq: 2 },
      { id: 't1', conversationId: 'c1', kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: 'ok', ts: 1_700_000_002_000, seq: 3 },
      { id: 'a2', conversationId: 'c1', kind: 'app.chat', role: 'assistant', text: '好了', ts: 1_700_000_003_000, seq: 4 },
    ];
    const body = { entries, prevCursor: null, nextCursor: null };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  i18n.setLocalePreference('zh-Hans');
  let rendered: any;
  try {
    rendered = create(
      h(
        TooltipProvider,
        null,
        h(TopicHistoryDialog, {
          open: true,
          onOpenChange: () => {},
          conversationId: 'c1',
          topic: { id: 'h1', index: 1, startedAt: 1_700_000_000_000, entryCount: 4, preview: 'demo', isCurrent: false },
          allBots: [],
          showTools: true,
          showThinking: true,
          onSelectBot: () => {},
        }),
      ),
    );
    // 弹窗要等接口回包（同步 resolve 的桩）灌进 state；只刷微任务，不赌墙钟。
    for (let i = 0; i < 10; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    const zh = JSON.stringify(rendered.toJSON());
    assert.ok(zh.includes('执行本地命令'), '中文工具标签应存在');

    await act(async () => {
      i18n.setLocalePreference('en');
    });
    const en = JSON.stringify(rendered.toJSON());
    assert.ok(en.includes('Run Local Command'), '切语言后历史折叠过程组的工具摘要必须重建');
    assert.equal(en.includes('执行本地命令'), false, '旧语言的工具标签不能残留');
  } finally {
    if (rendered) {
      await act(async () => {
        rendered.unmount();
      });
    }
    (globalThis as unknown as Record<string, unknown>).fetch = originalFetch;
    restoreDom();
    i18n.setLocalePreference('zh-Hans');
    hook.deregister();
  }
});

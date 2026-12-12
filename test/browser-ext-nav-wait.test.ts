import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// sw/nav-wait.js 是经典 service worker 脚本（靠全局 URL，chrome.* 全由 deps 注入），这里用 vm 原样执行
// 同一份文件、用假 deps 驱动同一份状态机：验证 #829「导航后立刻取快照拿到空列表」的判据——
// 新建标签页的初始 about:blank 自称 complete 不能当就绪，必须等到新文档提交 + 页面真的渲染出内容。
const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.join(here, '..', 'tools/browser-extension');

type Probe = {
  url?: string;
  readyState?: string;
  elementCount?: number;
  visibleCount?: number;
  textLength?: number;
  quietMs?: number;
} | null;

type Step = { tab?: { status?: string; url?: string } | null; probe?: Probe; commitUrl?: string };

type ReadyReport = {
  ready: boolean;
  blank: boolean;
  empty: boolean;
  probeUnavailable: boolean;
  reason: string;
  timedOut?: boolean;
  polls: number;
  waitedMs: number;
  docUrl?: string;
};

type NavModule = {
  NAV_READY_WINDOW_MS: number;
  NAV_POLL_MS: number;
  NAV_QUIET_MS: number;
  NAV_EMPTY_QUIET_MS: number;
  navNormalizeUrl: (raw: unknown) => string;
  navIsBlankUrl: (raw: unknown) => boolean;
  navUrlMatches: (a: unknown, b: unknown) => boolean;
  navReadinessVerdict: (input: Record<string, unknown>) => ReadyReport & Record<string, unknown>;
  navWaitReady: (
    deps: Record<string, unknown>,
    opts: { targetUrl?: string; windowMs?: number; pollMs?: number },
  ) => Promise<ReadyReport>;
};

function loadNavWait(): NavModule {
  const sandbox: Record<string, unknown> = { URL, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const source = `${fs.readFileSync(path.join(extDir, 'sw/nav-wait.js'), 'utf8')}
;globalThis.__nav = {
  NAV_READY_WINDOW_MS, NAV_POLL_MS, NAV_QUIET_MS, NAV_EMPTY_QUIET_MS,
  navNormalizeUrl, navIsBlankUrl, navUrlMatches, navReadinessVerdict, navWaitReady,
};`;
  vm.runInContext(source, sandbox, { filename: 'browser-extension/sw/nav-wait.js' });
  return sandbox.__nav as NavModule;
}

const N = loadNavWait();

// 假时钟 + 分步采样：每一轮轮询拿同一份 Step（getTab → probe → getCommitUrl），sleep 才推进到下一步。
// commit 一直保留最新观测到的那个（真实 webNavigation 监听会覆盖）：重定向时先提交 A 再提交 B，B 才是最终文档。
function makeHarness(steps: Step[]) {
  let clock = 0;
  let index = 0;
  let commit = '';
  let sleeps = 0;
  const current = (): Step => steps[Math.min(index, steps.length - 1)]!;
  const deps = {
    now: () => clock,
    sleep: async (ms: number) => {
      sleeps += 1;
      clock += ms;
      index += 1;
    },
    getTab: async () => {
      const step = current();
      if (step.commitUrl) commit = step.commitUrl;
      return step.tab ?? null;
    },
    probe: async () => {
      const step = current();
      return step.probe ?? null;
    },
    getCommitUrl: () => commit,
  };
  return { deps, sleeps: () => sleeps, clock: () => clock };
}

const ready = (url: string, extra: Partial<NonNullable<Probe>> = {}): NonNullable<Probe> => ({
  url,
  readyState: 'complete',
  elementCount: 1,
  visibleCount: 0,
  textLength: 0,
  quietMs: 0,
  ...extra,
});

// ---------------------------------------------------------------- cmdNavigate 的假 chrome 装配
// sw/commands.js 也是经典脚本：只加载它本身，把 chrome.* 与跨模块函数全部替身化，
// 用来断言「同 URL 也真的发起导航」（复核要求：不许退化成静默复用）。
type CommandsModule = {
  cmdNavigate: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
};

type Captured = {
  updates: Array<{ tabId: number; url: string }>;
  creates: string[];
  waitOpts: unknown[];
  /** 调用顺序：create:<url> / watch（挂提交监听）/ update:<url>。 */
  events: string[];
  /** 每次 tabs.update 发生时「提交监听挂了没」。 */
  updateListening: boolean[];
  /** 就绪等待开始时 getCommitUrl() 读到的值。 */
  commitAtWait: string[];
  /** 导航后作废 uid 映射的调用（走 state.js 的排队版 invalidateUidMapForNavigation）。 */
  uidMapRemovals: number[];
};

const newCaptured = (): Captured => ({
  updates: [],
  creates: [],
  waitOpts: [],
  events: [],
  updateListening: [],
  commitAtWait: [],
  uidMapRemovals: [],
});

function loadCommands(options: {
  workTab: { id: number; url: string; groupId?: number } | null;
  ready: Record<string, unknown>;
  captured: Captured;
}): CommandsModule {
  const { captured } = options;
  let listening = false;
  let listener: ((details: { tabId: number; frameId: number; url: string }) => void) | null = null;
  const chrome = {
    tabs: {
      create: async (props: { url: string }) => {
        captured.creates.push(props.url);
        captured.events.push(`create:${props.url}`);
        return { id: 9, url: props.url, groupId: 3, active: false };
      },
      update: async (tabId: number, props: { url: string }) => {
        captured.updates.push({ tabId, url: props.url });
        captured.updateListening.push(listening);
        captured.events.push(`update:${props.url}`);
        // 真实浏览器里提交可能紧跟 update 立刻发生（快重定向）：同步派发一次，模拟「导航即提交」。
        if (listener) listener({ tabId, frameId: 0, url: props.url });
        return { id: tabId, url: props.url };
      },
      get: async (tabId: number) => ({ id: tabId, url: captured.updates.at(-1)?.url || '', groupId: 3, status: 'complete' }),
    },
    storage: { session: { remove: async () => {} } },
    webNavigation: {
      onCommitted: {
        addListener: (fn: (details: { tabId: number; frameId: number; url: string }) => void) => {
          listener = fn;
          listening = true;
          captured.events.push('watch');
        },
        removeListener: () => {
          listener = null;
          listening = false;
        },
      },
    },
  };
  const sandbox: Record<string, unknown> = {
    URL,
    console,
    chrome,
    currentTask: null,
    L: {
      isSupportedUrl: (u: unknown) => typeof u === 'string' && /^https?:\/\//.test(u),
      decideWorkTabAction: (input: { hasWorkTab?: boolean }) => (input && input.hasWorkTab ? 'use' : 'create'),
    },
    extError: (code: string, message: string) => Object.assign(new Error(message), { extCode: code }),
    scopeOf: () => 'scope-smoke',
    getValidWorkTab: async () => options.workTab,
    ensureTabInWorkGroup: async (_tab: { id: number }) => 3,
    setWorkTabRecord: async () => {},
    // 导航作废已收到 state.js 的排队入口（invalidateUidMapForNavigation：删表 + 推进世代）；
    // 这里只要确认导航会调它。
    invalidateUidMapForNavigation: async (tabId: number) => {
      captured.uidMapRemovals.push(tabId);
      return true;
    },
    runInPage: async () => null,
    pibextNavProbePage: () => null,
    sleepCancellable: async () => {},
    navWaitReady: async (deps: { getCommitUrl?: () => string }, opts: unknown) => {
      captured.waitOpts.push(opts);
      captured.commitAtWait.push(typeof deps?.getCommitUrl === 'function' ? deps.getCommitUrl() : '');
      return options.ready;
    },
    navIsBlankUrl: N.navIsBlankUrl,
    navUrlMatches: N.navUrlMatches,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const source = `${fs.readFileSync(path.join(extDir, 'sw/commands.js'), 'utf8')}
;globalThis.__cmd = { cmdNavigate };`;
  vm.runInContext(source, sandbox, { filename: 'browser-extension/sw/commands.js' });
  return sandbox.__cmd as CommandsModule;
}

test('nav-wait: 地址归一与空白页判定', () => {
  assert.equal(N.navNormalizeUrl('  https://a.test/x  '), 'https://a.test/x');
  assert.equal(N.navNormalizeUrl(''), '');
  assert.equal(N.navNormalizeUrl(null), '');
  assert.equal(N.navNormalizeUrl('about:blank'), 'about:blank');
  assert.equal(N.navIsBlankUrl('about:blank'), true);
  assert.equal(N.navIsBlankUrl(' about:blank '), true);
  assert.equal(N.navIsBlankUrl('https://a.test/'), false);
  assert.equal(N.navIsBlankUrl(''), false);
  assert.equal(N.navUrlMatches('https://a.test/x', ' https://a.test/x '), true);
  assert.equal(N.navUrlMatches('https://a.test/x', 'https://a.test/y'), false);
  // 空串不能当「匹配」：新建标签页在提交前 URL 可能是空串，不能因此判就绪。
  assert.equal(N.navUrlMatches('', ''), false);
});

test('nav-wait: 判据顺序——空白目标 vs 非空白目标', () => {
  const loadingOldPage = N.navReadinessVerdict({
    targetUrl: 'https://slow.test/',
    tabStatus: 'complete',
    tabUrl: 'about:blank',
    probe: null,
    probeFailed: 0,
  });
  assert.equal(loadingOldPage.ready, false, '初始 about:blank 绝不能当就绪（#829 根因）');
  assert.equal(loadingOldPage.reason, 'initial_document');

  const blankTarget = N.navReadinessVerdict({
    targetUrl: 'about:blank',
    tabStatus: 'complete',
    tabUrl: 'about:blank',
    probe: null,
  });
  assert.equal(blankTarget.ready, true);
  assert.equal(blankTarget.blank, true, '目标就是空白页：正常返回空白，不是「没渲染完」');

  const blankStillOnOldPage = N.navReadinessVerdict({
    targetUrl: 'about:blank',
    tabStatus: 'complete',
    tabUrl: 'https://a.test/',
    probe: null,
  });
  assert.equal(blankStillOnOldPage.ready, false, '还没切到空白页时不能提前返回');
});

test('nav-wait #829: 新建标签页先报 status=complete 但文档为空 → 继续等，直到渲染出内容', async () => {
  const target = 'https://slow.test/';
  const h = makeHarness([
    // 初始 about:blank：chrome.tabs 说 complete，但这不是目标文档
    { tab: { status: 'complete', url: 'about:blank' }, probe: null },
    { tab: { status: 'complete', url: 'about:blank' }, probe: null },
    // 新文档开始加载：地址换过来了，还没东西可探
    { tab: { status: 'loading', url: target }, probe: null },
    // 文档 complete，但 body 只有空壳（没有可见内容）→ 仍不算就绪
    { tab: { status: 'complete', url: target }, probe: ready(target, { elementCount: 1, quietMs: 0 }) },
    // 出现可见内容，但 DOM 刚变过 → 等静默
    { tab: { status: 'complete', url: target }, probe: ready(target, { elementCount: 6, visibleCount: 1, quietMs: 40 }) },
    // 稳定了
    { tab: { status: 'complete', url: target }, probe: ready(target, { elementCount: 9, visibleCount: 2, quietMs: 180 }) },
  ]);
  const result = await N.navWaitReady(h.deps, { targetUrl: target });
  assert.equal(result.ready, true);
  assert.equal(result.reason, 'rendered');
  assert.equal(result.polls, 6, '必须连等 6 轮：前 5 轮都不能提前返回');
  assert.equal(result.timedOut, undefined);
  assert.equal(h.sleeps(), 5);
  assert.ok(result.waitedMs <= N.NAV_READY_WINDOW_MS, `不该超出等待窗口，实际 ${result.waitedMs}ms`);
  assert.equal(N.NAV_READY_WINDOW_MS, 10000, '窗口与 master 原来的 10s 预算对齐');
});

test('nav-wait: 页面已渲染好就一次采样返回，不额外等满窗口', async () => {
  const target = 'https://done.test/page';
  const h = makeHarness([
    {
      tab: { status: 'complete', url: target },
      probe: ready(target, { elementCount: 12, visibleCount: 1, textLength: 30, quietMs: 900 }),
    },
  ]);
  const result = await N.navWaitReady(h.deps, { targetUrl: target });
  assert.equal(result.ready, true);
  assert.equal(result.polls, 1, '就绪即刻返回');
  assert.equal(h.sleeps(), 0, '不得插入等待');
  assert.equal(result.waitedMs, 0);
});

test('nav-wait: SPA pushState（无提交事件、状态一直是 complete）也能判就绪', async () => {
  const target = 'https://app.test/b';
  const h = makeHarness([
    // 客户端路由还没换地址：当前还是 a 页的文档
    { tab: { status: 'complete', url: 'https://app.test/a' }, probe: ready('https://app.test/a', { visibleCount: 1, textLength: 10, quietMs: 900 }) },
    // pushState 换了地址，没有新的提交事件
    { tab: { status: 'complete', url: target }, probe: ready(target, { visibleCount: 1, textLength: 10, quietMs: 200 }) },
  ]);
  const result = await N.navWaitReady(h.deps, { targetUrl: target });
  assert.equal(result.ready, true);
  assert.equal(result.reason, 'rendered');
  assert.equal(result.polls, 2, '第一轮不能因为「上一页有内容」就返回');
});

test('nav-wait: 真空白页（about:blank）正常返回空白，不等满窗口', async () => {
  const h = makeHarness([{ tab: { status: 'complete', url: 'about:blank' }, probe: null }]);
  const result = await N.navWaitReady(h.deps, { targetUrl: 'about:blank' });
  assert.equal(result.ready, true);
  assert.equal(result.blank, true);
  assert.equal(result.reason, 'blank_page');
  assert.equal(result.polls, 1);
  assert.equal(h.sleeps(), 0);
});

test('nav-wait: http 空页（文档已加载但什么都没有）静默够长后按空页返回，不报错', async () => {
  const target = 'https://empty.test/';
  const h = makeHarness([
    { tab: { status: 'complete', url: target }, probe: ready(target, { elementCount: 2, quietMs: 0 }) },
    { tab: { status: 'complete', url: target }, probe: ready(target, { elementCount: 2, quietMs: N.NAV_EMPTY_QUIET_MS + 50 }) },
  ]);
  const result = await N.navWaitReady(h.deps, { targetUrl: target });
  assert.equal(result.ready, true);
  assert.equal(result.empty, true);
  assert.equal(result.reason, 'empty_document');
});

test('nav-wait: 一直等不到就如实超时（不静默成功），窗口 10s', async () => {
  const h = makeHarness([{ tab: { status: 'complete', url: 'about:blank' }, probe: null }]);
  const result = await N.navWaitReady(h.deps, { targetUrl: 'https://never.test/' });
  assert.equal(result.ready, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.reason, 'initial_document');
  assert.ok(result.waitedMs >= N.NAV_READY_WINDOW_MS, `应等满窗口，实际 ${result.waitedMs}ms`);
  assert.equal(N.NAV_READY_WINDOW_MS, 10000);
  assert.equal(result.polls, 101, '10s / 100ms 轮询');
});

test('nav-wait: 页面不允许注入（探测一直失败）时放行，不把导航卡死', async () => {
  const target = 'https://chrome.google.com/webstore/x'; // deploy-facts: allow
  const h = makeHarness([{ tab: { status: 'complete', url: target }, probe: null }]);
  const result = await N.navWaitReady(h.deps, { targetUrl: target });
  assert.equal(result.ready, true);
  assert.equal(result.probeUnavailable, true);
  assert.equal(result.polls, 3, '容忍 3 次探测失败后放行');
});

test('nav-wait #841: 提交到别的地址、探针还停在旧文档 → 不算提交，不返回 ready', () => {
  const verdict = N.navReadinessVerdict({
    targetUrl: 'https://new.test/',
    tabStatus: 'complete',
    tabUrl: 'https://old.test/',
    commitUrl: 'https://unrelated.test/',
    probe: ready('https://old.test/', { visibleCount: 1, textLength: 400, quietMs: 900 }),
  });
  assert.equal(verdict.ready, false, '旧文档有内容也不许就绪：提交的不是这次要去的地址');
  assert.equal(verdict.reason, 'not_committed');
  assert.equal(verdict.commitMatches, false, '提交与目标、与本轮探针地址都对不上');
});

test('nav-wait #841: 提交与目标一致 → ready；提交与本轮探针地址一致（重定向）→ ready', () => {
  const target = 'https://new.test/';
  const direct = N.navReadinessVerdict({
    targetUrl: target,
    tabStatus: 'complete',
    tabUrl: target,
    commitUrl: target,
    probe: ready(target, { visibleCount: 1, textLength: 120, quietMs: 400 }),
  });
  assert.equal(direct.ready, true);
  assert.equal(direct.commitMatches, true);

  const shortLink = 'https://short.test/x';
  const finalUrl = 'https://final.test/y';
  const redirected = N.navReadinessVerdict({
    targetUrl: shortLink,
    tabStatus: 'complete',
    tabUrl: finalUrl,
    commitUrl: finalUrl,
    probe: ready(finalUrl, { visibleCount: 1, textLength: 120, quietMs: 400 }),
  });
  assert.equal(redirected.ready, true, '目标重定向到别处：提交与最终文档一致就算到了');
  assert.equal(redirected.commitMatches, true);
});

test('nav-wait #841: 先来一个无关提交、随后才真提交目标 → 不提前返回，也不空等', async () => {
  const target = 'https://new.test/';
  const oldPage = 'https://old.test/';
  const h = makeHarness([
    {
      tab: { status: 'complete', url: oldPage },
      commitUrl: 'https://unrelated.test/',
      probe: ready(oldPage, { visibleCount: 1, textLength: 400, quietMs: 900 }),
    },
    {
      tab: { status: 'complete', url: target },
      commitUrl: target,
      probe: ready(target, { visibleCount: 2, textLength: 800, quietMs: 300 }),
    },
  ]);
  const result = await N.navWaitReady(h.deps, { targetUrl: target });
  assert.equal(result.ready, true);
  assert.equal(result.polls, 2, '第一轮的无关提交不能放行，第二轮提交对上目标才就绪');
  assert.equal(result.reason, 'rendered');
});

test('cmdNavigate: 同 URL 也真的重新加载（必须调用 tabs.update，且不再有 reused 字段）', async () => {
  const target = 'https://same.test/page';
  const captured = newCaptured();
  const cmd = loadCommands({
    workTab: { id: 7, url: target, groupId: 3 },
    ready: { ready: true, blank: false, empty: false, probeUnavailable: false, waitedMs: 12, polls: 1, reason: 'rendered' },
    captured,
  });
  const result = await cmd.cmdNavigate({ url: target });
  assert.deepEqual(captured.updates, [{ tabId: 7, url: target }], '同 URL 必须走 chrome.tabs.update（刷新），不许静默复用');
  assert.deepEqual(captured.uidMapRemovals, [7], '导航后必须作废本页的 uid 映射（走 invalidateUidMapForNavigation 排队版）');
  assert.equal(captured.creates.length, 0, '已有工作标签页时不该新建');
  assert.equal('reused' in result, false, 'reused 字段已删除');
  assert.equal(result.created, false);
  assert.equal(result.ready, true);
  assert.equal(result.waitedMs, 12);
  const opts = captured.waitOpts[0] as Record<string, unknown>;
  assert.equal(opts.targetUrl, target);
  assert.equal('fresh' in opts, false, 'fresh 参数已删除');
});

test('cmdNavigate: 换地址同样只调一次 tabs.update；没有工作标签页时才新建', async () => {
  const captured = newCaptured();
  const readyReport = { ready: true, blank: false, empty: false, probeUnavailable: false, waitedMs: 5, polls: 1, reason: 'rendered' };
  const withTab = loadCommands({
    workTab: { id: 7, url: 'https://old.test/', groupId: 3 },
    ready: readyReport,
    captured,
  });
  await withTab.cmdNavigate({ url: 'https://new.test/x' });
  assert.deepEqual(captured.updates, [{ tabId: 7, url: 'https://new.test/x' }]);

  const created = newCaptured();
  const noTab = loadCommands({ workTab: null, ready: readyReport, captured: created });
  const result = await noTab.cmdNavigate({ url: 'https://fresh.test/' });
  // 新建分两步：先开 about:blank（拿到 tabId），挂好提交监听再 update 到目标。
  assert.deepEqual(created.creates, ['about:blank'], '新建时先开一个空页拿 tabId');
  assert.deepEqual(created.updates, [{ tabId: 9, url: 'https://fresh.test/' }], '真正导航只 update 一次');
  assert.equal(result.created, true);
});

test('cmdNavigate #841: 新建工作页先挂提交监听再导航（快重定向不漏听、不空等）', async () => {
  const target = 'https://fast.test/';
  const captured = newCaptured();
  const cmd = loadCommands({
    workTab: null,
    ready: { ready: true, blank: false, empty: false, probeUnavailable: false, waitedMs: 8, polls: 1, reason: 'rendered' },
    captured,
  });
  await cmd.cmdNavigate({ url: target });
  assert.deepEqual(
    captured.events,
    ['create:about:blank', 'watch', `update:${target}`],
    '顺序必须是：建空页 → 挂监听 → 才发起导航',
  );
  assert.deepEqual(captured.updateListening, [true], 'tabs.update 发生时监听已经挂着（快提交不会漏听）');
  assert.deepEqual(captured.commitAtWait, [target], '就绪等待一开始就能读到这次提交');
});

test('nav-wait wiring: cmdNavigate 走 navWaitReady，不再只看 tab.status', () => {
  const commands = fs.readFileSync(path.join(extDir, 'sw/commands.js'), 'utf8');
  const probe = fs.readFileSync(path.join(extDir, 'sw/page-probe.js'), 'utf8');
  const entry = fs.readFileSync(path.join(extDir, 'sw.js'), 'utf8');
  assert.match(commands, /waitForNavReady\(/, 'navigate 必须走新的就绪等待');
  assert.match(commands, /navWaitReady\(/, '就绪等待用 nav-wait.js 的状态机');
  assert.match(commands, /watchTabCommit\(/, '要观察 webNavigation 提交事件');
  assert.match(commands, /pibextNavProbePage/, '要探测页面是否渲染出内容');
  assert.equal(commands.includes('waitTabComplete'), false, '只看 status==complete 的旧等待必须删掉');
  assert.equal(/chrome\.tabs\.onUpdated\.addListener/.test(commands), false, '不得再用 onUpdated 的 status 事件当就绪判据');
  assert.match(probe, /function pibextNavProbePage\(\)/);
  assert.ok(entry.indexOf("'sw/nav-wait.js'") > entry.indexOf("'sw/emulate.js'"), 'nav-wait 要在 commands 之前装配');
  assert.ok(entry.indexOf("'sw/nav-wait.js'") < entry.indexOf("'sw/commands.js'"), 'nav-wait 要在 commands 之前装配');
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { createBrowserExtPlugin } from '../src/plugins/browser-ext.js';
import { formatFindResult } from '../src/plugins/browser-ext-format.js';
import { runBrowserBridgeTool } from '../src/runtime/acp-platform-bridge/tool-dispatch/browser.js';
import type { PluginServices } from '../src/runtime/services.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.join(here, '..', 'tools/browser-extension');
const logicSources = ['lib/logic-fields.js', 'lib/logic-snapshot.js', 'lib/logic-interact.js', 'lib/logic.js']
  .map((f) => fs.readFileSync(path.join(extDir, f), 'utf8'))
  .join('\n');
const collectorSource = fs.readFileSync(path.join(extDir, 'content/collector.js'), 'utf8');
const stateSource = fs.readFileSync(path.join(extDir, 'sw/state.js'), 'utf8');
const runtimeSource = fs.readFileSync(path.join(extDir, 'sw/runtime.js'), 'utf8');
const groupsSource = fs.readFileSync(path.join(extDir, 'sw/groups.js'), 'utf8');
const probeSource = fs.readFileSync(path.join(extDir, 'sw/page-probe.js'), 'utf8');
const commandsSource = fs.readFileSync(path.join(extDir, 'sw/commands.js'), 'utf8');

function textOf(result: { output?: Array<unknown> }): string {
  return (result.output ?? [])
    .filter((block) => (block as { type?: string }).type === 'text')
    .map((block) => (block as { text?: string }).text ?? '')
    .join('\n');
}

interface FakeRect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

function makeRect(left: number, top: number, width: number, height: number): FakeRect {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

class FakeNode {
  tag: string;
  id: string;
  attrs: Map<string, string>;
  style: Record<string, string>;
  ownText: string;
  children: FakeNode[] = [];
  parentElement: FakeNode | null = null;
  rect: FakeRect;
  onclick?: (() => void) | null;
  disabled = false;
  readOnly = false;
  shadowRoot: FakeNode | null = null;
  nodeType = 1;
  constructor(
    tag: string,
    opts: {
      id?: string;
      attrs?: Record<string, string>;
      style?: Record<string, string>;
      text?: string;
      rect?: FakeRect;
      onclick?: () => void;
    } = {},
  ) {
    this.tag = tag.toLowerCase();
    this.id = opts.id ?? '';
    this.attrs = new Map(Object.entries(opts.attrs ?? {}));
    this.style = opts.style ?? {};
    this.ownText = opts.text ?? '';
    this.rect = opts.rect ?? makeRect(10, 10, 120, 32);
    if (opts.onclick) this.onclick = opts.onclick;
  }
  get tagName(): string {
    return this.tag.toUpperCase();
  }
  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) as string) : null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  get isContentEditable(): boolean {
    return this.getAttribute('contenteditable') === 'true';
  }
  get innerText(): string {
    const childText = this.children.map((c) => c.innerText).join(' ');
    return [this.ownText, childText].filter(Boolean).join(' ').trim();
  }
  get textContent(): string {
    return this.innerText;
  }
  getBoundingClientRect(): FakeRect {
    return this.rect;
  }
  scrollIntoView() {}
  contains(other: unknown): boolean {
    if (other === this) return true;
    return this.children.some((c) => c.contains(other));
  }
  getRootNode(): unknown {
    let cur = this.parentElement;
    if (!cur) return this;
    while (cur.parentElement) cur = cur.parentElement;
    return cur;
  }
  append(...kids: FakeNode[]) {
    for (const k of kids) {
      k.parentElement = this;
      this.children.push(k);
    }
  }
  querySelectorAll(selector: string): FakeNode[] {
    return fakeQueryAll(this, selector);
  }
  querySelector(selector: string): FakeNode | null {
    return fakeQueryAll(this, selector)[0] ?? null;
  }
}

function descendants(root: FakeNode): FakeNode[] {
  const out: FakeNode[] = [];
  const walk = (node: FakeNode) => {
    for (const c of node.children) {
      out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

function matchesSimple(el: FakeNode, part: string): boolean {
  const m = /^([a-z0-9]+)(?:#([^:]+))?(?::nth-of-type\((\d+)\))?$/i.exec(part.trim());
  if (!m) return false;
  const [, tag, id] = m;
  if (el.tag !== tag.toLowerCase()) return false;
  if (id && el.id !== id.replace(/\\/g, '')) return false;
  return true;
}

function nthOfType(el: FakeNode): number {
  if (!el.parentElement) return 1;
  const sibs = el.parentElement.children.filter((c) => c.tag === el.tag);
  return sibs.indexOf(el) + 1;
}

function matchesSegment(el: FakeNode, part: string): boolean {
  if (!matchesSimple(el, part)) return false;
  const nth = /:nth-of-type\((\d+)\)/.exec(part);
  return nth ? nthOfType(el) === Number(nth[1]) : true;
}

function fakeQueryAll(root: FakeNode, selector: string): FakeNode[] {
  const sel = selector.trim();
  const all = descendants(root);
  if (sel === '*') return all;
  if (sel.includes('contenteditable')) {
    const interactive = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary']);
    return all.filter(
      (el) =>
        (el.tag === 'a' && el.hasAttribute('href')) ||
        (interactive.has(el.tag) && el.tag !== 'a') ||
        el.hasAttribute('role') ||
        (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') ||
        el.isContentEditable,
    );
  }
  const segs = sel.split('>').map((s) => s.trim()).filter(Boolean);
  if (segs.length === 1) return all.filter((el) => matchesSegment(el, segs[0]));
  return all.filter((el) => {
    let cur: FakeNode | null = el;
    for (let i = segs.length - 1; i >= 0; i -= 1) {
      if (!cur || !matchesSegment(cur, segs[i])) return false;
      cur = cur.parentElement;
    }
    return true;
  });
}

function createDomSandbox(opts: {
  body: FakeNode;
  viewport?: { width: number; height: number };
  elementAt?: (x: number, y: number) => FakeNode | null;
  elementsAt?: (x: number, y: number) => FakeNode[];
}) {
  const viewport = opts.viewport ?? { width: 1000, height: 800 };
  const doc = {
    body: opts.body,
    querySelectorAll: (sel: string) => fakeQueryAll(opts.body, sel),
    querySelector: (sel: string) => fakeQueryAll(opts.body, sel)[0] ?? null,
    getElementById: (id: string) => descendants(opts.body).find((el) => el.id === id) ?? null,
    elementFromPoint: (x: number, y: number) =>
      opts.elementAt ? opts.elementAt(x, y) : descendants(opts.body).at(-1) ?? opts.body,
    ...(opts.elementsAt ? { elementsFromPoint: opts.elementsAt } : {}),
  };
  const win: Record<string, unknown> = {
    innerWidth: viewport.width,
    innerHeight: viewport.height,
    frameElement: null,
  };
  win.top = win;
  win.parent = win;
  const dom: Record<string, unknown> = {
    document: doc,
    window: win,
    console,
    getComputedStyle: (el: FakeNode) => ({
      display: el.style.display ?? 'block',
      visibility: el.style.visibility ?? 'visible',
      opacity: el.style.opacity ?? '1',
      cursor: el.style.cursor ?? 'auto',
      position: el.style.position ?? 'static',
    }),
  };
  dom.globalThis = dom;
  vm.runInNewContext(`${collectorSource}\n${probeSource}`, dom);
  return dom;
}

function createFindClickHarness(dom: Record<string, unknown>) {
  const stored = new Map<string, unknown>();
  const mouseEvents: Array<Record<string, unknown>> = [];
  let fallbackCalls = 0;

  const chrome = {
    storage: {
      session: {
        get: async (key: string | string[]) => {
          const out: Record<string, unknown> = {};
          for (const k of Array.isArray(key) ? key : [key]) {
            if (stored.has(k)) out[k] = structuredClone(stored.get(k));
          }
          return out;
        },
        set: async (obj: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(obj)) stored.set(k, structuredClone(v));
        },
        remove: async (key: string | string[]) => {
          for (const k of Array.isArray(key) ? key : [key]) stored.delete(k);
        },
      },
    },
    tabs: { update: async () => ({}) },
  };

  const sandbox: Record<string, unknown> = {
    console,
    chrome,
    currentTask: null,
    extError: (code: string, message: string) => Object.assign(new Error(message), { extCode: code }),
    resolveTargetTab: async () => ({ id: 1, url: 'https://vue.example.test/steps', active: true }),
    throwIfCancelled: () => {},
    sleepCancellable: async () => {},
    moveCursorFx: async () => {},
    highlightFx: async () => {},
    armFileChooserGuardForTab: async () => [],
    disarmFileChooserGuardForTab: async () => ({ intercepted: false }),
  };
  for (const name of [
    'pibextSnapshotPage',
    'pibextLocatePage',
    'pibextScrollIntoViewPage',
    'pibextFindTextFallbackPage',
    'pibextProbePointPage',
    'pibextSummaryPage',
    'pibextCursorCleanupPage',
  ]) {
    sandbox[name] = dom[name] ?? (() => null);
  }
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${logicSources}
;${stateSource}
;${runtimeSource}
;${commandsSource}
;globalThis.__api = { cmdFind, cmdClick };`,
    sandbox,
    { filename: 'browser-ext-fixes-harness' },
  );
  // runtime.js 定义了 listTabFrames/requestContentSnapshot/runInPage/dispatchClick/waitForChange，必须在加载后覆盖替身。
  sandbox.listTabFrames = async () => [{ frameId: 0, url: 'https://vue.example.test/steps' }];
  sandbox.requestContentSnapshot = async () => null;
  sandbox.waitForChange = async (_tabId: number, before: Record<string, unknown>) => ({
    ...before,
    snippet: 'step2',
    textLength: 5,
  });
  sandbox.dispatchClick = async (_tabId: number, x: number, y: number) => {
    mouseEvents.push({ type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    mouseEvents.push({ type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  sandbox.runInPage = async (_tabId: number, func: (...args: unknown[]) => unknown, arg: unknown) => {
    if (func === dom.pibextFindTextFallbackPage) fallbackCalls += 1;
    if (func === dom.pibextSummaryPage) return { url: 'https://vue.example.test/steps', snippet: 'step1', textLength: 5 };
    if (func === dom.pibextCursorCleanupPage) return null;
    return func(arg);
  };
  return {
    api: sandbox.__api as {
      cmdFind: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
      cmdClick: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
    },
    stored,
    mouseEvents,
    getFallbackCalls: () => fallbackCalls,
  };
}

// ------------------------------------------------------------------ Issue 1(b): text fallback + clickable uid

test('1b: browser_find text fallback finds cursor:pointer div, persists uid, and cmdClick dispatches click', async () => {
  const body = new FakeNode('body');
  const submit = new FakeNode('button', { id: 'submit', text: '提交', rect: makeRect(20, 200, 80, 32) });
  const step = new FakeNode('div', {
    id: 'step-price',
    attrs: { class: 'step-item' },
    style: { cursor: 'pointer' },
    text: '价格设置',
    rect: makeRect(240, 40, 120, 40),
  });
  body.append(submit, step);

  const dom = createDomSandbox({ body, elementAt: () => step });
  const h = createFindClickHarness(dom);

  const found = await h.api.cmdFind({ text: '价格设置' });
  assert.equal(found.fallback, true);
  assert.equal(found.totalMatched, 1);
  assert.equal(found.scanned, 1, '常规扫描只扫到 1 个语义元素（button）');
  const match = (found.matches as Array<Record<string, unknown>>)[0];
  assert.equal(match.via, 'text-fallback');
  assert.equal(match.fallbackMatch, 'cursor:pointer');
  assert.equal(match.tag, 'div');
  assert.equal(typeof match.uid, 'string');
  const uid = match.uid as string;

  const uidRecord = h.stored.get('pibot:uidmap:1') as { uids: Record<string, { cssPath: string; frameId: number }> };
  assert.ok(uidRecord.uids[uid], '兜底 uid 必须已落盘到 pibot:uidmap:1');
  assert.equal(uidRecord.uids[uid].cssPath, 'div#step-price');

  // 关键验收：拿返回的 uid 真的去 cmdClick，能定位到 div 并派发鼠标点击。
  const clicked = await h.api.cmdClick({ uid });
  assert.equal(clicked.uid, uid);
  assert.deepEqual(h.mouseEvents, [
    { type: 'mousePressed', x: 300, y: 60, button: 'left', clickCount: 1 },
    { type: 'mouseReleased', x: 300, y: 60, button: 'left', clickCount: 1 },
  ]);

  const formatted = formatFindResult(found);
  const txt = textOf(formatted);
  assert.match(txt, /按可见文字兜底找到/);
  assert.match(txt, /\[文本兜底·cursor:pointer\]/);
  assert.equal((formatted.details as { fallback?: boolean }).fallback, true);
});

test('1b: text fallback climbs to nearest clickable ancestor, skips giant wrapper, ranks exact first', async () => {
  const body = new FakeNode('body');
  const hugeWrapper = new FakeNode('div', {
    id: 'page',
    style: { cursor: 'pointer' },
    text: '整页背景容器'.repeat(30),
    rect: makeRect(0, 0, 1000, 800),
  });
  const looseDesc = new FakeNode('div', {
    id: 'desc',
    style: { cursor: 'pointer' },
    text: '查看价格设置详细说明文档',
    rect: makeRect(20, 120, 200, 32),
  });
  const stepCard = new FakeNode('div', {
    id: 'step-2',
    style: { cursor: 'pointer' },
    rect: makeRect(20, 40, 120, 40),
  });
  const badge = new FakeNode('span', { text: '2' });
  const label = new FakeNode('span', { text: '价格设置' });
  stepCard.append(badge, label);

  const plainLeaf = new FakeNode('div', {
    id: 'plain',
    text: '价格设置（无 pointer）',
    rect: makeRect(20, 200, 160, 32),
  });
  hugeWrapper.append(looseDesc, stepCard, plainLeaf);
  body.append(hugeWrapper);

  const dom = createDomSandbox({ body });
  const h = createFindClickHarness(dom);

  const found = await h.api.cmdFind({ text: '价格设置' });
  assert.equal(found.fallback, true);
  const matches = found.matches as Array<Record<string, unknown>>;
  assert.equal(matches.length, 3, '不应把 giant wrapper 当命中，且 stepCard 只去重保留一次');
  assert.equal(matches[0].name, '2 价格设置', '精确命中叶子并上溯到最近 cursor:pointer 祖先排第一');
  assert.equal(matches[0].fallbackMatch, 'cursor:pointer');
  assert.equal(matches[2].fallbackMatch, 'self', '祖先超过文本上限时退回自身而不是爬到大容器');
});

test('1b: regular match does not run fallback; role filter / total miss keep suggestFindRows', async () => {
  const body = new FakeNode('body');
  const submit = new FakeNode('button', { id: 'submit', text: '提交订单', rect: makeRect(10, 10, 80, 32) });
  const div = new FakeNode('div', { id: 'step', style: { cursor: 'pointer' }, text: '价格设置' });
  body.append(submit, div);

  const dom = createDomSandbox({ body });
  const h = createFindClickHarness(dom);

  const normal = await h.api.cmdFind({ text: '提交' });
  assert.equal(normal.fallback, undefined);
  assert.equal(h.getFallbackCalls(), 0, '常规命中时不得触发兜底全页扫描');

  const withRole = await h.api.cmdFind({ text: '价格设置', role: 'button' });
  assert.equal(withRole.totalMatched, 0);
  assert.equal(withRole.fallback, undefined);
  assert.equal(h.getFallbackCalls(), 0, '显式带 role 条件时不跑文本兜底');
  assert.equal((withRole.suggestions as Array<unknown>).length, 1, '保留 suggestFindRows 候选');

  const missBoth = await h.api.cmdFind({ text: '提交不存在' });
  assert.equal(missBoth.totalMatched, 0);
  assert.equal(missBoth.fallback, undefined);
  assert.equal(h.getFallbackCalls(), 1);
  assert.deepEqual([...(missBoth.suggestions as Array<unknown>)], []);
});

// ------------------------------------------------------------------ Issue 1(c): coordinate click

test('1c: cmdClick supports x/y, rejects out-of-viewport, covered overlay, and uid+x/y conflict', async () => {
  const body = new FakeNode('body');
  const target = new FakeNode('div', {
    id: 'canvas-btn',
    text: '价格设置',
    rect: makeRect(100, 100, 120, 40),
  });
  const mask = new FakeNode('div', {
    id: 'mask',
    attrs: { class: 'modal-mask' },
    style: { position: 'fixed' },
    rect: makeRect(0, 0, 1000, 800),
  });
  body.append(target);

  let mode: 'clear' | 'covered' | 'file' = 'clear';
  const fileInput = new FakeNode('input', { id: 'up', attrs: { type: 'file', accept: '.png' } });
  const dom = createDomSandbox({
    body,
    viewport: { width: 1000, height: 800 },
    elementAt: () => (mode === 'covered' ? mask : mode === 'file' ? fileInput : target),
    elementsAt: () => (mode === 'covered' ? [mask, target, body] : [target, body]),
  });
  const h = createFindClickHarness(dom);

  const ok = await h.api.cmdClick({ x: 160, y: 120 });
  assert.equal(ok.x, 160);
  assert.equal(ok.y, 120);
  assert.deepEqual(h.mouseEvents, [
    { type: 'mousePressed', x: 160, y: 120, button: 'left', clickCount: 1 },
    { type: 'mouseReleased', x: 160, y: 120, button: 'left', clickCount: 1 },
  ]);

  h.mouseEvents.length = 0;
  await assert.rejects(
    () => h.api.cmdClick({ x: 1000, y: 120 }),
    (err: Error & { extCode?: string }) => {
      assert.equal(err.extCode, 'out_of_viewport');
      assert.match(err.message, /超出当前视口（1000×800/);
      return true;
    },
  );
  await assert.rejects(
    () => h.api.cmdClick({ x: -5, y: 20 }),
    (err: Error & { extCode?: string }) => err.extCode === 'out_of_viewport',
  );
  assert.equal(h.mouseEvents.length, 0, '越界坐标不得派发点击');

  mode = 'covered';
  await assert.rejects(
    () => h.api.cmdClick({ x: 160, y: 120 }),
    (err: Error & { extCode?: string }) => {
      assert.equal(err.extCode, 'covered');
      assert.match(err.message, /<div#mask\.modal-mask>/);
      assert.match(err.message, /挡住/);
      return true;
    },
  );
  assert.equal(h.mouseEvents.length, 0, '被遮罩层挡住不得派发点击');

  mode = 'file';
  const blocked = await h.api.cmdClick({ x: 160, y: 120 });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.blockedReason, 'file_chooser');
  assert.equal(h.mouseEvents.length, 0);

  await assert.rejects(
    () => h.api.cmdClick({ uid: 'e1g1', x: 10, y: 20 }),
    (err: Error & { extCode?: string }) => err.extCode === 'bad_coords',
  );
  await assert.rejects(
    () => h.api.cmdClick({ x: 10 }),
    (err: Error & { extCode?: string }) => err.extCode === 'bad_coords',
  );
});

test('1c: plugin tool & ACP bridge precheck enforce uid XOR (x,y) and keep approval path', async () => {
  const calls: Array<{ tool: string; params: Record<string, unknown> }> = [];
  const services = {
    browserExtCall: async (req: { tool: string; params: Record<string, unknown> }) => {
      calls.push({ tool: req.tool, params: req.params });
      return { ok: true as const, assetId: 'a1', label: 'Chrome', result: { changed: { urlChanged: false, textChanged: true } } };
    },
    evaluateCall: async () => ({ decision: 'allow' as const, capability: 'browser.write' as const, reason: 'test allow' }),
    db: { audit: () => {} },
  } as unknown as PluginServices;

  const plugin = createBrowserExtPlugin(services);
  const click = plugin.tools!.find((t) => t.name === 'browser_click')!;
  const api = { conversationId: 'conv-1' } as never;

  const both = await click.execute({ uid: 'e1g1', x: 10, y: 20 }, api, {} as never);
  assert.equal(both.isError, true);
  assert.match(textOf(both), /二选一/);

  const half = await click.execute({ x: 10 }, api, {} as never);
  assert.equal(half.isError, true);

  const coord = await click.execute({ x: 120, y: 80 }, api, {} as never);
  assert.equal(coord.isError, undefined);
  assert.match(textOf(coord), /已点击坐标 \(120, 80\)/);
  assert.deepEqual(calls[0]?.params, { x: 120, y: 80, tabId: undefined, assetId: undefined });

  const bridgeBoth = await runBrowserBridgeTool(
    { getServices: () => services, options: {} as never },
    { conversationId: 'conv-1', botId: 'b1', agentId: 'a1', turnId: 't1' } as never,
    { id: 'b1' } as never,
    'browser_click',
    { uid: 'e1g1', x: 10, y: 20 },
  );
  assert.equal(bridgeBoth.isError, true);

  const bridgeCoord = await runBrowserBridgeTool(
    { getServices: () => services, options: {} as never },
    { conversationId: 'conv-1', botId: 'b1', agentId: 'a1', turnId: 't1' } as never,
    { id: 'b1' } as never,
    'browser_click',
    { x: 55, y: 66 },
  );
  assert.equal(bridgeCoord.isError, undefined);
  assert.match(bridgeCoord.text, /已点击坐标 \(55, 66\)/);
  assert.equal(calls.length, 2);
});

// ------------------------------------------------------------------ Issue 2: tab grouping fallback & isolation

test('2: grouping unsupported degrades to ungrouped binding, reuses tab, and keeps scope isolation', async () => {
  const stored = new Map<string, unknown>();
  stored.set('pibot:groupId', 777);
  const warnings: string[] = [];
  const tabs = new Map([
    [10, { id: 10, groupId: -1, windowId: 1, url: 'https://incognito.test/', title: 'Incognito', active: true }],
    [11, { id: 11, groupId: -1, windowId: 1, url: 'https://user.test/', title: 'User', active: false }],
  ]);

  const chrome = {
    storage: {
      session: {
        get: async (key: string | string[]) => {
          const out: Record<string, unknown> = {};
          for (const k of Array.isArray(key) ? key : [key]) {
            if (stored.has(k)) out[k] = structuredClone(stored.get(k));
          }
          return out;
        },
        set: async (obj: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(obj)) stored.set(k, structuredClone(v));
        },
        remove: async (key: string | string[]) => {
          for (const k of Array.isArray(key) ? key : [key]) stored.delete(k);
        },
      },
    },
    tabs: {
      get: async (id: number) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}`);
        return { ...t };
      },
      query: async (q: Record<string, unknown>) => {
        if (q.active === true) return [{ ...tabs.get(10)! }];
        if (typeof q.groupId === 'number') return [...tabs.values()].filter((t) => t.groupId === q.groupId);
        return [...tabs.values()];
      },
      group: async () => {
        throw new Error('Grouping is not supported by tabs in this window.');
      },
    },
    tabGroups: {
      get: async () => {
        throw new Error('No group');
      },
      update: async () => {
        throw new Error('Should not update null group');
      },
    },
  };

  const sandbox: Record<string, unknown> = {
    console: { warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')) },
    chrome,
    extError: (code: string, message: string) => Object.assign(new Error(message), { extCode: code }),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${logicSources}
;${stateSource}
;${groupsSource}
;globalThis.__groups = { resolveTargetTab, listScopeTabs, readWorkTabsMap, readScopeGroupsMap };`,
    sandbox,
  );
  const groups = sandbox.__groups as {
    resolveTargetTab: (params: Record<string, unknown>) => Promise<{ id: number; groupId: number }>;
    listScopeTabs: (scope: string, fallback: { id: number } | null) => Promise<Array<{ id: number }>>;
    readWorkTabsMap: () => Promise<Record<string, { tabId: number; groupId: number | null }>>;
    readScopeGroupsMap: () => Promise<Record<string, number | null>>;
  };

  // conv-A 首次 snapshot 无工作页、分组抛错 → 仍成功并记录 groupId: null
  const first = await groups.resolveTargetTab({ scope: 'conv-A', botLabel: 'A' });
  assert.equal(first.id, 10);
  assert.ok(warnings.some((w) => w.includes('Grouping is not supported')));
  const workTabs = await groups.readWorkTabsMap();
  assert.equal(workTabs['conv-A'].tabId, 10);
  assert.equal(workTabs['conv-A'].groupId, null);
  assert.equal((await groups.readScopeGroupsMap())['conv-A'], null);
  assert.equal(stored.get('pibot:groupId'), 777, '无分组降级不得把已有 legacy groupId 覆写成 null');

  // 后续命令直接复用同一工作页
  const second = await groups.resolveTargetTab({ scope: 'conv-A' });
  assert.equal(second.id, 10);

  // conv-A 的快照只列出自己的工作页
  const scopedTabs = await groups.listScopeTabs('conv-A', first);
  assert.deepEqual([...scopedTabs].map((t) => t.id), [10]);

  // 关键隔离：conv-B 不得抢占 conv-A 的无分组工作页（活动页路径 & 显式 tabId 路径）
  await assert.rejects(
    () => groups.resolveTargetTab({ scope: 'conv-B', botLabel: 'B' }),
    (err: Error & { extCode?: string }) => err.extCode === 'tab_not_in_scope',
  );
  await assert.rejects(
    () => groups.resolveTargetTab({ scope: 'conv-B', tabId: 10, botLabel: 'B' }),
    (err: Error & { extCode?: string }) => err.extCode === 'tab_not_in_scope',
  );
  assert.equal((await groups.readWorkTabsMap())['conv-B'], undefined);

  // conv-B 显式接管用户自己的未绑定页 11 仍正常降级可用
  const tabB = await groups.resolveTargetTab({ scope: 'conv-B', tabId: 11, botLabel: 'B' });
  assert.equal(tabB.id, 11);
  assert.equal((await groups.readWorkTabsMap())['conv-B'].tabId, 11);
  assert.equal((await groups.readWorkTabsMap())['conv-B'].groupId, null);
});

// ------------------------------------------------------------------ Issue 3: number / non-selectable input fill

function makeInputHarness(inputType: string, initialValue: string, opts: { throwSelect?: boolean; accept?: (v: string) => boolean } = {}) {
  const events: Array<{ type: string; bubbles: boolean }> = [];
  let storedValue = initialValue;
  let insertTextCalls = 0;

  const el: Record<string, unknown> = {
    tagName: 'INPUT',
    nodeType: 1,
    id: 'field',
    disabled: false,
    readOnly: false,
    parentElement: null,
    shadowRoot: null,
    labels: [],
    getAttribute: (name: string) => (name === 'type' ? inputType : null),
    hasAttribute: (name: string) => name === 'type',
    scrollIntoView: () => {},
    getBoundingClientRect: () => makeRect(10, 10, 160, 32),
    contains: (n: unknown) => n === el,
    focus: () => {},
    setSelectionRange: () => {
      if (opts.throwSelect) throw Object.assign(new Error('Failed to execute setSelectionRange'), { name: 'InvalidStateError' });
    },
    dispatchEvent: (ev: { type: string; bubbles?: boolean }) => {
      events.push({ type: ev.type, bubbles: ev.bubbles === true });
      return true;
    },
    getRootNode: () => dom.document,
  };
  Object.defineProperty(el, 'value', {
    get: () => storedValue,
    set: (v: string) => {
      const s = String(v);
      storedValue = opts.accept ? (opts.accept(s) ? s : '') : s;
    },
  });

  const dom: Record<string, unknown> = {
    document: {
      querySelector: () => el,
      elementFromPoint: () => el,
      getElementById: () => null,
    },
    window: { innerWidth: 1000, innerHeight: 800, frameElement: null },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    Event: class {
      type: string;
      bubbles: boolean;
      constructor(type: string, init?: { bubbles?: boolean }) {
        this.type = type;
        this.bubbles = init?.bubbles === true;
      }
    },
    console,
  };
  (dom.window as Record<string, unknown>).top = dom.window;
  (dom.window as Record<string, unknown>).parent = dom.window;
  dom.globalThis = dom;
  vm.runInNewContext(probeSource, dom);

  const sandbox: Record<string, unknown> = { console, chrome: {} };
  sandbox.extError = (code: string, message: string) => Object.assign(new Error(message), { extCode: code });
  sandbox.resolveTargetTab = async () => ({ id: 1, url: 'https://a.test/form', active: true });
  sandbox.getLocator = async () => ({ cssPath: '#field', frameId: 0 });
  sandbox.locateWithReanchor = async (_tab: unknown, _uid: unknown, locator: unknown) => ({
    locator,
    loc: (dom.pibextLocatePage as (l: unknown) => unknown)(locator),
    re: null,
  });
  sandbox.runInPage = async (_tabId: number, func: (arg: unknown) => unknown, arg: unknown) => func(arg);
  for (const name of ['pibextLocatePage', 'pibextFocusPage', 'pibextScrollIntoViewPage', 'pibextSetValuePage']) {
    sandbox[name] = dom[name];
  }
  sandbox.moveCursorFx = async () => {};
  sandbox.highlightFx = async () => {};
  sandbox.insertText = async (_tabId: number, text: string) => {
    insertTextCalls += 1;
    storedValue = `${storedValue}${text}`;
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${logicSources}
;const L = globalThis.BrowserExtLogic;
;${commandsSource}
;globalThis.__fill = { cmdFill };`,
    sandbox,
  );
  return {
    cmdFill: (sandbox.__fill as { cmdFill: (p: Record<string, unknown>) => Promise<Record<string, unknown>> }).cmdFill,
    getValue: () => storedValue,
    events,
    getInsertTextCalls: () => insertTextCalls,
  };
}

test('3: type=number replaces 100 with 250 (not 100250) and dispatches bubbling input/change', async () => {
  const h = makeInputHarness('number', '100', {
    throwSelect: true,
    accept: (v) => v === '' || /^-?\d+(\.\d+)?$/.test(v),
  });
  const res = await h.cmdFill({ uid: 'e1g1', text: '250' });
  assert.equal(h.getValue(), '250');
  assert.equal(res.valueLength, 3);
  assert.equal(h.getInsertTextCalls(), 0, 'number 不应走 insertText 追加路径');
  assert.deepEqual(h.events, [
    { type: 'input', bubbles: true },
    { type: 'change', bubbles: true },
  ]);

  const bad = makeInputHarness('number', '100', {
    throwSelect: true,
    accept: (v) => v === '' || /^-?\d+(\.\d+)?$/.test(v),
  });
  await assert.rejects(
    () => bad.cmdFill({ uid: 'e1g1', text: 'abc' }),
    (err: Error & { extCode?: string }) => err.extCode === 'fill_mismatch',
  );
  assert.equal(bad.getValue(), '');
});

test('3: setSelectionRange-unsupported email replaces value; badType inputs remain not_settable', async () => {
  const email = makeInputHarness('email', 'old@example.com', { throwSelect: true });
  await email.cmdFill({ uid: 'e1g1', text: 'new@example.com' });
  assert.equal(email.getValue(), 'new@example.com');
  assert.equal(email.getInsertTextCalls(), 0);
  assert.deepEqual(email.events, [
    { type: 'input', bubbles: true },
    { type: 'change', bubbles: true },
  ]);

  for (const badType of ['file', 'range', 'checkbox', 'radio', 'hidden', 'button', 'submit', 'reset', 'image']) {
    const h = makeInputHarness(badType, '');
    await assert.rejects(
      () => h.cmdFill({ uid: 'e1g1', text: 'x' }),
      (err: Error & { extCode?: string }) => err.extCode === 'not_settable',
      `type=${badType} 必须保持不可填`,
    );
  }
});

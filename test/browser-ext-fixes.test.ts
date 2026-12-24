import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { createBrowserExtPlugin } from '../src/plugins/browser-ext.js';
import {
  formatActResult,
  formatChangeSummary,
  formatCloseResult,
  formatFindResult,
  formatSnapshot,
} from '../src/plugins/browser-ext-format.js';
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
      ...(el.style.pointerEvents !== undefined ? { pointerEvents: el.style.pointerEvents } : {}),
      ...(el.style.clip !== undefined ? { clip: el.style.clip } : {}),
      ...(el.style.clipPath !== undefined ? { clipPath: el.style.clipPath } : {}),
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
    scopeOf: (p: Record<string, unknown>) => (p && typeof p.scope === 'string' && p.scope ? p.scope : 'default'),
    listScopeTabs: async (_s: string, t: Record<string, unknown>) => [t],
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
;globalThis.__api = { cmdFind, cmdClick, cmdSnapshot };`,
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
      cmdSnapshot: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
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
  const events: Array<{ type: string; bubbles: boolean; composed: boolean }> = [];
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
    dispatchEvent: (ev: { type: string; bubbles?: boolean; composed?: boolean }) => {
      events.push({ type: ev.type, bubbles: ev.bubbles === true, composed: ev.composed === true });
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
      composed: boolean;
      constructor(type: string, init?: { bubbles?: boolean; composed?: boolean }) {
        this.type = type;
        this.bubbles = init?.bubbles === true;
        this.composed = init?.composed === true;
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
    { type: 'input', bubbles: true, composed: true },
    { type: 'change', bubbles: true, composed: true },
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
    { type: 'input', bubbles: true, composed: true },
    { type: 'change', bubbles: true, composed: true },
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

// ------------------------------------------------------------------ Review fixes: P1-6, P1-7, P2-1, P2-2, P2-4..P2-8, approval coords

test('P1-6: pibextSetValuePage uses native prototype setter so React _valueTracker fires onChange, and sets composed:true', () => {
  const reactChanges: string[] = [];
  const events: Array<{ type: string; bubbles: boolean; composed: boolean }> = [];
  let internalValue = '100';
  let trackerValue = '100';
  let nativeSetterCalls = 0;
  let instanceSetterCalls = 0;

  class FakeHTMLInputElement {}
  Object.defineProperty(FakeHTMLInputElement.prototype, 'value', {
    configurable: true,
    get() {
      return internalValue;
    },
    set(v: string) {
      nativeSetterCalls += 1;
      internalValue = String(v);
    },
  });

  const el = Object.create(FakeHTMLInputElement.prototype) as Record<string, unknown>;
  Object.assign(el, {
    nodeType: 1,
    tagName: 'INPUT',
    hasAttribute: () => false,
    getAttribute: () => null,
    focus: () => {},
    dispatchEvent: (ev: { type: string; bubbles?: boolean; composed?: boolean }) => {
      events.push({ type: ev.type, bubbles: ev.bubbles === true, composed: ev.composed === true });
      if (ev.type === 'input' && trackerValue !== internalValue) {
        trackerValue = internalValue;
        reactChanges.push(internalValue);
      }
      return true;
    },
  });
  // React 16+ 在实例上覆写 value setter 同步更新 _valueTracker。
  Object.defineProperty(el, 'value', {
    configurable: true,
    get: () => internalValue,
    set: (v: string) => {
      instanceSetterCalls += 1;
      internalValue = String(v);
      trackerValue = internalValue;
    },
  });

  const win: Record<string, unknown> = { HTMLInputElement: FakeHTMLInputElement };
  const doc = { querySelector: () => el, defaultView: win };
  el.ownerDocument = doc;
  const dom: Record<string, unknown> = {
    document: doc,
    window: win,
    HTMLInputElement: FakeHTMLInputElement,
    Event: class {
      type: string;
      bubbles: boolean;
      composed: boolean;
      constructor(type: string, init?: { bubbles?: boolean; composed?: boolean }) {
        this.type = type;
        this.bubbles = init?.bubbles === true;
        this.composed = init?.composed === true;
      }
    },
  };
  vm.runInNewContext(probeSource, dom);
  const res = (dom.pibextSetValuePage as (a: unknown) => Record<string, unknown>)({ cssPath: '#qty', value: '250' });
  assert.equal(res.found, true);
  assert.equal(res.applied, true);
  assert.equal(internalValue, '250');
  assert.equal(nativeSetterCalls, 1, '必须调用原型 setter 绕过 React 实例 wrapper');
  assert.equal(instanceSetterCalls, 0, '不得直接调 el.value 触发 React _valueTracker 同步');
  assert.deepEqual(reactChanges, ['250'], 'React 应检测到旧值 100 → 新值 250 并触发 onChange');
  assert.deepEqual(events, [
    { type: 'input', bubbles: true, composed: true },
    { type: 'change', bubbles: true, composed: true },
  ]);
});

test('P2-7: cmdFill rejects invalid number validity (min/max/step/badInput) and vanished setValue target', async () => {
  const makeValidityHarness = (opts: {
    validity?: Record<string, boolean>;
    validationMessage?: string;
    attrs?: Record<string, string>;
    setReturn?: Record<string, unknown> | null;
  }) => {
    let storedValue = '100';
    const attrs: Record<string, string> = { type: 'number', ...opts.attrs };
    const el: Record<string, unknown> = {
      tagName: 'INPUT',
      nodeType: 1,
      id: 'field',
      disabled: false,
      readOnly: false,
      parentElement: null,
      shadowRoot: null,
      labels: [],
      validationMessage: opts.validationMessage ?? '',
      ...(opts.validity ? { validity: opts.validity } : {}),
      getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
      hasAttribute: (name: string) => name in attrs,
      scrollIntoView: () => {},
      getBoundingClientRect: () => makeRect(10, 10, 160, 32),
      contains: (n: unknown) => n === el,
      focus: () => {},
      setSelectionRange: () => {
        throw Object.assign(new Error('InvalidStateError'), { name: 'InvalidStateError' });
      },
      dispatchEvent: () => true,
    };
    Object.defineProperty(el, 'value', {
      get: () => storedValue,
      set: (v: string) => {
        storedValue = String(v);
      },
    });
    const dom: Record<string, unknown> = {
      document: { querySelector: () => el, elementFromPoint: () => el, getElementById: () => null },
      window: { innerWidth: 1000, innerHeight: 800, frameElement: null },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      Event: class {
        type: string;
        constructor(type: string) {
          this.type = type;
        }
      },
      console,
    };
    (dom.window as Record<string, unknown>).top = dom.window;
    (dom.window as Record<string, unknown>).parent = dom.window;
    el.getRootNode = () => dom.document;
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
    sandbox.runInPage = async (_tabId: number, func: (arg: unknown) => unknown, arg: unknown) => {
      if (opts.setReturn !== undefined && func === dom.pibextSetValuePage) return opts.setReturn;
      return func(arg);
    };
    for (const name of ['pibextLocatePage', 'pibextFocusPage', 'pibextScrollIntoViewPage', 'pibextSetValuePage']) {
      sandbox[name] = dom[name];
    }
    sandbox.moveCursorFx = async () => {};
    sandbox.highlightFx = async () => {};
    sandbox.insertText = async () => {};
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(
      `${logicSources}\n;const L = globalThis.BrowserExtLogic;\n;${commandsSource}\n;globalThis.__fill = { cmdFill };`,
      sandbox,
    );
    return (sandbox.__fill as { cmdFill: (p: Record<string, unknown>) => Promise<Record<string, unknown>> }).cmdFill;
  };

  const overflow = makeValidityHarness({
    attrs: { min: '0', max: '100', step: '5' },
    validity: { valid: false, rangeOverflow: true, rangeUnderflow: false, stepMismatch: false, badInput: false },
    validationMessage: 'Value must be less than or equal to 100.',
  });
  await assert.rejects(
    () => overflow({ uid: 'e1g1', text: '250' }),
    (err: Error & { extCode?: string }) => {
      assert.equal(err.extCode, 'fill_mismatch');
      assert.match(err.message, /超过最大值 100/);
      return true;
    },
  );

  const badStep = makeValidityHarness({
    attrs: { min: '0', max: '100', step: '5' },
    validity: { valid: false, rangeOverflow: false, rangeUnderflow: false, stepMismatch: true, badInput: false },
  });
  await assert.rejects(
    () => badStep({ uid: 'e1g1', text: '12' }),
    (err: Error & { extCode?: string }) => {
      assert.equal(err.extCode, 'fill_mismatch');
      assert.match(err.message, /不符合步长 5/);
      return true;
    },
  );

  const vanished = makeValidityHarness({ setReturn: { found: false } });
  await assert.rejects(
    () => vanished({ uid: 'e1g1', text: '50' }),
    (err: Error & { extCode?: string }) => err.extCode === 'stale_uid',
  );

  const setFailed = makeValidityHarness({ setReturn: { found: true, applied: false, error: 'boom' } });
  await assert.rejects(
    () => setFailed({ uid: 'e1g1', text: '50' }),
    (err: Error & { extCode?: string }) => err.extCode === 'fill_mismatch',
  );
});

test('P1-7 + P2-5 + P2-6: ungrouped close succeeds, rejects user/other tabs, stale group record frees dragged tab, fallback keeps alive group', async () => {
  const stored = new Map<string, unknown>();
  const tabs = new Map([
    [10, { id: 10, groupId: -1, windowId: 2, url: 'https://incog.test/', title: 'Incog', active: true }],
    [11, { id: 11, groupId: -1, windowId: 2, url: 'https://user.test/', title: 'User', active: false }],
    [20, { id: 20, groupId: -1, windowId: 1, url: 'https://dragged.test/', title: 'Dragged', active: false }],
    [30, { id: 30, groupId: 9, windowId: 1, url: 'https://other.test/', title: 'OtherGroup', active: false }],
  ]);
  const removed: number[] = [];
  const aliveGroups = new Map([
    [7, { id: 7, windowId: 1 }],
    [9, { id: 9, windowId: 1 }],
  ]);

  stored.set('pibot:scopeGroups', { 'conv-A': 7, 'conv-C': 9 });
  stored.set('pibot:workTabs', { 'conv-A': { tabId: 20, groupId: 7 }, 'conv-C': { tabId: 30, groupId: 9 } });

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
      remove: async (id: number) => {
        removed.push(id);
        tabs.delete(id);
      },
    },
    tabGroups: {
      get: async (id: number) => {
        const g = aliveGroups.get(id);
        if (!g) throw new Error('No group');
        return { ...g };
      },
      update: async () => {
        throw new Error('Should not update null group');
      },
    },
  };

  const sandbox: Record<string, unknown> = { console: { warn: () => {} }, chrome, currentTask: null };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${logicSources}\n;${stateSource}\n;${groupsSource}\n;${runtimeSource}\n;${commandsSource}\n;globalThis.__api = { resolveTargetTab, cmdClose, readWorkTabsMap, readScopeGroupsMap, scopeKeyOwningGroup, scopeKeyOwningTabId };`,
    sandbox,
  );
  const api = sandbox.__api as {
    resolveTargetTab: (p: Record<string, unknown>) => Promise<{ id: number }>;
    cmdClose: (p: Record<string, unknown>) => Promise<Record<string, unknown>>;
    readWorkTabsMap: () => Promise<Record<string, { tabId: number; groupId: number | null }>>;
    readScopeGroupsMap: () => Promise<Record<string, number | null>>;
    scopeKeyOwningGroup: (g: number) => Promise<string | null>;
    scopeKeyOwningTabId: (t: number) => Promise<string | null>;
  };

  // P2-5: conv-A 的旧记录带真实 groupId=7，但 tab 20 已被拖出分组（groupId=-1）→ conv-B 仍可接管自由页 20。
  assert.equal(await api.scopeKeyOwningTabId(20), null);
  const taken = await api.resolveTargetTab({ scope: 'conv-B', tabId: 20, botLabel: 'B' });
  assert.equal(taken.id, 20);

  // P2-6: conv-A 在不支持分组的窗口 2 降级绑定 tab 10 时，不得抹掉仍存活的分组 7。
  const incog = await api.resolveTargetTab({ scope: 'conv-A', tabId: 10, botLabel: 'A' });
  assert.equal(incog.id, 10);
  assert.equal((await api.readWorkTabsMap())['conv-A'].tabId, 10);
  assert.equal((await api.readWorkTabsMap())['conv-A'].groupId, null);
  assert.equal((await api.readScopeGroupsMap())['conv-A'], 7, '存活的旧分组映射必须保留');
  assert.equal(await api.scopeKeyOwningGroup(7), 'conv-A');

  // P1-7: 拒绝关闭真实用户页 11、他对话无分组页 20、他对话分组页 30，且不误清 conv-A 绑定。
  for (const badId of [11, 20, 30]) {
    await assert.rejects(
      () => api.cmdClose({ scope: 'conv-A', tabId: badId }),
      (err: Error & { extCode?: string }) => err.extCode === 'tab_not_in_scope',
    );
  }
  assert.equal((await api.readWorkTabsMap())['conv-A'].tabId, 10, '拒绝他页不得误清自身绑定');
  assert.deepEqual(removed, []);

  // P1-7: 关闭 conv-A 自己的无分组降级工作页（即使 scopeGroups 里还保留了旧存活分组 7）成功并解绑。
  const closed = await api.cmdClose({ scope: 'conv-A' });
  assert.equal(closed.closed, true);
  assert.equal(closed.tabId, 10);
  assert.equal(closed.unbound, true);
  assert.deepEqual(removed, [10]);
  assert.equal((await api.readWorkTabsMap())['conv-A'], undefined);
});

test('P2-1 + P2-2: text fallback restricts ancestor roles, prefers natural button, and hides opacity:0 / sr-only / pointer-events:none / clipped', () => {
  const body = new FakeNode('body');

  const rowWithSpan = new FakeNode('div', { id: 'plain-row', attrs: { role: 'row' }, rect: makeRect(10, 10, 300, 40) });
  const rowText = new FakeNode('span', { id: 'row-label', text: '目标项A', rect: makeRect(20, 15, 80, 20) });
  rowWithSpan.append(rowText);

  const dialogWrap = new FakeNode('div', { id: 'dlg', attrs: { role: 'dialog' }, rect: makeRect(10, 60, 300, 40) });
  const dlgBtn = new FakeNode('button', { id: 'dlg-btn', rect: makeRect(20, 65, 80, 24) });
  const dlgSpan = new FakeNode('span', { text: '目标项B', rect: makeRect(24, 68, 60, 18) });
  dlgBtn.append(dlgSpan);
  dialogWrap.append(dlgBtn);

  const roleBtnWrap = new FakeNode('div', { id: 'role-btn', attrs: { role: 'button' }, rect: makeRect(10, 110, 120, 32) });
  const roleBtnSpan = new FakeNode('span', { text: '目标项C', rect: makeRect(14, 114, 80, 20) });
  roleBtnWrap.append(roleBtnSpan);

  const hiddenOpacityParent = new FakeNode('div', { style: { opacity: '0' }, rect: makeRect(10, 160, 200, 30) });
  hiddenOpacityParent.append(new FakeNode('div', { id: 'hid-op', style: { cursor: 'pointer' }, text: '目标项D', rect: makeRect(10, 160, 120, 24) }));

  const srOnly = new FakeNode('span', { id: 'hid-sr', text: '目标项E', rect: makeRect(0, 0, 1, 1) });
  const peNone = new FakeNode('div', { id: 'hid-pe', style: { pointerEvents: 'none', cursor: 'pointer' }, text: '目标项F', rect: makeRect(10, 200, 120, 24) });
  const clipped = new FakeNode('div', { id: 'hid-clip', style: { clip: 'rect(0px, 0px, 0px, 0px)' }, text: '目标项G', rect: makeRect(10, 230, 120, 24) });
  const peParent = new FakeNode('div', { style: { pointerEvents: 'none' }, rect: makeRect(10, 260, 120, 24) });
  peParent.append(new FakeNode('span', { id: 'hid-pe-child', text: '目标项H', rect: makeRect(10, 260, 100, 20) }));

  body.append(rowWithSpan, dialogWrap, roleBtnWrap, hiddenOpacityParent, srOnly, peNone, clipped, peParent);
  const dom = createDomSandbox({ body });
  const fb = dom.pibextFindTextFallbackPage as (o: unknown) => { elements: Array<Record<string, unknown>> };
  const res = fb({ text: '目标项', maxElements: 50 });

  const byId = new Map(res.elements.map((e) => [String(e.domId), e]));
  assert.ok(byId.has('row-label'), '容器 role=row 不得被当作可点击祖先吞掉子元素');
  assert.equal(byId.get('row-label')?.fallbackMatch, 'self');
  assert.equal(byId.has('plain-row'), false);

  assert.ok(byId.has('dlg-btn'), '应停在自然 <button> 上而不是 role=dialog 容器');
  assert.equal(byId.get('dlg-btn')?.fallbackMatch, 'tag:button');
  assert.equal(byId.has('dlg'), false);

  assert.ok(byId.has('role-btn'), '可交互 role=button 应命中并标注 role:button');
  assert.equal(byId.get('role-btn')?.fallbackMatch, 'role:button');

  for (const hiddenId of ['hid-op', 'hid-sr', 'hid-pe', 'hid-clip', 'hid-pe-child']) {
    assert.equal(byId.has(hiddenId), false, `隐藏节点 ${hiddenId} 不得被兜底返回`);
  }
});

test('P2-4: cmdFind propagates fallbackTruncated and fallbackTotalElements, and formatFindResult reports truncation', async () => {
  const body = new FakeNode('body');
  for (let i = 0; i < 60; i += 1) {
    body.append(
      new FakeNode('div', {
        id: `item-${i}`,
        style: { cursor: 'pointer' },
        text: `条目-${i}`,
        rect: makeRect(10, i * 20, 120, 18),
      }),
    );
  }
  const dom = createDomSandbox({ body });
  const h = createFindClickHarness(dom);
  const found = await h.api.cmdFind({ text: '条目-' });
  assert.equal(found.fallback, true);
  assert.equal(found.totalMatched, 50);
  assert.equal(found.fallbackTruncated, true);
  assert.equal(found.fallbackTotalElements, 60);

  const formatted = formatFindResult(found);
  const txt = textOf(formatted);
  assert.match(txt, /共约 60 个候选/);
  assert.match(txt, /兜底扫描已达上限或超时截断/);
  assert.equal((formatted.details as { fallbackTruncated?: boolean }).fallbackTruncated, true);
  assert.equal((formatted.details as { fallbackTotalElements?: number }).fallbackTotalElements, 60);

  const emptyTrunc = formatFindResult({
    url: 'https://example.test/',
    matches: [],
    totalMatched: 0,
    scanned: 0,
    suggestions: [],
    fallbackTruncated: true,
  });
  assert.match(textOf(emptyTrunc), /文本兜底扫描已达上限或超时截断/);
});

test('P2-8: browser_screenshot reports CSS viewport and DPR with coordinate conversion hint', async () => {
  const services = {
    browserExtCall: async () => ({
      ok: true as const,
      assetId: 'a1',
      label: 'Chrome',
      result: {
        data: 'AAAA',
        mimeType: 'image/png',
        fullPage: false,
        width: 1600,
        height: 1000,
        viewportWidth: 800,
        viewportHeight: 500,
        devicePixelRatio: 2,
      },
    }),
    evaluateCall: async () => ({ decision: 'allow' as const, reason: 'allow' }),
    db: { audit: () => {} },
  } as unknown as PluginServices;

  const plugin = createBrowserExtPlugin(services);
  const shot = plugin.tools!.find((t) => t.name === 'browser_screenshot')!;
  const res = await shot.execute({}, { conversationId: 'conv-shot' } as never, {} as never);
  const txt = textOf(res);
  assert.match(txt, /1600×1000 px/);
  assert.match(txt, /CSS 视口 800×500 px/);
  assert.match(txt, /DPR=2/);
  assert.match(txt, /CSS 视口坐标/);
  const details = res.details as { viewportWidth?: number; viewportHeight?: number; devicePixelRatio?: number };
  assert.equal(details.viewportWidth, 800);
  assert.equal(details.viewportHeight, 500);
  assert.equal(details.devicePixelRatio, 2);
});

test('P2/Suggestion: browser_click coordinate approval reason includes (x, y)', async () => {
  const { createApprovals } = await import('../src/runtime/approvals.js');
  const approvals = createApprovals({
    db: {},
    events: { publish: () => {} },
    store: {},
    whoIs: async () => {
      throw new Error('capabilityOf 不应调用 whoIs');
    },
  } as never);
  const cap = approvals.capabilityOf('browser_click', { x: 120, y: 80 }, process.cwd(), process.cwd(), []);
  assert.equal(cap.capability, 'extension.tool.write');
  assert.match(cap.reason, /坐标 \(120, 80\)/);
});

test('P2-3: 文本兜底 find 追加 uid 不推进 generation，先前快照 uid 仍保持有效', async () => {
  const body = new FakeNode('body');
  const submit = new FakeNode('button', { id: 'submit', text: '提交', rect: makeRect(20, 200, 80, 32) });
  const step = new FakeNode('div', {
    id: 'step-price',
    attrs: { class: 'step-item' },
    style: { cursor: 'pointer' },
    text: '高级展开',
    rect: makeRect(240, 40, 120, 40),
  });
  body.append(submit, step);

  const dom = createDomSandbox({ body, elementAt: (_x, y) => (y >= 200 ? submit : step) });
  const h = createFindClickHarness(dom);

  const initial = await h.api.cmdFind({ text: '提交' });
  const firstGen = initial.generation;
  const origUid = (initial.matches as Array<{ uid: string }>)[0]!.uid;

  const found = await h.api.cmdFind({ text: '高级展开' });
  assert.equal(found.fallback, true);
  assert.equal(found.generation, firstGen, '兜底 find 不应推进快照 generation');

  const fbUid = (found.matches as Array<{ uid: string }>)[0]!.uid;
  assert.notEqual(fbUid, origUid);
  const clickOrig = await h.api.cmdClick({ uid: origUid });
  assert.equal(clickOrig.uid, origUid, '原先快照 uid 在兜底 find 后仍应有效且可点击');
  const clickFb = await h.api.cmdClick({ uid: fbUid });
  assert.equal(clickFb.uid, fbUid, '兜底 find 返回的新 uid 应可点击');
  assert.equal(h.mouseEvents.length, 4);
});

test('R2 P1-1: 连续两次兜底 browser_find 与兜底后 browser_snapshot 不覆写/劫持同代 UID', async () => {
  const body = new FakeNode('body');
  const submit = new FakeNode('button', { id: 'submit', text: '提交', rect: makeRect(20, 200, 80, 32) });
  const stepA = new FakeNode('div', {
    id: 'step-a',
    style: { cursor: 'pointer' },
    text: '高级展开',
    rect: makeRect(240, 40, 120, 40),
  });
  const stepB = new FakeNode('div', {
    id: 'step-b',
    style: { cursor: 'pointer' },
    text: '次级操作',
    rect: makeRect(240, 120, 120, 40),
  });
  body.append(submit, stepA, stepB);

  const dom = createDomSandbox({
    body,
    elementAt: (_x, y) => (y >= 180 ? submit : y >= 100 ? stepB : stepA),
  });
  const h = createFindClickHarness(dom);

  const initial = await h.api.cmdFind({ text: '提交' });
  const gen = initial.generation;
  const origUid = (initial.matches as Array<{ uid: string }>)[0]!.uid;

  const fb1 = await h.api.cmdFind({ text: '高级展开' });
  assert.equal(fb1.fallback, true);
  assert.equal(fb1.generation, gen);
  const fbUid1 = (fb1.matches as Array<{ uid: string }>)[0]!.uid;
  assert.match(fbUid1, /^e\d+g\d+$/);
  assert.notEqual(fbUid1, origUid);

  const fb2 = await h.api.cmdFind({ text: '次级操作' });
  assert.equal(fb2.fallback, true);
  assert.equal(fb2.generation, gen);
  const fbUid2 = (fb2.matches as Array<{ uid: string }>)[0]!.uid;
  assert.match(fbUid2, /^e\d+g\d+$/);
  assert.notEqual(fbUid2, fbUid1, '第二次兜底不得覆写第一次兜底 UID');
  assert.notEqual(fbUid2, origUid);

  // 重复查同一兜底元素应复用既有兜底 UID
  const fb1Again = await h.api.cmdFind({ text: '高级展开' });
  assert.equal((fb1Again.matches as Array<{ uid: string }>)[0]!.uid, fbUid1);

  // 兜底后常规 snapshot：世代不变、列表仅含常规元素，但先前两个兜底 UID 仍指向原元素
  const snap = await h.api.cmdSnapshot({});
  assert.equal(snap.generation, gen);
  const snapUids = Array.from(snap.elements as Array<{ uid: string }>, (e) => e.uid);
  assert.deepEqual(snapUids, [origUid]);

  await h.api.cmdClick({ uid: fbUid1 });
  await h.api.cmdClick({ uid: fbUid2 });
  await h.api.cmdClick({ uid: origUid });
  assert.equal(h.mouseEvents.length, 6);
  // 校验点击坐标确实落在各自元素中心：stepA(y=60), stepB(y=140), submit(y=216)
  assert.equal(h.mouseEvents[0]!.y, 60);
  assert.equal(h.mouseEvents[2]!.y, 140);
  assert.equal(h.mouseEvents[4]!.y, 216);
});

test('R2 P3-12: cmdFind 去重后同步更新 fallbackTotalElements 且 0 命中不落盘兜底 UID', async () => {
  const body = new FakeNode('body');
  const submit = new FakeNode('button', { id: 'submit', text: '提交', rect: makeRect(20, 200, 80, 32) });
  body.append(submit);
  const dom = createDomSandbox({ body });
  // 模拟兜底扫描返回 1 个重复常规元素 + 2 个不匹配关键词的无关元素
  dom.pibextFindTextFallbackPage = () => ({
    elements: [
      { tag: 'button', domId: 'submit', text: '提交', segments: [{ tag: 'button', id: 'submit' }], locatorPath: 'button#submit', via: 'text-fallback' },
      { tag: 'div', domId: 'noise-1', text: '无关文本', segments: [{ tag: 'div', id: 'noise-1' }], locatorPath: 'div#noise-1', via: 'text-fallback' },
    ],
    totalElements: 2,
    truncated: false,
  });
  const h = createFindClickHarness(dom);
  const res = await h.api.cmdFind({ text: '不存在关键词' });
  assert.equal(res.totalMatched, 0);
  assert.equal(res.fallback, undefined);
  const uidRec = h.stored.get('pibot:uidmap:1') as { uids: Record<string, unknown>; fallbackUids?: Record<string, unknown> };
  assert.deepEqual(Object.keys(uidRec.uids), ['e1g1'], '0 命中时不得写入多余兜底 UID');
  assert.equal(uidRec.fallbackUids, undefined);

  // 模拟去重 1 条 + 命中 1 条 + 截断总计 5 条 -> fallbackTotalElements 应从 5 扣减为 4
  const dom2 = createDomSandbox({ body });
  dom2.pibextFindTextFallbackPage = () => ({
    elements: [
      { tag: 'button', domId: 'submit', text: '提交', segments: [{ tag: 'button', id: 'submit' }], locatorPath: 'button#submit', via: 'text-fallback' },
      { tag: 'div', domId: 'hit-1', text: '目标项', segments: [{ tag: 'div', id: 'hit-1' }], locatorPath: 'div#hit-1', via: 'text-fallback' },
    ],
    totalElements: 5,
    truncated: true,
  });
  const h2 = createFindClickHarness(dom2);
  const res2 = await h2.api.cmdFind({ text: '目标项' });
  assert.equal(res2.fallback, true);
  assert.equal(res2.totalMatched, 1);
  assert.equal(res2.fallbackTotalElements, 4, '去重 1 个重复项后应从 totalElements 扣减 1');
});

test('R2 P1-2 + P2-9: 无分组降级页拖入分组解绑、listScopeTabs 不列旧存活组、takeover_active 降级带警告', async () => {
  const stored = new Map<string, unknown>();
  const tabs = new Map<number, { id: number; windowId: number; groupId: number; active: boolean; url: string; title: string }>([
    [10, { id: 10, windowId: 2, groupId: -1, active: true, url: 'https://incog.test/', title: 'Incog' }],
    [30, { id: 30, windowId: 1, groupId: 7, active: false, url: 'https://group7.test/', title: 'Group7' }],
  ]);
  const aliveGroups = new Map<number, { id: number; windowId: number }>([[7, { id: 7, windowId: 1 }]]);
  stored.set('pibot:scopeGroups', { 'conv-A': 7 });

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
      remove: async (id: number) => {
        tabs.delete(id);
      },
    },
    tabGroups: {
      get: async (id: number) => {
        const g = aliveGroups.get(id);
        if (!g) throw new Error('No group');
        return { ...g };
      },
      update: async () => {},
    },
  };
  const sandbox: Record<string, unknown> = { console: { warn: () => {} }, chrome, currentTask: null };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${logicSources}\n;${stateSource}\n;${groupsSource}\n;${runtimeSource}\n;${commandsSource}\n;globalThis.__api = { resolveTargetTab, getValidWorkTab, listScopeTabs, cmdClose, readWorkTabsMap };`,
    sandbox,
  );
  const api = sandbox.__api as {
    resolveTargetTab: (p: Record<string, unknown>) => Promise<Record<string, unknown>>;
    getValidWorkTab: (s: string) => Promise<Record<string, unknown> | null>;
    listScopeTabs: (s: string, f?: Record<string, unknown>) => Promise<Array<{ id: number }>>;
    cmdClose: (p: Record<string, unknown>) => Promise<Record<string, unknown>>;
    readWorkTabsMap: () => Promise<Record<string, { tabId: number; groupId: number | null; takeoverUngrouped?: boolean }>>;
  };

  // takeover_active 降级绑定：带警告字段
  const taken = await api.resolveTargetTab({ scope: 'conv-A', botLabel: 'A' });
  assert.equal(taken.id, 10);
  assert.equal(taken.ungroupedTakeover, true);
  assert.match(String(taken.takeoverWarning || ''), /当前窗口不支持分组，已无分组接管活动页，关闭前请确认/);

  // listScopeTabs 不得拿旧存活组 7 去列出 tab 30
  const scopedTabs = await api.listScopeTabs('conv-A', { id: 10, groupId: -1 });
  assert.deepEqual(Array.from(scopedTabs, (t) => t.id), [10]);

  // cmdClose 降级接管页回执带警告
  const closed = await api.cmdClose({ scope: 'conv-A' });
  assert.equal(closed.closed, true);
  assert.equal(closed.ungroupedTakeover, true);
  assert.match(String(closed.warning || ''), /关闭前请确认/);
  assert.match(textOf(formatCloseResult(closed)), /关闭前请确认/);

  // 重新建立无分组降级绑定，模拟用户把 tab 10 拖入分组 9 → getValidWorkTab 解绑并返回 null
  tabs.set(10, { id: 10, windowId: 2, groupId: 9, active: true, url: 'https://incog.test/', title: 'Incog' });
  stored.set('pibot:workTabs', { 'conv-A': { tabId: 10, groupId: null } });
  const afterDrag = await api.getValidWorkTab('conv-A');
  assert.equal(afterDrag, null, '无分组降级页被拖入分组后必须解绑');
  assert.equal((await api.readWorkTabsMap())['conv-A'], undefined);
});

test('R2 P2-3 + P2-4 + P3-11: 0x0 视口拒点且不抢焦点；fixed iframe 不误判遮挡且回显 hit/iframe；ERROR_CLASS_LABELS 注册新错误码', async () => {
  const body = new FakeNode('body');
  const iframe = new FakeNode('iframe', {
    id: 'pay',
    style: { position: 'fixed' },
    rect: makeRect(0, 0, 1000, 800),
  });
  const under = new FakeNode('div', { id: 'bg', text: '底层', rect: makeRect(0, 0, 1000, 800) });
  body.append(under, iframe);

  // 0x0 视口拒点且不激活后台标签页
  let tabActivated = 0;
  const zeroDom = createDomSandbox({ body, viewport: { width: 0, height: 0 }, elementAt: () => iframe });
  const zeroH = createFindClickHarness(zeroDom);
  const zeroChrome = (zeroH as unknown as { api: unknown });
  assert.ok(zeroChrome);
  {
    const sandbox: Record<string, unknown> = {
      console,
      chrome: {
        storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
        tabs: { update: async () => { tabActivated += 1; return {}; } },
      },
      currentTask: null,
      extError: (code: string, message: string) => Object.assign(new Error(message), { extCode: code }),
      resolveTargetTab: async () => ({ id: 1, url: 'https://a.test/', active: false }),
      throwIfCancelled: () => {},
      sleepCancellable: async () => {},
      moveCursorFx: async () => {},
      highlightFx: async () => {},
      armFileChooserGuardForTab: async () => [],
      disarmFileChooserGuardForTab: async () => ({ intercepted: false }),
      pibextProbePointPage: zeroDom.pibextProbePointPage,
      pibextSummaryPage: () => ({ url: 'https://a.test/', snippet: '', textLength: 0 }),
      pibextCursorCleanupPage: () => null,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(`${logicSources}\n;${stateSource}\n;${runtimeSource}\n;${commandsSource}\n;globalThis.__api = { cmdClick };`, sandbox);
    sandbox.runInPage = async (_t: number, fn: (a: unknown) => unknown, arg: unknown) => fn(arg);
    await assert.rejects(
      () => (sandbox.__api as { cmdClick: (p: Record<string, unknown>) => Promise<unknown> }).cmdClick({ x: 0, y: 0 }),
      (err: Error & { extCode?: string }) => err.extCode === 'out_of_viewport',
    );
    assert.equal(tabActivated, 0, '越界检查失败前不得激活后台标签页');
  }

  // fixed 全屏 iframe 不误判为遮挡物，且回执标注命中 iframe
  const dom = createDomSandbox({
    body,
    viewport: { width: 1000, height: 800 },
    elementAt: () => iframe,
    elementsAt: () => [iframe, under, body],
  });
  const h = createFindClickHarness(dom);
  const clicked = await h.api.cmdClick({ x: 100, y: 100 });
  assert.equal(clicked.hit, '<iframe#pay>');
  assert.equal(clicked.hitIframe, true);
  const clickTxt = textOf(formatChangeSummary('已点击坐标 (100, 100)', clicked));
  assert.match(clickTxt, /iframe#pay/);
  assert.match(clickTxt, /未探测内部遮挡或文件选择口/);

  // ERROR_CLASS_LABELS 注册 bad_coords / out_of_viewport
  const badCoordsTxt = textOf(
    formatActResult({ planned: 1, completed: 0, failed: { index: 1, action: 'click', errorClass: 'bad_coords' }, steps: [{ index: 1, action: 'click', ok: false, errorClass: 'bad_coords' }] }),
  );
  assert.match(badCoordsTxt, /坐标参数无效/);
  const oovTxt = textOf(
    formatActResult({ planned: 1, completed: 0, failed: { index: 1, action: 'click', errorClass: 'out_of_viewport' }, steps: [{ index: 1, action: 'click', ok: false, errorClass: 'out_of_viewport' }] }),
  );
  assert.match(oovTxt, /坐标超出视口/);

  // formatSnapshot / formatFindResult 回显 warning
  assert.match(textOf(formatSnapshot({ url: 'https://a.test/', elements: [], warning: '无分组接管警告' })), /警告：无分组接管警告/);
  assert.match(textOf(formatFindResult({ url: 'https://a.test/', matches: [], totalMatched: 0, warning: '无分组接管警告' })), /警告：无分组接管警告/);
});

test('R2 P2-5 + P3-13: 数字开头 ID 转义、隐藏文本不误命中、walk 时间盒生效、setValue 二次校验', () => {
  const body = new FakeNode('body');
  const digitNode = new FakeNode('div', {
    id: '123item',
    style: { cursor: 'pointer' },
    text: '数字ID按钮',
    rect: makeRect(10, 10, 100, 32),
  });
  // 模拟 display:none 子元素：真实浏览器 innerText 为空串而 textContent 含隐藏文本
  const hiddenOnly = new FakeNode('div', {
    id: 'hidden-parent',
    style: { cursor: 'pointer' },
    rect: makeRect(10, 60, 100, 32),
  });
  Object.defineProperty(hiddenOnly, 'innerText', { get: () => '' });
  Object.defineProperty(hiddenOnly, 'textContent', { get: () => '秘密隐藏文字' });
  body.append(digitNode, hiddenOnly);

  const dom = createDomSandbox({ body });
  const findFn = dom.pibextFindTextFallbackPage as (opts: { text: string }) => {
    elements: Array<{ locatorPath: string }>;
    truncated: boolean;
  };
  const digitRes = findFn({ text: '数字ID按钮' });
  assert.equal(digitRes.elements.length, 1);
  assert.equal(digitRes.elements[0]!.locatorPath, 'div#\\31 23item');

  const hiddenRes = findFn({ text: '秘密隐藏文字' });
  assert.equal(hiddenRes.elements.length, 0, 'innerText 为空串时不得回退 textContent 误命中隐藏文本');

  // walk 阶段时间盒预算生效
  const bigBody = new FakeNode('body');
  for (let i = 0; i < 80; i += 1) {
    bigBody.append(new FakeNode('div', { id: `n-${i}`, style: { cursor: 'pointer' }, text: `项-${i}`, rect: makeRect(0, i * 10, 80, 10) }));
  }
  const bigDom = createDomSandbox({ body: bigBody });
  let clock = 1000;
  const origDate = Date;
  bigDom.Date = { now: () => { const v = clock; clock += 1000; return v; } };
  const bigRes = (bigDom.pibextFindTextFallbackPage as (opts: { text: string }) => { truncated: boolean })({ text: '项-79' });
  assert.equal(bigRes.truncated, true, 'walk 超出 SOFT_MS 预算必须返回 truncated=true');
  assert.ok(origDate);

  // pibextSetValuePage TOCTOU 二次校验：password / disabled / readOnly
  const pwd = new FakeNode('input', { id: 'pwd', attrs: { type: 'password' } }) as FakeNode & { value: string };
  pwd.value = 'secret';
  const dis = new FakeNode('input', { id: 'dis', attrs: { type: 'text' } }) as FakeNode & { value: string };
  dis.value = 'a';
  dis.disabled = true;
  const ro = new FakeNode('input', { id: 'ro', attrs: { type: 'text' } }) as FakeNode & { value: string };
  ro.value = 'b';
  ro.readOnly = true;
  const formBody = new FakeNode('body');
  formBody.append(pwd, dis, ro);
  const formDom = createDomSandbox({ body: formBody });
  const setVal = formDom.pibextSetValuePage as (arg: { cssPath: string; value: string }) => Record<string, unknown>;
  assert.equal(setVal({ cssPath: 'input#pwd', value: 'hack' }).reason, 'sensitive');
  assert.equal(pwd.value, 'secret');
  assert.equal(setVal({ cssPath: 'input#dis', value: 'hack' }).reason, 'disabled');
  assert.equal(dis.value, 'a');
  assert.equal(setVal({ cssPath: 'input#ro', value: 'hack' }).reason, 'readonly');
  assert.equal(ro.value, 'b');
});

test('R2 P3-12: cmdNavigate 无分组时统一返回 groupId: null 而非 -1', async () => {
  const sandbox: Record<string, unknown> = {
    console,
    chrome: {
      storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
      tabs: {
        create: async () => ({ id: 42, groupId: -1, url: 'about:blank' }),
        update: async () => ({ id: 42, groupId: -1, url: 'https://example.test/' }),
        get: async () => ({ id: 42, groupId: -1, url: 'https://example.test/' }),
      },
    },
    currentTask: null,
    scopeOf: () => 'conv-1',
    extError: (code: string, message: string) => Object.assign(new Error(message), { extCode: code }),
    getValidWorkTab: async () => null,
    ensureTabInWorkGroup: async () => -1,
    setWorkTabRecord: async () => {},
    invalidateUidMapForNavigation: async () => true,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${logicSources}\n;${stateSource}\n;${runtimeSource}\n;${commandsSource}\n;globalThis.__api = { cmdNavigate };`, sandbox);
  sandbox.watchTabCommit = () => ({ off: () => {}, committed: () => true });
  sandbox.waitForNavReady = async () => ({ ready: true, waitedMs: 10, blankPage: false, emptyPage: false });
  sandbox.navReadyFields = () => ({ waitedMs: 10, blankPage: false, emptyPage: false });

  const created = await (sandbox.__api as { cmdNavigate: (p: Record<string, unknown>) => Promise<Record<string, unknown>> }).cmdNavigate({ url: 'https://example.test/' });
  assert.equal(created.groupId, null);

  sandbox.getValidWorkTab = async () => ({ id: 42, groupId: -1, url: 'https://example.test/' });
  const reused = await (sandbox.__api as { cmdNavigate: (p: Record<string, unknown>) => Promise<Record<string, unknown>> }).cmdNavigate({ url: 'https://example.test/2' });
  assert.equal(reused.groupId, null);
});

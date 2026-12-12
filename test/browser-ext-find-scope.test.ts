/**
 * #831：`browser_find` 的容器（scopeUid）判定反了——容器**不存在**时 scopeFound=true、
 * 存在时 false，结果「指定有效容器」误报引用失效。
 *
 * 这里用 vm 跑真身：`lib/logic.js` + `content/collector.js` + `sw/state.js` + `sw/commands.js`，
 * DOM 用一个最小模拟树（只需 querySelector / getBoundingClientRect / 父子关系），
 * 调用链是真实的 cmdFind → collectPageSnapshot → pibextSnapshotPage（同一份采集器源码）→ scopeFound。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.join(here, '..', 'tools/browser-extension');

interface Rect {
  width: number;
  height: number;
  top: number;
  left: number;
  bottom: number;
  right: number;
}

function rect(width: number, height: number): Rect {
  return { width, height, top: 10, left: 10, bottom: 10 + height, right: 10 + width };
}

/** 最小元素：够采集器用（tagName / 属性 / 父子 / 矩形 / 文本）。 */
class FakeElement {
  tag: string;
  id: string;
  attrs: Map<string, string>;
  ownText: string;
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  rect: Rect;
  constructor(tag: string, options: { id?: string; attrs?: Record<string, string>; text?: string; box?: Rect } = {}) {
    this.tag = tag.toLowerCase();
    this.id = options.id ?? '';
    this.attrs = new Map(Object.entries(options.attrs ?? {}));
    this.ownText = options.text ?? '';
    this.rect = options.box ?? rect(120, 24);
  }
  get tagName(): string {
    return this.tag.toUpperCase();
  }
  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) as string) : null;
  }
  get shadowRoot(): null {
    return null;
  }
  get labels(): undefined {
    return undefined;
  }
  get isContentEditable(): boolean {
    return this.getAttribute('contenteditable') === 'true';
  }
  get disabled(): boolean {
    return this.getAttribute('disabled') === 'true';
  }
  get readOnly(): boolean {
    return false;
  }
  get value(): string {
    return '';
  }
  get innerText(): string {
    const childText = this.children.map((child) => child.innerText).join(' ');
    return [this.ownText, childText].filter(Boolean).join(' ').trim();
  }
  get textContent(): string {
    return this.innerText;
  }
  getBoundingClientRect(): Rect {
    return this.rect;
  }
  querySelectorAll(selector: string): FakeElement[] {
    return queryAll(this, selector);
  }
  querySelector(selector: string): FakeElement | null {
    return queryAll(this, selector)[0] ?? null;
  }
}

function descendants(root: FakeElement): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (node: FakeElement) => {
    for (const child of node.children) {
      out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

/** 只支持本测试用到的选择器子集：`*`、采集器的大选择器、`tag`、`tag#id`、`tag:nth-of-type(n)`。 */
function queryAll(root: FakeElement, selector: string): FakeElement[] {
  const all = descendants(root);
  const sel = selector.trim();
  if (sel === '*') return all;
  // 采集器的候选选择器：交互元素（按本测试的假 DOM，等价于「带 role/tabindex 或原生可交互标签」）。
  if (sel.includes('contenteditable')) {
    const interactive = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary']);
    return all.filter(
      (el) => interactive.has(el.tag) || el.attrs.has('role') || el.attrs.has('tabindex') || el.isContentEditable,
    );
  }
  const match = /^([a-z0-9]+)(?:#([\w-]+))?(?::nth-of-type\((\d+)\))?$/i.exec(sel);
  if (!match) return [];
  const [, tagName, id, nth] = match;
  let matched = all.filter((el) => el.tag === tagName.toLowerCase() && (id == null || el.id === id));
  if (nth != null) {
    const index = Number(nth);
    matched = matched.filter((el) => el.parentElement?.children.filter((c) => c.tag === el.tag).indexOf(el) === index - 1);
  }
  return matched;
}

/** 假 document：根是 body，所有页面元素挂在它下面。 */
function makeDocument(): { document: Record<string, unknown>; body: FakeElement } {
  const body = new FakeElement('body');
  const document = {
    children: [body],
    querySelectorAll: (selector: string) => queryAll(body, selector),
    querySelector: (selector: string) => queryAll(body, selector)[0] ?? null,
    getElementById: (id: string) => descendants(body).find((el) => el.id === id) ?? null,
  };
  return { document, body };
}

type FindApi = {
  cmdFind: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  pibextSnapshotPage: (opts?: Record<string, unknown>) => Record<string, unknown>;
};

function loadFind(
  dom: { document: Record<string, unknown>; body: FakeElement },
  tabId: number,
  hooks: { failScopeFrame?: boolean } = {},
): FindApi {
  const sources = ['lib/logic-fields.js', 'lib/logic-snapshot.js', 'lib/logic-interact.js', 'lib/logic.js', 'content/collector.js', 'sw/state.js', 'sw/commands.js']
    .map((rel) => fs.readFileSync(path.join(extDir, rel), 'utf8'))
    .join('\n;\n');

  const storage = new Map<string, unknown>();
  const sandbox: Record<string, unknown> = {
    console,
    document: dom.document,
    window: { innerWidth: 1280, innerHeight: 900 },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    chrome: {
      storage: {
        session: {
          get: async (key: string) => (storage.has(key) ? { [key]: storage.get(key) } : {}),
          set: async (entries: Record<string, unknown>) => {
            for (const [key, value] of Object.entries(entries)) storage.set(key, value);
          },
          remove: async (key: string) => storage.delete(key),
        },
      },
    },
    // 命令链里真正依赖的 SW 侧函数：这里只保留「指定 tabId 就返回它」的最小语义。
    resolveTargetTab: async (params: Record<string, unknown>) => ({
      id: params.tabId,
      url: 'http://example.test/',
      active: true,
    }),
    getLocator: async () => ({ cssPath: 'div#box', frameId: 0 }),
    listTabFrames: async () => [{ frameId: 0, url: 'http://example.test/' }],
    requestContentSnapshot: async () => null,
    // runInPage 直接调用传进来的采集器函数（同一份 content/collector.js 源码）。
    runInPage: async (_tabId: number, fn: (opts: Record<string, unknown>) => unknown, opts: Record<string, unknown>) => {
      // 模拟「容器所在的 frame 采不到」（跨域注入失败 / frame 被冻结 / 已经没了）：
      // 只让带 scopeCssPath 的那一次失败，其他 frame 正常采。
      if (hooks.failScopeFrame && opts && opts.scopeCssPath) throw new Error('测试注入：容器所在 frame 采集失败');
      return fn(opts ?? {});
    },
    throwIfCancelled: () => {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${sources}
;globalThis.__find = { cmdFind, pibextSnapshotPage };`,
    sandbox,
    { filename: 'browser-extension/sw/commands.js' },
  );
  return sandbox.__find as FindApi;
}

/** 页面：一个 role=group 的容器 #box，里面一个「保存」按钮。 */
function buildPage() {
  const dom = makeDocument();
  const box = new FakeElement('div', { id: 'box', attrs: { role: 'group' }, text: '工具栏', box: rect(320, 120) });
  const save = new FakeElement('button', { attrs: { type: 'button' }, text: '保存', box: rect(80, 22) });
  box.children.push(save);
  save.parentElement = box;
  dom.body.children.push(box);
  box.parentElement = dom.body;
  return { ...dom, box, save };
}

test('#831 采集器：点了名的容器存在 → scopeFound=true，容器消失 → false（不再反向）', () => {
  const page = buildPage();
  const api = loadFind(page, 7);

  const withBox = api.pibextSnapshotPage({ scopeCssPath: 'div#box' });
  assert.equal(withBox.scopeFound, true, '容器存在时必须报 scopeFound=true（旧实现这里是 false）');
  const tags = (withBox.elements as Array<{ tag: string }>).map((el) => el.tag).sort();
  assert.equal(tags.join(','), 'button,div', '容器与按钮都要进快照');

  // 没有点名容器：不管页面怎样都是 true。
  assert.equal(api.pibextSnapshotPage({}).scopeFound, true);
  assert.equal(api.pibextSnapshotPage().scopeFound, true);

  // 容器被移出 DOM：同一调用必须报 false。
  page.body.children = page.body.children.filter((child) => child !== page.box);
  const withoutBox = api.pibextSnapshotPage({ scopeCssPath: 'div#box' });
  assert.equal(withoutBox.scopeFound, false, '容器消失时必须报 scopeFound=false（旧实现这里是 true）');
});

test('#831 调用链：有效容器内 find 命中一次；容器消失后同一条 find 报 stale_uid', async () => {
  const page = buildPage();
  const api = loadFind(page, 7);

  const found = await api.cmdFind({ text: '保存', role: 'button', scopeUid: 'u_box', tabId: 7 });
  assert.equal(found.totalMatched, 1, '容器内的按钮必须被找到');
  const matches = found.matches as Array<{ tag?: string; name?: string }>;
  assert.equal(matches[0]?.tag, 'button');

  // 容器消失：uid 映射还在（cssPath 仍可查），但页面上已经解析不到 → stale_uid。
  page.body.children = page.body.children.filter((child) => child !== page.box);
  await assert.rejects(
    () => api.cmdFind({ text: '保存', role: 'button', scopeUid: 'u_box', tabId: 7 }),
    (error: Error & { extCode?: string }) => {
      assert.equal(error.extCode, 'stale_uid', '容器消失必须报 stale_uid，而不是返回 0 个匹配');
      assert.match(error.message, /scope 元素 u_box/);
      return true;
    },
  );
});

// ---------------------------------------------------------------- 容器所在 frame 没采到

// 归因（P2）：`collectPageSnapshot` 的 `scopeFound` 初值是 true，只有「采到结果且 scopeFound===false」
// 才会翻成 false。点了名的容器所在 frame 整个采集失败（res == null）时它一直是 true，
// 于是 `cmdFind` 不报 stale_uid，而是静默返回 0 命中——模型会以为「容器里没有这个元素」。
test('#831(P2) 容器所在 frame 采集失败：算没解析到容器，find 必须报 stale_uid（不是 0 命中）', async () => {
  const page = buildPage();
  const api = loadFind(page, 7, { failScopeFrame: true });

  // 采集层：容器 frame 采不到 → scopeFound 必须是 false（旧实现这里是 true）。
  const snap = api.pibextSnapshotPage({ scopeCssPath: 'div#box' });
  assert.equal(snap.scopeFound, true, '采集器本身没问题（容器在就是 true）；出问题的是「frame 整段采不到」的编排层');

  await assert.rejects(
    () => api.cmdFind({ text: '保存', role: 'button', scopeUid: 'u_box', tabId: 7 }),
    (error: Error & { extCode?: string }) => {
      assert.equal(error.extCode, 'stale_uid', '容器 frame 采不到必须报 stale_uid，而不是 0 命中');
      assert.match(error.message, /scope 元素 u_box/);
      return true;
    },
  );

  // 不点名容器时不受影响：这次采集正常（注入的失败只作用于带 scopeCssPath 的那次），照常命中。
  const plain = await api.cmdFind({ text: '保存', role: 'button', tabId: 7 });
  assert.equal(plain.totalMatched, 1, '没点名容器时不做 scopeFound 判定，命中照常返回');
});

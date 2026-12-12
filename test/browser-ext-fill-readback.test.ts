import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// #849 回归：填写回读把「预览」当成了完整值。
// 探针只回传 200 字符的 value 预览，cmdFill 却拿它和期望值比对，于是 240 字的正常填入被判
// fill_mismatch「实际只有 200 字符」。这里跑真身：page-probe.js（真探针）+ logic.js（真比对）
// + commands.js（真 cmdFill），只有 chrome.* 与「页面在哪」这几件事用假替身。
const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.join(here, '..', 'tools/browser-extension');
const probeSource = fs.readFileSync(path.join(extDir, 'sw/page-probe.js'), 'utf8');
const logicSource = ['lib/logic-fields.js', 'lib/logic-snapshot.js', 'lib/logic-interact.js', 'lib/logic.js'].map((f) => fs.readFileSync(path.join(extDir, f), 'utf8')).join('\n');
const commandsSource = fs.readFileSync(path.join(extDir, 'sw/commands.js'), 'utf8');

type FillOutcome = {
  result?: Record<string, unknown>;
  error?: Error & { code?: string };
};

type FakeField = {
  el: Record<string, unknown>;
  probe: Record<string, unknown>;
  fill: (params: { text: string; type?: string }) => Promise<FillOutcome>;
};

/** 最小假 <textarea>：只实现探针真的会碰的那几个 DOM 面。 */
function makeField(opts: {
  maxlength?: number;
  /** 模拟页面脚本改写填入的值（例如格式化/拒绝输入）。 */
  transform?: (typed: string) => string;
}): FakeField {
  const el: Record<string, unknown> = {
    tagName: 'TEXTAREA',
    nodeType: 1,
    id: 'bio',
    value: '',
    disabled: false,
    readOnly: false,
    parentElement: null,
    shadowRoot: null,
    labels: [],
    getAttribute(name: string) {
      if (name === 'placeholder') return '简介';
      if (name === 'maxlength' && opts.maxlength != null) return String(opts.maxlength);
      return null;
    },
    hasAttribute(name: string) {
      return name === 'placeholder' || (name === 'maxlength' && opts.maxlength != null);
    },
    scrollIntoView() {},
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 200, height: 40 };
    },
    contains(node: unknown) {
      return node === el;
    },
    focus() {},
    setSelectionRange() {},
    dispatchEvent() {
      return true;
    },
    getRootNode() {
      return dom.document;
    },
  };

  const dom: Record<string, unknown> = {
    document: {
      querySelector: (sel: unknown) => (String(sel).includes('bio') ? el : null),
      elementFromPoint: () => el,
      getElementById: () => null,
    },
    window: { innerWidth: 1000, innerHeight: 800, frameElement: null },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    console,
  };
  (dom.window as Record<string, unknown>).top = dom.window;
  (dom.window as Record<string, unknown>).parent = dom.window;
  dom.globalThis = dom;
  vm.runInNewContext(probeSource, dom);

  const probe = dom as Record<string, unknown>;

  // service worker 侧：真 logic.js + 真 commands.js，缺的几件事（页面在哪/怎么打字/光标动画）用替身。
  const sandbox: Record<string, unknown> = { console, chrome: {}, Event: class FakeEvent {} };
  sandbox.extError = (code: string, message: string) => Object.assign(new Error(message), { code });
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${logicSource}
;const L = globalThis.BrowserExtLogic;
;${commandsSource}
;globalThis.__fill = { cmdFill };`,
    sandbox,
    { filename: 'browser-extension/sw/commands.js' },
  );
  sandbox.resolveTargetTab = async () => ({ id: 1, url: 'https://a.test/form', active: true });
  sandbox.resolveLocator = async () => ({ cssPath: '#bio', frameId: 0 });
  sandbox.locateWithReanchor = async (_tab: unknown, _uid: unknown, locator: unknown) => ({
    locator,
    loc: (probe.pibextLocatePage as (l: unknown) => unknown)(locator),
    re: null,
  });
  sandbox.runInPage = async (_tabId: number, func: (arg: unknown) => unknown, arg: unknown) => func(arg);
  // 页面函数来自 page-probe.js 的同一个 vm（真身），commands.js 按名字引用它们。
  for (const name of ['pibextLocatePage', 'pibextFocusPage', 'pibextScrollIntoViewPage', 'pibextSetValuePage']) {
    sandbox[name] = probe[name];
  }
  sandbox.moveCursorFx = async () => {};
  sandbox.highlightFx = async () => {};
  // Input.insertText 的真实行为：把文本塞进元素；超过 maxlength 的部分被浏览器静默截断。
  sandbox.insertText = async (_tabId: number, typed: string) => {
    const next = opts.transform ? opts.transform(typed) : typed;
    const capped = opts.maxlength == null ? next : next.slice(0, opts.maxlength);
    el.value = capped;
  };

  const api = sandbox.__fill as { cmdFill: (params: Record<string, unknown>) => Promise<Record<string, unknown>> };

  return {
    el,
    probe,
    async fill(params) {
      try {
        return { result: await api.cmdFill({ tabId: 1, uid: 'e1g1', ...params }) };
      } catch (err) {
        return { error: err as Error & { code?: string } };
      }
    },
  };
}

const chars = (n: number, ch: string) => ch.repeat(n);

test('#849 fill 回读：240 字正常填入必须算成功（预览只有 200 字符不是证据）', async () => {
  const field = makeField({});
  const text = chars(240, 'a');
  const { result, error } = await field.fill({ text });
  assert.equal(error, undefined, `不该报错：${error?.message ?? ''}`);
  assert.equal(result!.valueLength, 240);
  assert.equal(result!.expectedLength, 240);

  // 探针本身：预览截断，核验值完整。
  const loc = (field.probe.pibextLocatePage as (l: unknown) => Record<string, unknown>)({ cssPath: '#bio' });
  assert.equal((loc.value as string).length, 200, '预览仍要截断（不把整段刷进回执）');
  assert.equal((loc.valueFull as string).length, 240, '核验用完整值');
});

test('#849 fill 回读：maxlength=200 填 240 字要如实报截断，两个长度都对', async () => {
  const field = makeField({ maxlength: 200 });
  const { result, error } = await field.fill({ text: chars(240, 'a') });
  assert.equal(result, undefined, '被 maxlength 截断不能算成功');
  assert.equal(error?.code, 'fill_mismatch');
  assert.match(error!.message, /期望 240 字符/);
  assert.match(error!.message, /页面实际只有 200 字符/);
});

test('#849 fill 回读：200/201 边界两侧都按真实长度判', async () => {
  const exact200 = makeField({ maxlength: 200 });
  const at200 = await exact200.fill({ text: chars(200, 'a') });
  assert.equal(at200.error, undefined, '正好 200 字（== 预览上限）必须成功');
  assert.equal(at200.result!.valueLength, 200);

  const over200 = makeField({ maxlength: 200 });
  const at201 = await over200.fill({ text: chars(201, 'a') });
  assert.equal(at201.error?.code, 'fill_mismatch', '超过 maxlength 1 个字符也要报');
  assert.match(at201.error!.message, /期望 201 字符.*实际只有 200 字符/);

  // 没有 maxlength 的 201 字：旧实现会被「预览 200」误判，这里必须是成功。
  const free = makeField({});
  const free201 = await free.fill({ text: chars(201, 'a') });
  assert.equal(free201.error, undefined, '没有 maxlength 的 201 字不该被判截断');
  assert.equal(free201.result!.valueLength, 201);
});

test('#849 fill 回读：页面改写了值时报错，但回执只回显截断预览', async () => {
  // 页面把输入全换成 b：期望 a×240、实际 b×240 —— 必须报 mismatch，且正文不许背 240 个 b。
  const field = makeField({ transform: () => chars(240, 'b') });
  const { error } = await field.fill({ text: chars(240, 'a') });
  assert.equal(error?.code, 'fill_mismatch');
  assert.match(error!.message, /「b{200}」/, '回显用截断预览');
  assert.equal(/b{201}/.test(error!.message), false, '回执不许把整段长文本背进来');
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const plain = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.join(here, '..', 'tools/browser-extension');
const logicSources = ['lib/logic-fields.js', 'lib/logic-snapshot.js', 'lib/logic-interact.js', 'lib/logic.js']
  .map((f) => fs.readFileSync(path.join(extDir, f), 'utf8'))
  .join('\n');
const stateSource = fs.readFileSync(path.join(extDir, 'sw/state.js'), 'utf8');
const guardSource = fs.readFileSync(path.join(extDir, 'sw/guard.js'), 'utf8');
const uploadSource = fs.readFileSync(path.join(extDir, 'sw/upload.js'), 'utf8');
const commandsSource = fs.readFileSync(path.join(extDir, 'sw/commands.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(extDir, 'content.js'), 'utf8');
const mainGuardSource = fs.readFileSync(path.join(extDir, 'content/file-guard-main.js'), 'utf8');

class FakeFile {
  name: string;
  size: number;
  type: string;
  bytes: Uint8Array;
  constructor(parts: Uint8Array[], name: string, opts?: { type?: string }) {
    const merged = parts[0] ?? new Uint8Array(0);
    this.bytes = merged;
    this.name = name;
    this.size = merged.length;
    this.type = opts?.type ?? '';
  }
}

class FakeDataTransfer {
  items: { list: FakeFile[]; add: (f: FakeFile) => void };
  constructor() {
    const list: FakeFile[] = [];
    this.items = {
      list,
      add: (f: FakeFile) => {
        list.push(f);
      },
    };
  }
  get files(): FakeFile[] {
    return this.items.list.slice();
  }
}

class FakeEvent {
  type: string;
  bubbles: boolean;
  composed: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  constructor(type: string, init?: { bubbles?: boolean; composed?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.bubbles = init?.bubbles === true;
    this.composed = init?.composed === true;
    this.cancelable = init?.cancelable === true;
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
}

class FakeDragEvent extends FakeEvent {
  clientX: number;
  clientY: number;
  dataTransfer: unknown;
  constructor(
    type: string,
    init?: { bubbles?: boolean; composed?: boolean; cancelable?: boolean; clientX?: number; clientY?: number; dataTransfer?: unknown },
  ) {
    super(type, init);
    this.clientX = init?.clientX ?? 0;
    this.clientY = init?.clientY ?? 0;
    this.dataTransfer = init?.dataTransfer;
  }
}

function makeFakeFileInput(opts: {
  id?: string;
  accept?: string;
  disabled?: boolean;
  clearOn?: 'input' | 'change' | 'never';
  rejectAssign?: 'empty' | 'throw' | false;
  onReceive?: (files: FakeFile[], evType: string) => void;
}) {
  let storedFiles: FakeFile[] = [];
  const listeners = new Map<string, Array<(ev: FakeEvent) => void>>();
  const el: Record<string, unknown> = {
    nodeType: 1,
    tagName: 'INPUT',
    id: opts.id ?? '',
    type: 'file',
    disabled: opts.disabled === true,
    getAttribute(name: string) {
      if (name === 'type') return 'file';
      if (name === 'accept') return opts.accept ?? '';
      return null;
    },
    addEventListener(type: string, fn: (ev: FakeEvent) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    dispatchEvent(ev: FakeEvent) {
      if (ev.type === 'input' || ev.type === 'change') {
        opts.onReceive?.(storedFiles.slice(), ev.type);
        if (opts.clearOn === ev.type) storedFiles = [];
      }
      for (const fn of listeners.get(ev.type) ?? []) fn(ev);
      return !ev.defaultPrevented;
    },
  };
  Object.defineProperty(el, 'files', {
    get() {
      return storedFiles;
    },
    set(next: FakeFile[]) {
      if (opts.rejectAssign === 'throw') throw new Error('setter blocked');
      if (opts.rejectAssign === 'empty') {
        storedFiles = [];
        return;
      }
      storedFiles = Array.isArray(next) ? next.slice() : [];
    },
    enumerable: true,
    configurable: true,
  });
  return el;
}

function makeSwUploadHarness(opts?: {
  pageUploadResult?: (arg: Record<string, unknown>) => unknown;
  pageDropResult?: (arg: Record<string, unknown>) => unknown;
  observeResults?: Array<Record<string, unknown>>;
  sendFrame?: (tabId: number, frameId: number, msg: Record<string, unknown>) => unknown;
  disarmReply?: Record<string, unknown>;
  locateResult?: Record<string, unknown>;
  probeResult?: Record<string, unknown>;
}) {
  const stored = new Map<string, unknown>();
  const sentMessages: Array<{ tabId: number; frameId: number; msg: Record<string, unknown> }> = [];
  let observeIdx = 0;
  let dropCalls = 0;
  const tab = { id: 7, active: true, url: 'https://creator.test/upload' };

  const sandbox: Record<string, unknown> = {
    console,
    Date,
    Math,
    Map,
    Set,
    JSON,
    RegExp,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    Error,
    Uint8Array,
    setTimeout,
    clearTimeout,
    atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
    File: FakeFile,
    DataTransfer: FakeDataTransfer,
    Event: FakeEvent,
    DragEvent: FakeDragEvent,
    chrome: {
      storage: {
        session: {
          get: async (key: string) => (stored.has(key) ? { [key]: stored.get(key) } : {}),
          set: async (obj: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(obj)) stored.set(k, v);
          },
          remove: async (key: string) => {
            stored.delete(key);
          },
        },
      },
      tabs: { update: async () => tab },
    },
    resolveTargetTab: async () => tab,
    takeoverWarningFields: () => ({}),
    listTabFrames: async () => [{ frameId: 0, url: tab.url }],
    armFileChooserGuardForTab: async () => [0, 2],
    sendFrameMessage: async (tabId: number, frameId: number, msg: Record<string, unknown>) => {
      sentMessages.push({ tabId, frameId, msg });
      if (msg.type === 'pibext:disarm-file-guard') {
        if (opts?.disarmReply && (opts.disarmReply as { frameId?: number }).frameId === frameId) {
          return opts.disarmReply;
        }
        return { ok: true, intercepted: false, hit: null };
      }
      return opts?.sendFrame ? opts.sendFrame(tabId, frameId, msg) : null;
    },
    dispatchClick: async () => {},
    moveCursorFx: async () => {},
    highlightFx: async () => {},
    waitForChange: async (_tabId: number, before: Record<string, unknown>) => before,
    sleepCancellable: async () => {},
    throwIfCancelled: () => {},
    runInPage: async (_tabId: number, fn: { name?: string }, arg: Record<string, unknown>) => {
      const name = fn?.name ?? '';
      if (name === 'pibextSummaryPage') return { url: tab.url, title: 'T', textLength: 10, snippet: 'hello' };
      if (name === 'pibextLocatePage') {
        return opts?.locateResult ?? {
          found: true,
          tag: 'div',
          type: '',
          x: 50,
          y: 50,
          frameX: 50,
          frameY: 50,
          rect: { left: 10, top: 10, width: 80, height: 40 },
          viewport: { width: 800, height: 600 },
          visible: true,
          disabled: false,
          covered: false,
          fileChooserTrigger: null,
        };
      }
      if (name === 'pibextProbePointPage') {
        return opts?.probeResult ?? {
          found: true,
          outOfViewport: false,
          covered: false,
          hit: 'div.cover-btn',
          viewport: { width: 800, height: 600 },
          fileChooserTrigger: null,
        };
      }
      if (name === 'pibextCursorCleanupPage') return null;
      if (name === 'pibextUploadPage') return opts?.pageUploadResult ? opts.pageUploadResult(arg) : { found: true, isFile: false, tag: 'div', type: '' };
      if (name === 'pibextDropPage') {
        dropCalls += 1;
        return opts?.pageDropResult
          ? opts.pageDropResult(arg)
          : { found: true, dispatched: 3, events: ['dragenter', 'dragover', 'drop'], defaultPrevented: { dragenter: false, dragover: false, drop: false }, dropHandled: false, tag: 'div' };
      }
      if (name === 'pibextDropObservePage') {
        const list = opts?.observeResults ?? [{ url: tab.url, textLength: 10, snippet: 'hello', mediaSig: '0#c0#b0' }];
        const item = list[Math.min(observeIdx, list.length - 1)];
        observeIdx += 1;
        return item;
      }
      return null;
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${logicSources}\n;${stateSource}\n;${guardSource}\n;${uploadSource}\n;${commandsSource}\n;globalThis.__api = { cmdClick, cmdUpload, invalidateUidMapForNavigation, removeUidMapRecord, pibextUploadPage, pibextDropPage, pibextDropObservePage };`,
    sandbox,
  );
  sandbox.armFileChooserGuardForTab = async () => [0, 2];
  sandbox.getLocator = async (tabId: number, uid: string) => {
    const rec = stored.get(`pibot:uidmap:${tabId}`) as { uids?: Record<string, unknown> } | undefined;
    const loc = rec?.uids?.[uid];
    if (!loc) throw Object.assign(new Error(`stale_uid ${uid}`), { extCode: 'stale_uid' });
    return loc;
  };
  sandbox.pibextSummaryPage = function pibextSummaryPage() {};
  sandbox.pibextLocatePage = function pibextLocatePage() {};
  sandbox.pibextProbePointPage = function pibextProbePointPage() {};
  sandbox.pibextCursorCleanupPage = function pibextCursorCleanupPage() {};
  sandbox.resolveLocator = async (t: { id: number }, uid: string) =>
    (sandbox.getLocator as (id: number, u: string) => Promise<unknown>)(t.id, uid);
  sandbox.locateWithReanchor = async (_t: unknown, _uid: string, locator: unknown) => ({
    locator,
    loc: await (sandbox.runInPage as (id: number, fn: { name: string }, a: unknown) => Promise<unknown>)(tab.id, { name: 'pibextLocatePage' }, locator),
    re: null,
  });

  stored.set('pibot:uidmap:7', {
    generation: 1,
    uids: {
      e1g1: { cssPath: '#cover-btn', frameId: 0 },
      e2g1: { cssPath: '#file-input', frameId: 0 },
      e3g1: { cssPath: '#drop-zone', frameId: 0 },
    },
    anchors: {},
    fingerprints: {},
  });

  const api = sandbox.__api as {
    cmdClick: (p: Record<string, unknown>) => Promise<Record<string, unknown>>;
    cmdUpload: (p: Record<string, unknown>) => Promise<Record<string, unknown>>;
    invalidateUidMapForNavigation: (tabId: number) => Promise<boolean>;
    removeUidMapRecord: (tabId: number) => Promise<boolean>;
    pibextUploadPage: (arg: Record<string, unknown>) => Record<string, unknown>;
    pibextDropPage: (arg: Record<string, unknown>) => Record<string, unknown>;
    pibextDropObservePage: () => Record<string, unknown>;
  };

  return {
    api,
    sandbox,
    stored,
    sentMessages,
    getDropCalls: () => dropCalls,
  };
}

test('upload fix 1: pibextUploadPage + cmdUpload treat cleared-after-dispatch as non-error, fail only when empty before dispatch', async () => {
  const fileData = {
    filename: 'cover.png',
    mimeType: 'image/png',
    size: 4,
    dataBase64: Buffer.from([1, 2, 3, 4]).toString('base64'),
  };

  for (const clearOn of ['input', 'change'] as const) {
    const received: Array<{ evType: string; name: string; size: number }> = [];
    const inputEl = makeFakeFileInput({
      clearOn,
      onReceive: (files, evType) => {
        if (files[0]) received.push({ evType, name: files[0].name, size: files[0].size });
      },
    });
    const h = makeSwUploadHarness({
      pageUploadResult: (arg) => {
        h.sandbox.document = { querySelector: () => inputEl };
        return h.api.pibextUploadPage(arg);
      },
    });
    h.sandbox.document = { querySelector: () => inputEl };

    const res = await h.api.cmdUpload({ uid: 'e2g1', fileData });
    assert.equal(res.mode, 'input');
    assert.equal(res.clearedAfterDispatch, true);
    assert.deepEqual(plain(res.files), []);
    assert.deepEqual(plain(res.assignedFiles), [{ name: 'cover.png', size: 4, type: 'image/png' }]);
    assert.ok(received.some((r) => r.name === 'cover.png' && r.size === 4));
  }

  // 赋值前/后均为空（赋值本身未生效）时仍抛 upload_failed。
  const brokenInput = makeFakeFileInput({ rejectAssign: 'empty' });
  const hEmpty = makeSwUploadHarness({
    pageUploadResult: (arg) => hEmpty.api.pibextUploadPage(arg),
  });
  hEmpty.sandbox.document = { querySelector: () => brokenInput };
  await assert.rejects(
    () => hEmpty.api.cmdUpload({ uid: 'e2g1', fileData }),
    (err: Error & { extCode?: string }) => {
      assert.equal(err.extCode, 'upload_failed');
      assert.match(err.message, /派发事件前文件控件仍为空/);
      return true;
    },
  );

  // setter 抛异常时抛 upload_failed 并带上原因。
  const throwingInput = makeFakeFileInput({ rejectAssign: 'throw' });
  const hThrow = makeSwUploadHarness({
    pageUploadResult: (arg) => hThrow.api.pibextUploadPage(arg),
  });
  hThrow.sandbox.document = { querySelector: () => throwingInput };
  await assert.rejects(
    () => hThrow.api.cmdUpload({ uid: 'e2g1', fileData }),
    (err: Error & { extCode?: string }) => {
      assert.equal(err.extCode, 'upload_failed');
      assert.match(err.message, /setter blocked/);
      return true;
    },
  );

  // label 关联的 file input 也能直接解析赋值（即使页面随后清空）。
  const labelTarget = makeFakeFileInput({ id: 'real-cover', clearOn: 'change' });
  const labelEl = {
    nodeType: 1,
    tagName: 'LABEL',
    htmlFor: 'real-cover',
    control: labelTarget,
    getAttribute: (name: string) => (name === 'for' ? 'real-cover' : null),
  };
  const hLabel = makeSwUploadHarness({
    pageUploadResult: (arg) => hLabel.api.pibextUploadPage(arg),
  });
  hLabel.sandbox.document = { querySelector: () => labelEl, getElementById: (id: string) => (id === 'real-cover' ? labelTarget : null) };
  const labelRes = await hLabel.api.cmdUpload({ uid: 'e1g1', fileData });
  assert.equal(labelRes.mode, 'input');
  assert.equal(labelRes.resolvedFromLabel, true);
  assert.equal(labelRes.clearedAfterDispatch, true);
});

test('upload fix 2a: file-guard-main + content.js capture detached MAIN/ISOLATED file inputs and deliver uploads safely', async () => {
  class FakeHTMLElement {}
  class FakeHTMLInputElement extends FakeHTMLElement {}
  class FakeHTMLLabelElement extends FakeHTMLElement {}
  let nativeClicks = 0;
  let nativeShowPicker = 0;
  let nativeOpenPicker = 0;
  FakeHTMLElement.prototype.click = function () {
    nativeClicks += 1;
  };
  FakeHTMLInputElement.prototype.showPicker = function () {
    nativeShowPicker += 1;
  };

  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const runtimeListeners: Array<(msg: unknown, sender: unknown, sendResponse: (r: unknown) => void) => unknown> = [];
  const fakeWindow: Record<string, unknown> = {
    addEventListener(type: string, fn: (ev: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      const list = listeners.get(type) ?? [];
      listeners.set(type, list.filter((f) => f !== fn));
    },
    dispatchEvent(ev: { type: string }) {
      for (const fn of (listeners.get(ev.type) ?? []).slice()) fn(ev);
      return true;
    },
    showOpenFilePicker: async () => {
      nativeOpenPicker += 1;
      return [];
    },
  };
  class FakeCustomEvent {
    type: string;
    detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
  }

  const env: Record<string, unknown> = {
    window: fakeWindow,
    document: { getElementById: () => null },
    location: { href: 'https://creator.douyin.test/' },
    HTMLElement: FakeHTMLElement,
    HTMLInputElement: FakeHTMLInputElement,
    HTMLLabelElement: FakeHTMLLabelElement,
    CustomEvent: FakeCustomEvent,
    Event: FakeEvent,
    File: FakeFile,
    DataTransfer: FakeDataTransfer,
    DOMException,
    atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
    Uint8Array,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    chrome: {
      runtime: {
        onMessage: {
          addListener(fn: (msg: unknown, sender: unknown, sendResponse: (r: unknown) => void) => unknown) {
            runtimeListeners.push(fn);
          },
        },
      },
    },
  };
  env.globalThis = env;
  vm.runInNewContext(logicSources, env, { filename: 'logic.js' });
  vm.runInNewContext(mainGuardSource, env, { filename: 'file-guard-main.js' });
  vm.runInNewContext(contentSource, env, { filename: 'content.js' });

  const sendMsg = (msg: Record<string, unknown>) => {
    let reply: Record<string, unknown> | undefined;
    for (const fn of runtimeListeners) {
      fn(msg, {}, (r) => {
        reply = r as Record<string, unknown>;
      });
    }
    return reply;
  };
  const fileData = {
    filename: 'dy-cover.png',
    mimeType: 'image/png',
    size: 5,
    dataBase64: Buffer.from('hello').toString('base64'),
  };

  // 1) MAIN world: 游离 input[type=file].click()（未挂进 document）被捕获，上传后 handler 收到字节并允许清空。
  const receivedMain: Array<{ name: string; bytes: string; evType: string }> = [];
  const detached = Object.defineProperties(
    new FakeHTMLInputElement(),
    Object.getOwnPropertyDescriptors(makeFakeFileInput({
      accept: 'image/*',
      clearOn: 'change',
      onReceive: (files, evType) => {
        if (files[0]) receivedMain.push({ name: files[0].name, bytes: Buffer.from(files[0].bytes).toString('utf8'), evType });
      },
    })),
  ) as unknown as Record<string, unknown> & { click: () => void; showPicker: () => void };

  sendMsg({ type: 'pibext:arm-file-guard', ttlMs: 2000 });
  detached.click();
  assert.equal(nativeClicks, 0);
  const disarmMain = sendMsg({ type: 'pibext:disarm-file-guard' });
  assert.equal(disarmMain?.intercepted, true);
  const hitMain = disarmMain?.hit as Record<string, unknown>;
  assert.equal(hitMain.trigger, 'js_file_input_click');
  assert.equal(hitMain.captureWorld, 'MAIN');
  assert.ok(typeof hitMain.captureId === 'string' && hitMain.captureId.startsWith('fm-'));

  // 伪造 token 不得触发上传或删掉有效记录。
  let spoofReply: Record<string, unknown> | undefined;
  const onSpoof = (ev: unknown) => {
    const d = (ev as { detail?: { reqId?: string; result?: Record<string, unknown> } }).detail;
    if (d?.reqId === 'spoof-1') spoofReply = d.result;
  };
  (fakeWindow.addEventListener as (t: string, f: (e: unknown) => void) => void)('pibext:file-guard-upload-result', onSpoof);
  (fakeWindow.dispatchEvent as (e: unknown) => void)(
    new FakeCustomEvent('pibext:file-guard-upload', {
      detail: { reqId: 'spoof-1', captureId: hitMain.captureId, token: 'wrong-token', fileData },
    }),
  );
  (fakeWindow.removeEventListener as (t: string, f: (e: unknown) => void) => void)('pibext:file-guard-upload-result', onSpoof);
  assert.equal(spoofReply?.found, false);
  assert.equal(spoofReply?.error, 'token_mismatch');
  assert.equal(receivedMain.length, 0);

  const upMain = sendMsg({
    type: 'pibext:upload-captured',
    captureId: hitMain.captureId,
    captureWorld: 'MAIN',
    fileData,
  });
  assert.equal(upMain?.found, true);
  assert.equal(upMain?.clearedAfterDispatch, true);
  assert.deepEqual(plain(upMain?.assignedFiles), [{ name: 'dy-cover.png', size: 5, type: 'image/png' }]);
  assert.deepEqual(receivedMain.map((r) => `${r.evType}:${r.name}:${r.bytes}`), ['input:dy-cover.png:hello', 'change:dy-cover.png:hello']);

  // 2) MAIN world: showPicker() 也能捕获并上传。
  sendMsg({ type: 'pibext:arm-file-guard', ttlMs: 2000 });
  detached.showPicker();
  assert.equal(nativeShowPicker, 0);
  const hitPicker = (sendMsg({ type: 'pibext:disarm-file-guard' })?.hit as Record<string, unknown>);
  assert.equal(hitPicker.trigger, 'js_file_input_show_picker');
  assert.equal(hitPicker.captureId, hitMain.captureId, '同一节点复用 captureId 并刷新 token');
  const upPicker = sendMsg({
    type: 'pibext:upload-captured',
    captureId: hitPicker.captureId,
    captureWorld: 'MAIN',
    fileData,
  });
  assert.equal(upPicker?.found, true);
  assert.equal(upPicker?.clearedAfterDispatch, true);

  // 2b) MAIN world: JS label.click() 关联的 file input 也能捕获并上传。
  const mainLabelTarget = Object.defineProperties(
    new FakeHTMLInputElement(),
    Object.getOwnPropertyDescriptors(makeFakeFileInput({ id: 'lbl-file', accept: '.jpg' })),
  );
  const mainLabel = Object.assign(new FakeHTMLLabelElement(), { control: mainLabelTarget, htmlFor: '', getAttribute: () => null }) as unknown as { click: () => void };
  sendMsg({ type: 'pibext:arm-file-guard', ttlMs: 2000 });
  mainLabel.click();
  const hitMainLabel = sendMsg({ type: 'pibext:disarm-file-guard' })?.hit as Record<string, unknown>;
  assert.equal(hitMainLabel.trigger, 'label_for_file');
  assert.equal(hitMainLabel.captureWorld, 'MAIN');
  const upMainLabel = sendMsg({
    type: 'pibext:upload-captured',
    captureId: hitMainLabel.captureId,
    captureWorld: 'MAIN',
    fileData,
  });
  assert.equal(upMainLabel?.found, true);
  assert.deepEqual(plain(upMainLabel?.files), [{ name: 'dy-cover.png', size: 5, type: 'image/png' }]);

  // 3) MAIN world: showOpenFilePicker 没有 HTMLInputElement，不返回 captureId。
  sendMsg({ type: 'pibext:arm-file-guard', ttlMs: 2000 });
  await assert.rejects(() => (fakeWindow.showOpenFilePicker as () => Promise<unknown>)(), (err: Error) => err.name === 'AbortError');
  assert.equal(nativeOpenPicker, 0);
  const hitFs = (sendMsg({ type: 'pibext:disarm-file-guard' })?.hit as Record<string, unknown>);
  assert.equal(hitFs.trigger, 'js_show_open_file_picker');
  assert.equal(hitFs.captureId, undefined);

  // 4) ISOLATED world: capture 阶段拦截 label_for_file 后也能上传。
  const receivedIso: string[] = [];
  const isoInput = makeFakeFileInput({
    id: 'iso-up',
    accept: '.png',
    onReceive: (files, evType) => {
      if (evType === 'change' && files[0]) receivedIso.push(files[0].name);
    },
  });
  sendMsg({ type: 'pibext:arm-file-guard', ttlMs: 2000 });
  const labelEv = {
    type: 'click',
    composedPath: () => [
      { nodeType: 1, tagName: 'SPAN', getAttribute: () => '' },
      { nodeType: 1, tagName: 'LABEL', control: isoInput, getAttribute: () => '' },
    ],
    preventDefault() {},
    stopPropagation() {},
    stopImmediatePropagation() {},
  };
  (fakeWindow.dispatchEvent as (e: unknown) => void)(labelEv);
  const disarmIso = sendMsg({ type: 'pibext:disarm-file-guard' });
  const hitIso = disarmIso?.hit as Record<string, unknown>;
  assert.equal(hitIso.trigger, 'label_for_file');
  assert.equal(hitIso.captureWorld, 'ISOLATED');
  assert.ok(typeof hitIso.captureId === 'string' && hitIso.captureId.startsWith('fi-'));
  const upIso = sendMsg({
    type: 'pibext:upload-captured',
    captureId: hitIso.captureId,
    captureWorld: 'ISOLATED',
    fileData,
  });
  assert.equal(upIso?.found, true);
  assert.deepEqual(plain(upIso?.files), [{ name: 'dy-cover.png', size: 5, type: 'image/png' }]);
  assert.deepEqual(receivedIso, ['dy-cover.png']);
});

test('upload fix 2a sw: cmdClick returns uploadUid on captured iframe input; cmdUpload supports uploadUid, triggerUid alias, and clears on nav', async () => {
  const fileData = {
    filename: 'cover.png',
    mimeType: 'image/png',
    size: 3,
    dataBase64: Buffer.from('img').toString('base64'),
  };
  let expireUpload = false;
  const h = makeSwUploadHarness({
    disarmReply: {
      ok: true,
      intercepted: true,
      frameId: 2,
      hit: {
        blocked: true,
        trigger: 'js_file_input_click',
        accept: 'image/*',
        inputId: '',
        disabled: false,
        captureId: 'fm-1-abc123',
        captureWorld: 'MAIN',
      },
    },
    sendFrame: (_tabId, frameId, msg) => {
      if (msg.type === 'pibext:upload-captured') {
        assert.equal(frameId, 2);
        assert.equal(msg.captureId, 'fm-1-abc123');
        assert.equal(msg.captureWorld, 'MAIN');
        if (expireUpload) return { ok: true, found: false, expired: true };
        return {
          ok: true,
          found: true,
          isFile: true,
          assignedFiles: [{ name: 'cover.png', size: 3, type: 'image/png' }],
          files: [],
          clearedAfterDispatch: true,
        };
      }
      return null;
    },
  });

  const blocked = await h.api.cmdClick({ uid: 'e1g1' });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.uploadUid, 'fc1');
  assert.equal(blocked.capturedInput, true);
  assert.match(String(blocked.message), /uid=fc1/);

  // 1) 直接传 uploadUid=fc1 走捕获通道（不落 drop）。
  const directRes = await h.api.cmdUpload({ uid: 'fc1', fileData });
  assert.equal(directRes.mode, 'input');
  assert.equal(directRes.captured, true);
  assert.equal(directRes.uploadUid, 'fc1');
  assert.equal(directRes.clearedAfterDispatch, true);
  assert.equal(h.getDropCalls(), 0);

  // 2) 仍传触发按钮 e1g1（非 file input）时，自动走已捕获的 fc1，而不是无效 drop。
  const aliasRes = await h.api.cmdUpload({ uid: 'e1g1', fileData });
  assert.equal(aliasRes.mode, 'input');
  assert.equal(aliasRes.captured, true);
  assert.equal(aliasRes.uploadUid, 'fc1');
  assert.equal(h.getDropCalls(), 0);

  // 3) 页面里捕获句柄已失效：清记录并明确报 stale_uid。
  expireUpload = true;
  await assert.rejects(
    () => h.api.cmdUpload({ uid: 'fc1', fileData }),
    (err: Error & { extCode?: string }) => err.extCode === 'stale_uid',
  );
  await assert.rejects(
    () => h.api.cmdUpload({ uid: 'fc1', fileData }),
    (err: Error & { extCode?: string }) => err.extCode === 'stale_uid',
  );

  // 4) 坐标点击同样能捕获 uploadUid；导航后清空 pibot:filecap。
  expireUpload = false;
  const ptBlocked = await h.api.cmdClick({ x: 100, y: 100 });
  assert.equal(ptBlocked.blocked, true);
  assert.equal(ptBlocked.uploadUid, 'fc2');
  await h.api.invalidateUidMapForNavigation(7);
  await assert.rejects(
    () => h.api.cmdUpload({ uid: 'fc2', fileData }),
    (err: Error & { extCode?: string }) => err.extCode === 'stale_uid',
  );
});

test('upload fix 2b: drop fallback reports defaultPrevented + change observation without fabricating file readback', async () => {
  const fileData = {
    filename: 'cover.png',
    mimeType: 'image/png',
    size: 4,
    dataBase64: Buffer.from([9, 8, 7, 6]).toString('base64'),
  };

  // 页面未阻止 dragover/drop 且无任何 DOM/图片变化。
  const hNoop = makeSwUploadHarness({
    pageDropResult: (arg) => hNoop.api.pibextDropPage(arg),
    observeResults: [
      { url: 'https://creator.test/upload', textLength: 10, snippet: 'hello', mediaSig: '0#c0#b0' },
      { url: 'https://creator.test/upload', textLength: 10, snippet: 'hello', mediaSig: '0#c0#b0' },
    ],
  });
  const targetNoop = {
    tagName: 'DIV',
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    dispatchEvent: () => true,
  };
  hNoop.sandbox.document = { querySelector: () => targetNoop };
  const noopRes = await hNoop.api.cmdUpload({ uid: 'e3g1', fileData });
  assert.equal(noopRes.mode, 'drop');
  assert.equal(noopRes.dispatched, 3);
  assert.equal(noopRes.dropHandled, false);
  assert.deepEqual(plain(noopRes.defaultPrevented), { dragenter: false, dragover: false, drop: false });
  assert.deepEqual(plain(noopRes.files), []);
  assert.deepEqual(plain(noopRes.changed), { urlChanged: false, textChanged: false, mediaChanged: false });

  // 页面阻止了 dragover/drop 且新增了预览图片。
  const hHandled = makeSwUploadHarness({
    pageDropResult: (arg) => hHandled.api.pibextDropPage(arg),
    observeResults: [
      { url: 'https://creator.test/upload', textLength: 10, snippet: 'hello', mediaSig: '0#c0#b0' },
      { url: 'https://creator.test/upload', textLength: 10, snippet: 'hello', mediaSig: '1|blob:abc:8#c0#b0' },
    ],
  });
  const targetHandled = {
    tagName: 'DIV',
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    dispatchEvent: (ev: FakeEvent) => {
      if (ev.type === 'dragover' || ev.type === 'drop') ev.preventDefault();
      return !ev.defaultPrevented;
    },
  };
  hHandled.sandbox.document = { querySelector: () => targetHandled };
  const handledRes = await hHandled.api.cmdUpload({ uid: 'e3g1', fileData });
  assert.equal(handledRes.mode, 'drop');
  assert.equal(handledRes.dropHandled, true);
  assert.deepEqual(plain(handledRes.defaultPrevented), { dragenter: false, dragover: true, drop: true });
  assert.deepEqual(plain(handledRes.files), []);
  assert.deepEqual(plain(handledRes.changed), { urlChanged: false, textChanged: false, mediaChanged: true });
});

test('upload review P1: navigation clears filecap entries while preserving monotonic nextSeq; tab close deletes key', async () => {
  const fileData = {
    filename: 'doc.pdf',
    mimeType: 'application/pdf',
    size: 3,
    dataBase64: Buffer.from('pdf').toString('base64'),
  };
  let seq = 0;
  const deliveredCaptureIds: string[] = [];
  const h = makeSwUploadHarness({
    disarmReply: {
      ok: true,
      intercepted: true,
      frameId: 2,
      hit: {
        blocked: true,
        trigger: 'js_file_input_click',
        accept: '.pdf',
        inputId: '',
        disabled: false,
        captureId: 'fm-nav-1',
        captureWorld: 'MAIN',
      },
    },
    sendFrame: (_tabId, _frameId, msg) => {
      if (msg.type === 'pibext:upload-captured') {
        deliveredCaptureIds.push(String(msg.captureId));
        return {
          ok: true,
          found: true,
          isFile: true,
          assignedFiles: [{ name: 'doc.pdf', size: 3, type: 'application/pdf' }],
          files: [{ name: 'doc.pdf', size: 3, type: 'application/pdf' }],
        };
      }
      return null;
    },
  });

  // 页面 A 捕获 fc1（挂在触发元素 e1g1 上）。
  seq += 1;
  assert.equal(seq, 1);
  const firstBlocked = await h.api.cmdClick({ uid: 'e1g1' });
  assert.equal(firstBlocked.uploadUid, 'fc1');

  // 导航后：entries 和 byTriggerUid 清空，但 nextSeq 必须保留为 2（不删键）。
  await h.api.invalidateUidMapForNavigation(7);
  const afterNav = plain(h.stored.get('pibot:filecap:7')) as { nextSeq: number; entries: Record<string, unknown>; byTriggerUid: Record<string, unknown> };
  assert.deepEqual(afterNav, { nextSeq: 2, entries: {}, byTriggerUid: {} });

  // 导航后旧 fc1 报错 stale_uid，且旧触发别名 e1g1 不再命中旧捕获记录。
  await assert.rejects(
    () => h.api.cmdUpload({ uid: 'fc1', fileData }),
    (err: Error & { extCode?: string }) => err.extCode === 'stale_uid',
  );
  await assert.rejects(
    () => h.api.cmdUpload({ uid: 'e1g1', fileData }),
    (err: Error & { extCode?: string }) => err.extCode === 'stale_uid',
  );

  // 页面 B 再次捕获：必须从 fc2 起号，绝不复用 fc1。
  const secondBlocked = await h.api.cmdClick({ x: 100, y: 100 });
  assert.equal(secondBlocked.uploadUid, 'fc2');

  // 旧 fc1 仍须 stale_uid（不能命中新页控件 fc2）；fc2 正常成功。
  await assert.rejects(
    () => h.api.cmdUpload({ uid: 'fc1', fileData }),
    (err: Error & { extCode?: string }) => err.extCode === 'stale_uid',
  );
  const secondUpload = await h.api.cmdUpload({ uid: 'fc2', fileData });
  assert.equal(secondUpload.uploadUid, 'fc2');
  assert.equal(deliveredCaptureIds.length, 1);

  // 关标签页（removeUidMapRecord）才整键删除 pibot:filecap:<tabId>。
  await h.api.removeUidMapRecord(7);
  assert.equal(h.stored.has('pibot:filecap:7'), false);
});

test('upload review P2-1: triggerUid alias works before getLocator/DOM lookup when trigger unmounts or uidmap refreshes', async () => {
  const fileData = {
    filename: 'avatar.png',
    mimeType: 'image/png',
    size: 3,
    dataBase64: Buffer.from('png').toString('base64'),
  };
  let pageUploadCalls = 0;
  const h = makeSwUploadHarness({
    disarmReply: {
      ok: true,
      intercepted: true,
      frameId: 2,
      hit: {
        blocked: true,
        trigger: 'js_file_input_click',
        accept: 'image/*',
        inputId: '',
        disabled: false,
        captureId: 'fm-unmount-1',
        captureWorld: 'MAIN',
      },
    },
    pageUploadResult: () => {
      pageUploadCalls += 1;
      return { found: false };
    },
    sendFrame: (_tabId, _frameId, msg) => {
      if (msg.type === 'pibext:upload-captured') {
        return {
          ok: true,
          found: true,
          isFile: true,
          assignedFiles: [{ name: 'avatar.png', size: 3, type: 'image/png' }],
          files: [{ name: 'avatar.png', size: 3, type: 'image/png' }],
        };
      }
      return null;
    },
  });

  const blocked = await h.api.cmdClick({ uid: 'e1g1' });
  assert.equal(blocked.uploadUid, 'fc1');

  // 模拟触发元素从 uidmap 消失（快照已刷新）或页面卸载了按钮：仍应直接命中捕获控件 fc1。
  const uidmap = h.stored.get('pibot:uidmap:7') as { uids: Record<string, unknown> };
  delete uidmap.uids.e1g1;
  const uploaded = await h.api.cmdUpload({ uid: 'e1g1', fileData });
  assert.equal(uploaded.mode, 'input');
  assert.equal(uploaded.captured, true);
  assert.equal(uploaded.uploadUid, 'fc1');
  assert.equal(pageUploadCalls, 0);
  assert.equal(h.getDropCalls(), 0);
});

test('upload review P2-3: main_guard_unavailable and no_response preserve captured record for retry', async () => {
  const fileData = {
    filename: 'video.mp4',
    mimeType: 'video/mp4',
    size: 4,
    dataBase64: Buffer.from('mp4!').toString('base64'),
  };

  // A) content.js 级：MAIN 守卫无应答时返回 expired:false + main_guard_unavailable，不删 mainCaptureTokens。
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const runtimeListeners: Array<(msg: unknown, sender: unknown, sendResponse: (r: unknown) => void) => unknown> = [];
  let mainGuardReplied = false;
  let armedToken = '';
  class MiniCustomEvent {
    type: string;
    detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
  }
  const fakeWindow = {
    addEventListener(type: string, fn: (ev: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      const list = listeners.get(type) ?? [];
      listeners.set(type, list.filter((f) => f !== fn));
    },
    dispatchEvent(ev: { type: string; detail?: Record<string, unknown> }) {
      if (ev.type === 'pibext:file-guard-ctrl' && ev.detail?.action === 'arm') {
        armedToken = String(ev.detail?.token || '');
      }
      if (ev.type === 'pibext:file-guard-upload' && mainGuardReplied) {
        const replyEv = new MiniCustomEvent('pibext:file-guard-upload-result', {
          detail: {
            reqId: ev.detail?.reqId,
            result: {
              found: true,
              isFile: true,
              assignedFiles: [{ name: 'video.mp4', size: 4, type: 'video/mp4' }],
              files: [{ name: 'video.mp4', size: 4, type: 'video/mp4' }],
            },
          },
        });
        for (const fn of (listeners.get('pibext:file-guard-upload-result') ?? []).slice()) fn(replyEv);
      }
      for (const fn of (listeners.get(ev.type) ?? []).slice()) fn(ev);
      return true;
    },
  };
  const contentEnv: Record<string, unknown> = {
    window: fakeWindow,
    document: { getElementById: () => null },
    location: { href: 'https://creator.test/' },
    CustomEvent: MiniCustomEvent,
    Event: FakeEvent,
    File: FakeFile,
    DataTransfer: FakeDataTransfer,
    atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
    Uint8Array,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    chrome: {
      runtime: {
        onMessage: {
          addListener(fn: (msg: unknown, sender: unknown, sendResponse: (r: unknown) => void) => unknown) {
            runtimeListeners.push(fn);
          },
        },
      },
    },
  };
  contentEnv.globalThis = contentEnv;
  vm.runInNewContext(logicSources, contentEnv, { filename: 'logic.js' });
  vm.runInNewContext(contentSource, contentEnv, { filename: 'content.js' });
  const sendContentMsg = (msg: Record<string, unknown>) => {
    let reply: Record<string, unknown> | undefined;
    for (const fn of runtimeListeners) fn(msg, {}, (r) => { reply = r as Record<string, unknown>; });
    return reply;
  };
  sendContentMsg({ type: 'pibext:arm-file-guard', ttlMs: 2000 });
  const token = armedToken;
  assert.ok(token);
  fakeWindow.dispatchEvent(new MiniCustomEvent('pibext:file-guard-hit', {
    detail: { token, trigger: 'js_file_input_click', captureId: 'fm-retry-1', accept: 'video/*', inputId: '', disabled: false },
  }));
  sendContentMsg({ type: 'pibext:disarm-file-guard' });
  const unavailable = sendContentMsg({
    type: 'pibext:upload-captured',
    captureId: 'fm-retry-1',
    captureWorld: 'MAIN',
    fileData,
  });
  assert.equal(unavailable?.found, false);
  assert.equal(unavailable?.expired, false);
  assert.equal(unavailable?.error, 'main_guard_unavailable');
  // token 仍保留：MAIN 守卫恢复后重试应成功。
  mainGuardReplied = true;
  const recovered = sendContentMsg({
    type: 'pibext:upload-captured',
    captureId: 'fm-retry-1',
    captureWorld: 'MAIN',
    fileData,
  });
  assert.equal(recovered?.found, true);

  // B) sw/commands.js 级：main_guard_unavailable / null 超时 / 带 error 的 expired 都保留捕获记录并提示直接重试。
  let replyMode: 'unavailable' | 'null' | 'expired_with_error' | 'ok' | 'expired' = 'unavailable';
  const h = makeSwUploadHarness({
    disarmReply: {
      ok: true,
      intercepted: true,
      frameId: 2,
      hit: {
        blocked: true,
        trigger: 'js_file_input_click',
        accept: 'video/*',
        inputId: '',
        disabled: false,
        captureId: 'fm-sw-1',
        captureWorld: 'MAIN',
      },
    },
    sendFrame: (_tabId, _frameId, msg) => {
      if (msg.type !== 'pibext:upload-captured') return null;
      if (replyMode === 'unavailable') return { ok: true, found: false, expired: false, error: 'main_guard_unavailable' };
      if (replyMode === 'null') return null;
      if (replyMode === 'expired_with_error') return { ok: true, found: false, expired: true, error: 'main_guard_unavailable' };
      if (replyMode === 'expired') return { ok: true, found: false, expired: true };
      return {
        ok: true,
        found: true,
        isFile: true,
        assignedFiles: [{ name: 'video.mp4', size: 4, type: 'video/mp4' }],
        files: [{ name: 'video.mp4', size: 4, type: 'video/mp4' }],
      };
    },
  });

  const blocked = await h.api.cmdClick({ uid: 'e1g1' });
  assert.equal(blocked.uploadUid, 'fc1');

  for (const mode of ['unavailable', 'null', 'expired_with_error'] as const) {
    replyMode = mode;
    await assert.rejects(
      () => h.api.cmdUpload({ uid: 'fc1', fileData }),
      (err: Error & { extCode?: string }) => {
        assert.equal(err.extCode, 'upload_failed');
        assert.match(err.message, /再试一次 browser_upload/);
        assert.doesNotMatch(err.message, /重新点击/);
        return true;
      },
    );
  }

  // 记录仍存在，恢复后直接重试 fc1 成功。
  replyMode = 'ok';
  const retryOk = await h.api.cmdUpload({ uid: 'fc1', fileData });
  assert.equal(retryOk.uploadUid, 'fc1');
  assert.equal(retryOk.mode, 'input');

  // 明确过期（expired:true 且无 error）仍删记录并报 stale_uid。
  replyMode = 'expired';
  await assert.rejects(
    () => h.api.cmdUpload({ uid: 'fc1', fileData }),
    (err: Error & { extCode?: string }) => err.extCode === 'stale_uid',
  );
  const recAfterExpire = plain(h.stored.get('pibot:filecap:7')) as { entries: Record<string, unknown> };
  assert.deepEqual(recAfterExpire.entries, {});
});

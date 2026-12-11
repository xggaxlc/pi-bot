import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// 扩展的 lib/logic.js 是给经典 service worker 的脚本（挂 globalThis.BrowserExtLogic），
// 这里用 vm 原样执行同一份文件验证纯逻辑，不复制实现。
const here = path.dirname(fileURLToPath(import.meta.url));
const logicSource = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/lib/logic.js'), 'utf8');
const sandbox: Record<string, unknown> = { URL };
vm.runInNewContext(logicSource, sandbox);
const L = sandbox.BrowserExtLogic as {
  isPasswordField: (f: Record<string, unknown>) => boolean;
  elementName: (f: Record<string, unknown>) => string;
  serializeSnapshotElement: (raw: Record<string, unknown>, uid: string) => Record<string, unknown>;
  cssPathFromSegments: (segs: Array<{ tag: string; id?: string; nth?: number }>) => string;
  truncateText: (t: string, max: number) => { text: string; truncated: boolean };
  pushConsoleError: (buf: unknown[], e: unknown, cap?: number) => unknown[];
  backoffDelay: (attempt: number, base?: number, max?: number) => number;
  isSupportedUrl: (u: unknown) => boolean;
  buildWsUrl: (base: string, token?: string, botId?: string) => string;
  decideWorkTabAction: (input: { hasWorkTab?: boolean; tool?: string }) => string;
  scopeKeyForConversation: (conversationId: unknown) => string;
  workTabForScope: (map: unknown, scope: string) => { tabId: number; groupId?: number } | null;
  isAllowedPairingOrigin: (url: unknown) => boolean;
  validatePairMessage: (msg: unknown) => { ok: boolean; token?: string; wsUrl?: string; message?: string };
  isFileInput: (raw: unknown) => boolean;
  summarizeFileSelection: (files: unknown) => Array<{ name: string; size: number; type: string }>;
  decodeBase64Chunked: (b64: string, atobFn?: (s: string) => string) => Uint8Array;
};

test('logic: password fields are excluded from name/value', () => {
  assert.equal(L.isPasswordField({ tag: 'input', type: 'password' }), true);
  assert.equal(L.isPasswordField({ tag: 'input', type: 'text' }), false);
  assert.equal(L.elementName({ tag: 'input', type: 'password', ariaLabel: '密码', value: 'secret' }), '');
});

test('logic: elementName priority aria > label > text > placeholder > value', () => {
  assert.equal(L.elementName({ tag: 'button', ariaLabel: ' A ', labelText: 'B', text: 'C' }), 'A');
  assert.equal(L.elementName({ tag: 'button', labelText: ' B ', text: 'C' }), 'B');
  assert.equal(L.elementName({ tag: 'a', text: ' 链 接 ' }), '链 接');
  assert.equal(L.elementName({ tag: 'input', type: 'text', placeholder: '搜', value: 'v' }), '搜');
  assert.equal(L.elementName({ tag: 'input', type: 'text', value: 'v' }), 'v');
  assert.equal(L.elementName({ tag: 'div', value: 'v' }), '');
});

test('logic: serializeSnapshotElement strips locator and keeps bot-facing fields', () => {
  const row = L.serializeSnapshotElement(
    { tag: 'BUTTON', role: 'button', text: '提交', type: 'submit', disabled: false, inViewport: true, segments: [{ tag: 'button' }] },
    'e7',
  );
  assert.equal(
    JSON.stringify(row),
    JSON.stringify({ uid: 'e7', tag: 'button', role: 'button', name: '提交', type: 'submit', disabled: false, inViewport: true }),
  );
  assert.equal('segments' in row, false);
});

test('logic: cssPathFromSegments uses #id shortcut and nth-of-type', () => {
  assert.equal(
    L.cssPathFromSegments([
      { tag: 'html', nth: 1 },
      { tag: 'body', nth: 1 },
      { tag: 'main', id: 'app', nth: 1 },
    ]),
    'html > body > main#app',
  );
  assert.equal(
    L.cssPathFromSegments([
      { tag: 'html', nth: 1 },
      { tag: 'body', nth: 1 },
      { tag: 'div', nth: 3 },
      { tag: 'button', nth: 2 },
    ]),
    'html > body > div:nth-of-type(3) > button:nth-of-type(2)',
  );
});

test('logic: truncateText and pushConsoleError caps', () => {
  const t1 = L.truncateText('abc', 3);
  assert.equal(t1.text, 'abc');
  assert.equal(t1.truncated, false);
  const t2 = L.truncateText('abcdef', 3);
  assert.equal(t2.text, 'abc');
  assert.equal(t2.truncated, true);
  const buf = L.pushConsoleError([{ m: 1 }, { m: 2 }], { m: 3 }, 2);
  assert.equal(JSON.stringify(buf), '[{"m":2},{"m":3}]');
  assert.equal(L.pushConsoleError([], { m: 1 }).length, 1);
});

test('logic: backoffDelay grows exponentially and caps', () => {
  assert.equal(L.backoffDelay(0), 1000);
  assert.equal(L.backoffDelay(1), 2000);
  assert.equal(L.backoffDelay(2), 4000);
  assert.equal(L.backoffDelay(99), 30000);
});

test('logic: buildWsUrl normalizes host-only input and adds token params', () => {
  assert.equal(
    L.buildWsUrl('ws://127.0.0.1:3214/api/ext/ws', 'pbt_x', 'bot-1'),
    'ws://127.0.0.1:3214/api/ext/ws?token=pbt_x&botId=bot-1',
  );
  assert.equal(
    L.buildWsUrl('http://127.0.0.1:3214', 'pbt_y'),
    'ws://127.0.0.1:3214/api/ext/ws?token=pbt_y',
  );
  assert.throws(() => L.buildWsUrl('::bad', 't'));
});

test('logic: isSupportedUrl only http/https/about:blank', () => {
  assert.equal(L.isSupportedUrl('https://example.test/a'), true);
  assert.equal(L.isSupportedUrl('http://127.0.0.1:8765/x'), true);
  assert.equal(L.isSupportedUrl('about:blank'), true);
  assert.equal(L.isSupportedUrl('javascript:alert(1)'), false);
  assert.equal(L.isSupportedUrl('file:///etc/passwd'), false);
  assert.equal(L.isSupportedUrl(42), false);
});

test('sw page functions are self-contained (no cross pibext helper calls)', () => {
  // scripting.executeScript 只序列化 func 本身进页面，SW 作用域的辅助函数在页面里不存在；
  // 页面函数互相调用会在真实 Chrome 里静默炸成空结果（mac 冒烟实测踩过）。
  const sw = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/sw.js'), 'utf8');
  const names = [...sw.matchAll(/function (pibext\w+)\(/g)].map((m) => m[1]);
  assert.ok(names.length >= 6, `expected page functions, got: ${names.join(',')}`);
  const starts = names.map((n) => sw.indexOf(`function ${n}(`));
  names.forEach((name, i) => {
    const from = starts[i]!;
    const to = i + 1 < starts.length ? starts[i + 1]! : sw.length;
    const body = sw.slice(from, to);
    for (const other of names) {
      if (other === name) continue;
      assert.equal(body.includes(`${other}(`), false, `${name} must not call ${other}`);
    }
  });
});

test('logic: decideWorkTabAction — navigate creates when no work tab, everything else reuses or errors', () => {
  assert.equal(L.decideWorkTabAction({ hasWorkTab: false, tool: 'navigate' }), 'create');
  assert.equal(L.decideWorkTabAction({ hasWorkTab: true, tool: 'navigate' }), 'use');
  assert.equal(L.decideWorkTabAction({ hasWorkTab: false, tool: 'snapshot' }), 'error');
  assert.equal(L.decideWorkTabAction({ hasWorkTab: false, tool: 'click' }), 'error');
  assert.equal(L.decideWorkTabAction({ hasWorkTab: true, tool: 'snapshot' }), 'use');
  assert.equal(L.decideWorkTabAction({}), 'error');
});

test('logic: scopeKeyForConversation falls back to default and keeps conversation ids', () => {
  assert.equal(L.scopeKeyForConversation(undefined), 'default');
  assert.equal(L.scopeKeyForConversation(null), 'default');
  assert.equal(L.scopeKeyForConversation('  '), 'default');
  assert.equal(L.scopeKeyForConversation('dm:bot-a'), 'dm:bot-a');
  assert.equal(L.scopeKeyForConversation(42), '42');
});

test('logic: workTabForScope isolates scopes (no cross-talk)', () => {
  const map = { 'dm:a': { tabId: 11, groupId: 1 }, 'dm:b': { tabId: 22, groupId: 1 } };
  assert.equal(L.workTabForScope(map, 'dm:a')!.tabId, 11);
  assert.equal(L.workTabForScope(map, 'dm:b')!.tabId, 22);
  assert.equal(L.workTabForScope(map, 'dm:c'), null);
  assert.equal(L.workTabForScope(null, 'dm:a'), null);
  assert.equal(L.workTabForScope({ x: { tabId: 'no' } }, 'x'), null);
});

test('logic: isAllowedPairingOrigin only allows local platform origins', () => {
  assert.equal(L.isAllowedPairingOrigin('http://localhost:3214/settings'), true);
  assert.equal(L.isAllowedPairingOrigin('http://127.0.0.1:3214/'), true);
  assert.equal(L.isAllowedPairingOrigin('http://evil.example/phish'), false);
  assert.equal(L.isAllowedPairingOrigin('https://localhost:3214/'), false);
  assert.equal(L.isAllowedPairingOrigin('http://sub.localhost:3214/'), false);
  assert.equal(L.isAllowedPairingOrigin('not a url'), false);
  assert.equal(L.isAllowedPairingOrigin(undefined), false);
});

test('logic: validatePairMessage requires type/token/wsUrl shape', () => {
  const okPair = L.validatePairMessage({ type: 'pibext:pair', token: ' pbt_x ', wsUrl: 'ws://127.0.0.1:3214/api/ext/ws' });
  assert.equal(okPair.ok, true);
  assert.equal(okPair.token, 'pbt_x');
  assert.equal(okPair.wsUrl, 'ws://127.0.0.1:3214/api/ext/ws');
  assert.equal(L.validatePairMessage(null).ok, false);
  assert.equal(L.validatePairMessage({ type: 'other', token: 't', wsUrl: 'ws://x' }).ok, false);
  assert.equal(L.validatePairMessage({ type: 'pibext:pair', token: ' ', wsUrl: 'ws://x' }).ok, false);
  assert.equal(L.validatePairMessage({ type: 'pibext:pair', token: 't', wsUrl: 'http://x.test/ws' }).ok, false);
  assert.equal(L.validatePairMessage({ type: 'pibext:pair', token: 't' }).ok, false);
});

test('logic: isFileInput and serialize mark file inputs with kind/accept only', () => {
  assert.equal(L.isFileInput({ tag: 'input', type: 'file' }), true);
  assert.equal(L.isFileInput({ tag: 'INPUT', type: 'FILE' }), true);
  assert.equal(L.isFileInput({ tag: 'input', type: 'text' }), false);
  assert.equal(L.isFileInput(null), false);
  const el = L.serializeSnapshotElement(
    { tag: 'input', type: 'file', role: 'button', accept: '.png,image/*', labelText: '附件', ariaLabel: '', placeholder: '', value: 'C:\\fakepath\\x.png' },
    'e9',
  );
  assert.equal(el.kind, 'file');
  assert.equal(el.accept, '.png,image/*');
  assert.equal(el.type, 'file');
  const txt = L.serializeSnapshotElement({ tag: 'input', type: 'text', role: 'textbox', accept: '.png' }, 'e2');
  assert.equal('kind' in txt, false);
  assert.equal('accept' in txt, false);
});

test('logic: summarizeFileSelection sanitizes readback files', () => {
  const picked = L.summarizeFileSelection([
    { name: 'a.txt', size: 12, type: 'text/plain' },
    { name: '', size: 1 },
    { size: 2 },
    null,
    'x',
  ]);
  assert.equal(picked.length, 1);
  assert.equal(picked[0]!.name, 'a.txt');
  assert.equal(picked[0]!.size, 12);
  assert.equal(picked[0]!.type, 'text/plain');
  assert.equal(L.summarizeFileSelection(undefined).length, 0);
  const neg = L.summarizeFileSelection([{ name: 'b.bin', size: -3 }]);
  assert.equal(neg.length, 1);
  assert.equal(neg[0]!.size, 0);
  assert.equal(neg[0]!.type, '');
});

test('logic: decodeBase64Chunked decodes large payloads chunk-wise', () => {
  const bytes = new Uint8Array(40000);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 251;
  const b64 = Buffer.from(bytes).toString('base64');
  const fakeAtob = (str: string) => Buffer.from(str, 'base64').toString('binary');
  const out = L.decodeBase64Chunked(b64, fakeAtob);
  assert.equal(out.length, bytes.length);
  assert.deepEqual(Array.from(out.slice(0, 10)), Array.from(bytes.slice(0, 10)));
  assert.equal(out[39999], bytes[39999]);
  assert.equal(L.decodeBase64Chunked('', fakeAtob).length, 0);
});

test('sw: upload command wired, DataTransfer assignment, hidden file inputs stay in snapshot', () => {
  const sw = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/sw.js'), 'utf8');
  assert.match(sw, /function pibextUploadPage\(/);
  assert.match(sw, /case 'upload': return cmdUpload\(params\);/);
  assert.match(sw, /hidden && type !== 'file'/);
  assert.match(sw, /new DataTransfer\(\)/);
  assert.match(sw, /el\.files = dt\.files;/);
});

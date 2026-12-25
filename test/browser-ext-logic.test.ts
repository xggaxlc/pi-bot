import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// 扩展的 lib/logic.js 是给经典 service worker 的脚本（挂 globalThis.BrowserExtLogic），
// 这里用 vm 原样执行同一份文件验证纯逻辑，不复制实现。
const here = path.dirname(fileURLToPath(import.meta.url));
const logicSource = ['lib/logic-fields.js', 'lib/logic-snapshot.js', 'lib/logic-interact.js', 'lib/logic.js'].map((f) => fs.readFileSync(path.join(here, '..', 'tools/browser-extension', f), 'utf8')).join('\n');
const sandbox: Record<string, unknown> = { URL };
vm.runInNewContext(logicSource, sandbox);
const L = sandbox.BrowserExtLogic as {
  isPasswordField: (f: Record<string, unknown>) => boolean;
  isSensitiveField: (f: Record<string, unknown> | null | undefined) => boolean;
  SENSITIVE_VALUE_MASK: string;
  elementName: (f: Record<string, unknown>) => string;
  serializeSnapshotElement: (raw: Record<string, unknown>, uid: string) => Record<string, unknown>;
  cssPathFromSegments: (segs: Array<{ tag: string; id?: string; nth?: number }>) => string;
  truncateText: (t: string, max: number) => { text: string; truncated: boolean };
  pushConsoleError: (buf: unknown[], e: unknown, cap?: number) => unknown[];
  backoffDelay: (attempt: number, base?: number, max?: number) => number;
  isSupportedUrl: (u: unknown) => boolean;
  buildWsUrl: (base: string, botId?: string) => string;
  WS_TOKEN_PROTOCOL_PREFIX: string;
  wsTokenProtocol: (token: string) => string;
  decideWorkTabAction: (input: { hasWorkTab?: boolean; tool?: string }) => string;
  scopeKeyForConversation: (conversationId: unknown) => string;
  workTabForScope: (map: unknown, scope: string) => { tabId: number; groupId?: number } | null;
  TAB_GROUP_COLORS: string[];
  sanitizeGroupLabel: (label: unknown) => string;
  groupColorForLabel: (label: unknown) => string;
  needsScrollIntoView: (rect: unknown, viewport: unknown) => boolean;
  fileInputHiddenState: (raw: unknown) => boolean;
  decideTabResolution: (input: unknown) => string;
  classifyCloseTarget: (input: unknown) => string;
  decideCloseAction: (input: unknown) => string;
  shouldUnbindAfterClose: (input: unknown) => boolean;
  isPrivateHost: (host: unknown) => boolean;
  normalizeServerUrl: (input: unknown) => {
    ok: boolean;
    code?: string;
    baseUrl?: string;
    wsUrl?: string;
    insecureLan?: boolean;
    privateHost?: boolean;
  };
  serverAddressLabel: (input: unknown) => string;
  BROWSER_NAME_MAX_LENGTH: number;
  normalizeBrowserName: (input: unknown) => { ok: boolean; name?: string; code?: string };
  pickBrowserBrand: (brands: unknown) => string;
  defaultBrowserName: (userAgentData: unknown) => string;
  buildPairRequestBody: (input: unknown) => {
    instanceId: string;
    password: string;
    label: string;
    baseLabel: string;
  };
  isFileInput: (raw: unknown) => boolean;
  FILE_CHOOSER_MESSAGE: string;
  isInteractiveLabelBarrier: (raw: unknown) => boolean;
  classifyFileChooserPath: (chain: unknown) => {
    blocked: boolean;
    trigger: string;
    accept: string;
    inputId: string;
    disabled: boolean;
  } | null;
  buildFileChooserBlockedResult: (input: unknown) => Record<string, unknown>;
  summarizeFileSelection: (files: unknown) => Array<{ name: string; size: number; type: string }>;
  decodeBase64Chunked: (b64: string, atobFn?: (s: string) => string) => Uint8Array;
  isValueSettableField: (raw: unknown) => boolean;
  stableIdentityForElement: (raw: unknown) => string;
  locatorCssPathForElement: (spec: unknown) => string;
  SNAPSHOT_SOFT_BUDGET_MS: number;
  SNAPSHOT_HARD_BUDGET_MS: number;
  snapshotBudgetState: (elapsedMs: number) => { phase: string; exceeded: boolean };
  mergeFrameSnapshots: (frames: unknown, maxElements?: number) => {
    elements: Array<Record<string, unknown>>;
    frames: Array<{ frameId: number; url: string; reachable: boolean; count: number }>;
    truncated: boolean;
    totalElements: number;
  };
  SNAPSHOT_CHAR_BUDGET: number;
  estimateSnapshotRowChars: (row: unknown) => number;
  snapshotPageWindow: (
    rows: unknown,
    opts?: { offset?: number; limit?: number; budgetChars?: number },
  ) => {
    rows: Array<Record<string, unknown>>;
    offset: number;
    endOffset: number;
    nextOffset: number | null;
    total: number;
    hasMore: boolean;
    budgetLimited: boolean;
    offsetOutOfRange: boolean;
  };
  uidGenerationOf: (uid: unknown) => number | null;
  classifyUidLookup: (
    record: unknown,
    uid: string,
  ) =>
    | { ok: true; locator: Record<string, unknown> }
    | { ok: false; code: 'stale_generation' | 'stale_uid'; generation?: number; current?: number | null };
  applyUidGeneration: (rows: Array<Record<string, unknown>>, generation: number) => Array<Record<string, unknown>>;
  snapshotRowFingerprint: (row: unknown) => string;
  planSnapshotGeneration: (
    previous: unknown,
    rows: unknown,
    counterGeneration?: number,
  ) => { generation: number; reused: boolean; fingerprints: Record<string, string> };
  normalizeOptionText: (value: unknown) => string;
  resolveSelectOption: (
    options: unknown,
    query: unknown,
  ) =>
    | { ok: true; option: { index: number; label: string; value: string; disabled: boolean }; matchedBy: string }
    | {
        ok: false;
        code: string;
        option?: { index: number; label: string; value: string; disabled: boolean };
        index?: number;
        field?: string;
        wanted?: string;
      };
  formatSelectOptions: (options: unknown, max?: number) => { total: number; shown: number; text: string };
  dropdownCommitVerdict: (input: unknown) => { committed: boolean; reason: string };
  findRowMatches: (row: unknown, criteria: unknown) => boolean;
  matchFindRows: (
    rows: unknown,
    criteria: unknown,
    limit?: number,
  ) => {
    matches: Array<Record<string, unknown>>;
    totalMatched: number;
    limited: boolean;
  };
  suggestFindRows: (rows: unknown, criteria: unknown, max?: number) => Array<Record<string, unknown>>;
  summarizeFindRow: (row: unknown) => Record<string, unknown>;
  NEARBY_TEXT_MAX: number;
  nearbyRowText: (value: unknown) => string;
  markDuplicateNames: (rows: unknown) => Array<Record<string, unknown>>;
  FILL_VALUE_FORMATS: Record<string, string>;
  fillValueFormatHint: (type: unknown) => string;
  compareFillValue: (input: unknown) => { ok: boolean; code: string; message: string };
  WAIT_CONDITIONS: string[];
  WAIT_TIMEOUT_DEFAULT_MS: number;
  WAIT_TIMEOUT_MAX_MS: number;
  WAIT_QUIET_DEFAULT_MS: Record<string, number>;
  normalizeWaitCondition: (value: unknown) => string | null;
  clampWaitTimeout: (ms: unknown) => number;
  waitQuietMs: (condition: string, ms: unknown) => number;
  elementReadyVerdict: (facts: unknown) => { ready: boolean; reasons: string[]; coveredBy: string };
  describeElementBlock: (verdict: unknown) => string;
  describeWaitState: (condition: string, sample: unknown) => string;
  waitVerdict: (
    condition: string,
    sample: unknown,
    opts?: { idleMs?: number },
  ) => { done: boolean; reason: string; detail: string };
  normalizeNameForMatch: (value: unknown) => string;
  snapshotAnchorForRow: (row: unknown) => { role: string; name: string; path: string; tag: string; frameId: number };
  reanchorDecision: (
    anchor: unknown,
    rows: unknown,
  ) => {
    ok: boolean;
    code: string;
    matchedBy: string;
    count: number;
    candidateCount: number;
    row?: Record<string, unknown>;
  };
  ACT_ACTIONS: string[];
  ACT_MAX_STEPS: number;
  normalizeActSteps: (
    steps: unknown,
  ) => { ok: boolean; code?: string; message?: string; index?: number; steps?: Array<Record<string, unknown>> };
  actStepSummary: (action: string, result: unknown) => string;
  BROWSER_ERROR_CLASSES: string[];
  classifyBrowserError: (input: unknown) => { errorClass: string; advice: string };
};

const motionSandbox: Record<string, unknown> = {};
vm.runInNewContext(
  fs.readFileSync(path.join(here, '..', 'tools', 'browser-extension', 'lib', 'cursor-motion.js'), 'utf8'),
  motionSandbox,
  { filename: 'cursor-motion.js' },
);
const M = motionSandbox.BrowserExtMotion as {
  planCursorPath: (
    from: { x: number; y: number },
    to: { x: number; y: number },
  ) => {
    points: Array<{ x: number; y: number; atMs: number }>;
    totalMs: number;
    durationMs: number;
    distance: number;
    steps: number;
  };
  CURSOR_MOTION_PARAMS: Record<string, number>;
};

test('logic: password fields are excluded from name/value', () => {
  assert.equal(L.isPasswordField({ tag: 'input', type: 'password' }), true);
  assert.equal(L.isPasswordField({ tag: 'input', type: 'text' }), false);
  assert.equal(L.elementName({ tag: 'input', type: 'password', ariaLabel: '密码', value: 'secret' }), '');
});

test('logic r16: sensitive fields by type/autocomplete/keyword; normal business fields stay readable', () => {
  // 1) type=password
  assert.equal(L.isSensitiveField({ tag: 'input', type: 'password' }), true);
  // 2) autocomplete 精确命中（多 token 也认）
  for (const autocomplete of [
    'current-password',
    'new-password',
    'cc-number',
    'cc-csc',
    'cc-exp',
    'one-time-code',
  ]) {
    assert.equal(L.isSensitiveField({ tag: 'input', type: 'text', autocomplete }), true, autocomplete);
  }
  assert.equal(L.isSensitiveField({ tag: 'input', type: 'text', autocomplete: 'section-blue shipping cc-number' }), true);
  assert.equal(L.isSensitiveField({ tag: 'input', type: 'text', autocomplete: 'cc-exp-month' }), true);
  // 3) name/id/placeholder 整词或连写命中
  const hit = (field: Record<string, unknown>) => L.isSensitiveField({ tag: 'input', type: 'text', ...field });
  for (const nameAttr of ['otp', 'user_mfa', '2fa', 'loginCaptcha', 'cvv', 'billing_cvc', 'ssn', 'passportNo']) {
    assert.equal(hit({ nameAttr }), true, nameAttr);
  }
  for (const nameAttr of ['verification-code', 'verifyCode', 'security_code', 'card-number', 'cardNumber', 'id-card', 'idCard', 'idcard']) {
    assert.equal(hit({ nameAttr }), true, nameAttr);
  }
  assert.equal(hit({ domId: 'cc-number' }), true);
  assert.equal(hit({ placeholder: 'Card number' }), true);
  assert.equal(hit({ placeholder: 'CVV' }), true);
  // `code` 只有在 name/id 里同时有 otp/verify/sms 语义时才算敏感；优惠码/邮编不算
  assert.equal(hit({ nameAttr: 'verificationCode' }), true);
  assert.equal(hit({ nameAttr: 'smsCode' }), true);
  assert.equal(hit({ nameAttr: 'code', domId: 'otp-input' }), true);
  assert.equal(hit({ nameAttr: 'code' }), false, '普通 code 字段不能一律隐藏');
  assert.equal(hit({ nameAttr: 'discount-code' }), false);
  assert.equal(hit({ domId: 'postal_code' }), false);
  assert.equal(hit({ placeholder: 'Enter code' }), false, 'placeholder 里的裸 code 不算');
  // 正常业务字段必须照常可读
  for (const nameAttr of ['phone', 'email', 'name', 'address', 'amount', 'userName', 'shippingAddress', 'totalAmount']) {
    assert.equal(hit({ nameAttr }), false, nameAttr);
  }
  assert.equal(hit({ placeholder: 'Phone number' }), false);
  assert.equal(L.isSensitiveField(null), false);
});

test('logic r16: snapshot masks sensitive values, keeps labels and normal values readable', () => {
  const otp = L.serializeSnapshotElement(
    { tag: 'input', type: 'text', nameAttr: 'otp', labelText: '验证码', value: '123456', segments: [{ tag: 'input', id: 'otp' }] },
    'e1',
  );
  assert.equal(otp.sensitive, true);
  assert.equal(otp.value, '[已隐藏]');
  assert.equal(otp.name, '验证码', '敏感字段的标签保留，便于定位');
  assert.equal(JSON.stringify(otp).includes('123456'), false, '快照不得漏出敏感值');

  const card = L.serializeSnapshotElement(
    { tag: 'input', type: 'text', autocomplete: 'cc-number', value: '4111111111111111' },
    'e2',
  );
  assert.equal(card.value, '[已隐藏]');
  assert.equal(JSON.stringify(card).includes('4111111111111111'), false);

  const phone = L.serializeSnapshotElement(
    { tag: 'input', type: 'tel', nameAttr: 'phone', ariaLabel: '手机号', value: '13800138000' },
    'e3',
  );
  assert.equal(phone.sensitive, undefined);
  assert.equal('value' in phone, false, '普通字段保持原行为（值通过名称回退可读）');
  assert.equal(phone.name, '手机号');
  assert.equal(L.elementName({ tag: 'input', type: 'text', nameAttr: 'amount', value: '99.00' }), '99.00');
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
  assert.equal(row.uid, 'e7');
  assert.equal(row.tag, 'button');
  assert.equal(row.role, 'button');
  assert.equal(row.name, '提交');
  assert.equal(row.type, 'submit');
  assert.equal(row.disabled, false);
  assert.equal(row.readOnly, false);
  assert.equal(row.isValueSettable, false);
  assert.equal(row.identity, 'button|submit|提交|button');
  assert.equal(row.inViewport, true);
  assert.equal('segments' in row, false);
  assert.equal('locatorPath' in row, false);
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

test('logic r16: buildWsUrl never carries token; wsTokenProtocol formats subprotocol', () => {
  assert.equal(L.buildWsUrl('ws://127.0.0.1:3214/api/ext/ws', 'bot-1'), 'ws://127.0.0.1:3214/api/ext/ws?botId=bot-1');
  assert.equal(L.buildWsUrl('http://127.0.0.1:3214'), 'ws://127.0.0.1:3214/api/ext/ws');
  // 旧地址里残留的 ?token= 必须在构造时清掉，不能带进新连接
  const cleaned = L.buildWsUrl('ws://127.0.0.1:3214/api/ext/ws?token=pbt_legacy&x=1');
  assert.equal(cleaned, 'ws://127.0.0.1:3214/api/ext/ws');
  assert.equal(cleaned.includes('token'), false);
  assert.equal(cleaned.includes('pbt_legacy'), false);
  assert.throws(() => L.buildWsUrl('::bad'));
  assert.equal(L.WS_TOKEN_PROTOCOL_PREFIX, 'pibot.token.');
  assert.equal(L.wsTokenProtocol('pbt_abc-123_XYZ'), 'pibot.token.pbt_abc-123_XYZ');
  assert.throws(() => L.wsTokenProtocol('bad token'));
  assert.throws(() => L.wsTokenProtocol(''));
});

test('logic: isSupportedUrl only http/https/about:blank', () => {
  assert.equal(L.isSupportedUrl('https://example.test/a'), true);
  assert.equal(L.isSupportedUrl('http://127.0.0.1:8765/x'), true);
  assert.equal(L.isSupportedUrl('about:blank'), true);
  assert.equal(L.isSupportedUrl('javascript:alert(1)'), false);
  assert.equal(L.isSupportedUrl('file:///etc/passwd'), false);
  assert.equal(L.isSupportedUrl(42), false);
});

function readSwSources(): string {
  // r9 加载适配：按 entry 的 importScripts 顺序拼接（collector 在页面函数首位，与拆分前单文件内相对顺序一致），
  // 既有静态断言仍对同一拼接文本扫描，语义不变；页面函数重复定义/跨文件互调由守卫测试拦截。
  const files = [
    'content/collector.js',
    'sw.js',
    'sw/state.js',
    'sw/groups.js',
    'sw/page-probe.js',
    'sw/upload.js',
    'sw/cursor.js',
    'sw/guard.js',
    'sw/cdp.js',
    'sw/runtime.js',
    'sw/task.js',
    'sw/net.js',
    'sw/emulate.js',
    'sw/cmd-eval.js',
    'sw/nav-wait.js',
    'sw/commands.js',
    'sw/connection.js',
  ];
  return files.map((f) => fs.readFileSync(path.join(here, '..', 'tools/browser-extension', f), 'utf8')).join('\n');
}

test('sw page functions are self-contained (no cross pibext helper calls)', () => {
  // scripting.executeScript 只序列化 func 本身进页面，SW 作用域的辅助函数在页面里不存在；
  // 页面函数互相调用会在真实 Chrome 里静默炸成空结果（mac 冒烟实测踩过）。
  const sw = readSwSources();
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

test('logic: normalizeServerUrl derives ws(s) and enforces https for public hosts', () => {
  const https = L.normalizeServerUrl('https://pi-bot.example.com');
  assert.equal(https.ok, true);
  assert.equal(https.baseUrl, 'https://pi-bot.example.com');
  assert.equal(https.wsUrl, 'wss://pi-bot.example.com/api/ext/ws');
  assert.equal(https.insecureLan, false);

  const publicHttp = L.normalizeServerUrl('http://pi-bot.example.com');
  assert.equal(publicHttp.ok, false);
  assert.equal(publicHttp.code, 'public_http_forbidden');

  for (const url of ['http://127.0.0.1:3214', 'http://localhost:3214/', 'http://192.168.1.5:3214', 'http://10.0.0.8:3214', 'http://172.16.9.9:3214', 'http://example.local']) { // deploy-facts: allow
    const ok = L.normalizeServerUrl(url);
    assert.equal(ok.ok, true, `${url} 应允许`);
    assert.equal(ok.insecureLan, true, `${url} 应提示局域网明文`);
    assert.match(ok.wsUrl!, /^ws:\/\/.*\/api\/ext\/ws$/);
  }
  assert.equal(L.normalizeServerUrl('https://127.0.0.1:3214').wsUrl, 'wss://127.0.0.1:3214/api/ext/ws');
  assert.equal(L.normalizeServerUrl('127.0.0.1:3214').baseUrl, 'http://127.0.0.1:3214');
  assert.equal(L.normalizeServerUrl('').code, 'empty');
  assert.equal(L.normalizeServerUrl('not a url').code, 'invalid_url');
  assert.equal(L.normalizeServerUrl('ws://127.0.0.1:3214/api/ext/ws').code, 'unsupported_protocol');
  assert.equal(L.normalizeServerUrl('http://user:pass@127.0.0.1:3214').code, 'invalid_url');
});

test('logic: serverAddressLabel shows host:port without scheme or path', () => {
  assert.equal(L.serverAddressLabel('http://127.0.0.1:3214'), '127.0.0.1:3214');
  assert.equal(L.serverAddressLabel('https://pi-bot.example.com/'), 'pi-bot.example.com');
  assert.equal(L.serverAddressLabel('127.0.0.1:3214'), '127.0.0.1:3214');
  assert.equal(L.serverAddressLabel(''), '');
  assert.equal(L.serverAddressLabel('ws://127.0.0.1:3214'), '');
});

test('logic: isPrivateHost covers loopback, RFC1918, CGNAT and .local', () => {
  for (const host of ['localhost', 'app.localhost', '127.0.0.1', '10.9.9.9', '192.168.0.9', '172.16.0.1', '172.31.255.255', '100.64.0.1', '169.254.1.1', '::1', '[::1]', 'example.local']) { // deploy-facts: allow
    assert.equal(L.isPrivateHost(host), true, `${host} 应视为私有`);
  }
  for (const host of ['example.com', '8.8.8.8', '172.32.0.1', '100.128.0.1', '192.169.0.1']) {
    assert.equal(L.isPrivateHost(host), false, `${host} 应视为公网`);
  }
});

test('logic: decideTabResolution auto-takes over only when the scope has no binding', () => {
  assert.equal(L.decideTabResolution({ hasWorkTab: true }), 'use');
  assert.equal(L.decideTabResolution({ hasWorkTab: true, hasScope: true, hasExplicitTab: true }), 'reject');
  assert.equal(L.decideTabResolution({ hasWorkTab: true, hasScope: true, hasExplicitTab: true, inScopeGroup: true }), 'use');
  assert.equal(L.decideTabResolution({ hasWorkTab: false, hasScope: true, hasExplicitTab: true }), 'takeover');
  assert.equal(L.decideTabResolution({ hasWorkTab: false, hasScope: true }), 'takeover_active');
  assert.equal(L.decideTabResolution({ hasWorkTab: false, hasScope: false, hasExplicitTab: true, knownGroupCount: 0 }), 'use');
  assert.equal(L.decideTabResolution({ hasWorkTab: false, hasScope: false, hasExplicitTab: true, knownGroupCount: 2 }), 'reject');
  assert.equal(L.decideTabResolution({ hasWorkTab: false, hasScope: false }), 'reject');
  assert.equal(L.decideTabResolution({}), 'reject');
});

test('logic r19a: 别的对话的标签页一律拒绝，不是「用完就接管」', () => {
  // 跨 scope 的 tabId：即使本对话还没绑定，也不许接管（不然就是替别的对话换工作页）。
  assert.equal(L.decideTabResolution({ hasWorkTab: false, hasScope: true, hasExplicitTab: true, inOtherScopeGroup: true }), 'reject_foreign');
  // 已绑定也一样拒。
  assert.equal(L.decideTabResolution({ hasWorkTab: true, hasScope: true, hasExplicitTab: true, inOtherScopeGroup: true }), 'reject_foreign');
  // 本 scope 自己组里的页照常可用；用户自己的页（不属于任何 scope）保留自动接管。
  assert.equal(L.decideTabResolution({ hasWorkTab: false, hasScope: true, hasExplicitTab: true, inScopeGroup: true }), 'use');
  assert.equal(L.decideTabResolution({ hasWorkTab: false, hasScope: true, hasExplicitTab: true, inScopeGroup: false }), 'takeover');
});

test('sw: target tab resolution auto-binds the scope instead of requiring a popup takeover', () => {
  const groups = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/sw/groups.js'), 'utf8');
  assert.match(groups, /L\.decideTabResolution\(/, 'resolveTargetTab 应走纯决策函数');
  assert.match(groups, /bindTabToScope\(/, '自动接管应归组并绑定 scope');
  assert.equal(groups.includes('弹窗接管'), false, '错误文案不得再让人去弹窗接管');
  assert.equal(readSwSources().includes('takeoverActiveTab'), false, '旧的手动接管函数应删除');
  assert.match(groups, /scopeKeyOwningGroup\(/, '归属判断只认 scope 记录');
  assert.equal(groups.includes('knownWorkGroupIds()'), true, '旧版无 scope 的兼容分支还在（只用在没有 scope 时）');
});

test('logic: close target classification only accepts the scope’s own pi-bot group', () => {
  assert.equal(L.classifyCloseTarget({ tabGroupId: -1, scopeGroupId: 7 }), 'user_tab');
  assert.equal(L.classifyCloseTarget({ tabGroupId: 8, scopeGroupId: 7 }), 'other_group');
  assert.equal(L.classifyCloseTarget({ tabGroupId: 7, scopeGroupId: null }), 'no_scope_group');
  assert.equal(L.classifyCloseTarget({ tabGroupId: 7, scopeGroupId: 7 }), 'in_scope_group');
  assert.equal(L.classifyCloseTarget({ tabGroupId: -1, scopeGroupId: null, boundUngrouped: true }), 'in_scope_ungrouped');
  assert.equal(L.classifyCloseTarget({ tabGroupId: -1, scopeGroupId: 7, boundUngrouped: true }), 'in_scope_ungrouped');
  assert.equal(L.classifyCloseTarget({ tabGroupId: -1, scopeGroupId: null, boundUngrouped: false }), 'user_tab');
  assert.equal(L.classifyCloseTarget({ tabGroupId: 8, scopeGroupId: 7, boundUngrouped: true }), 'other_group');
  assert.equal(L.classifyCloseTarget({}), 'user_tab');
});

test('logic: close decision is idempotent for gone tabs and rejects out-of-scope targets', () => {
  assert.equal(
    L.decideCloseAction({ tabExists: false, explicitTab: true, hasWorkTab: false, target: 'user_tab' }),
    'already_closed',
    '用户已关掉的页按已关闭返回',
  );
  assert.equal(
    L.decideCloseAction({ tabExists: true, explicitTab: false, hasWorkTab: false, target: 'in_scope_group' }),
    'no_work_tab',
    '没有绑定工作页时不算错误',
  );
  assert.equal(
    L.decideCloseAction({ tabExists: true, explicitTab: true, hasWorkTab: true, target: 'user_tab' }),
    'reject',
    '用户自己的标签页永不关闭',
  );
  assert.equal(
    L.decideCloseAction({ tabExists: true, explicitTab: true, hasWorkTab: true, target: 'other_group' }),
    'reject',
    '别的对话分组不动',
  );
  assert.equal(
    L.decideCloseAction({ tabExists: true, explicitTab: true, hasWorkTab: true, target: 'in_scope_group' }),
    'close',
  );
  assert.equal(
    L.decideCloseAction({ tabExists: true, explicitTab: false, hasWorkTab: true, target: 'in_scope_ungrouped' }),
    'close',
  );
});

test('logic: closing the bound work tab unbinds its scope, closing another group tab does not', () => {
  assert.equal(L.shouldUnbindAfterClose({ closedTabId: 12, boundTabId: 12 }), true);
  assert.equal(L.shouldUnbindAfterClose({ closedTabId: 13, boundTabId: 12 }), false);
  assert.equal(L.shouldUnbindAfterClose({ closedTabId: 12, boundTabId: null }), false);
  assert.equal(L.shouldUnbindAfterClose({}), false);
});

test('sw: close command is wired to cmdClose', () => {
  const sources = readSwSources();
  assert.match(sources, /case 'close': return cmdClose\(params\);/);
  assert.match(sources, /L\.classifyCloseTarget\(/);
  assert.match(sources, /L\.shouldUnbindAfterClose\(/);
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
  const sw = readSwSources();
  assert.match(sw, /function pibextUploadPage\(/);
  assert.match(sw, /case 'upload': return cmdUpload\(params\);/);
  const collector = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/content/collector.js'), 'utf8');
  assert.match(collector, /hidden && type !== 'file'/);
  assert.match(sw, /new DataTransfer\(\)/);
  assert.match(sw, /el\.files = dt\.files;/);
  assert.match(sw, /not_settable/);
  assert.match(sw, /function pibextCursorMovePage\(/);
  assert.match(sw, /function pibextCursorCleanupPage\(/);
  assert.match(sw, /stopCurrentBrowserTask/);
  assert.match(sw, /mergeFrameSnapshots/);
  assert.match(sw, /requestContentSnapshot/);
  assert.match(sw, /parentOffsetX/);
  assert.match(sw, /tabs\.update\(tab\.id, \{ active: true \}\)/);
  assert.match(sw, /!tab\.active/);
  assert.match(sw, /return await run\(\);/);
  assert.match(sw, /armFileChooserGuardForTab/);
  assert.match(sw, /buildFileChooserBlockedResult/);
  assert.match(sw, /frameX/);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(here, '..', 'tools', 'browser-extension', 'manifest.json'), 'utf8'),
  ) as {
    commands: Record<string, { suggested_key: { default: string } }>;
    content_scripts: Array<{ all_frames?: boolean; js?: string[] }>;
    permissions: string[];
  };
  assert.equal(manifest.commands['pi-bot-stop'].suggested_key.default, 'Alt+Shift+S');
  assert.ok(manifest.content_scripts.some((c) => c.all_frames === true && (c.js || []).includes('content.js')));
  assert.ok(manifest.permissions.includes('webNavigation'));
});

test('logic: isValueSettableField matrix', () => {
  assert.equal(L.isValueSettableField({ tag: 'input', type: 'text' }), true);
  assert.equal(L.isValueSettableField({ tag: 'input', type: '' }), true);
  assert.equal(L.isValueSettableField({ tag: 'input', type: 'email' }), true);
  assert.equal(L.isValueSettableField({ tag: 'input', type: 'password' }), false);
  assert.equal(L.isValueSettableField({ tag: 'input', type: 'file' }), false);
  assert.equal(L.isValueSettableField({ tag: 'input', type: 'checkbox' }), false);
  assert.equal(L.isValueSettableField({ tag: 'input', type: 'number' }), true);
  assert.equal(L.isValueSettableField({ tag: 'textarea', type: '' }), true);
  assert.equal(L.isValueSettableField({ tag: 'select', type: '' }), true);
  assert.equal(L.isValueSettableField({ tag: 'div', contentEditable: true }), true);
  assert.equal(L.isValueSettableField({ tag: 'input', type: 'text', readOnly: true }), false);
  assert.equal(L.isValueSettableField({ tag: 'input', type: 'text', disabled: true }), false);
  assert.equal(L.isValueSettableField({ tag: 'textarea', readOnly: true }), false);
  assert.equal(L.isValueSettableField({ tag: 'button', type: 'submit' }), false);
  assert.equal(L.isValueSettableField(null), false);
});

test('logic: stable identity is deterministic and locator path prefers pierced path', () => {
  const spec = {
    tag: 'input',
    type: 'text',
    role: 'textbox',
    ariaLabel: '名字',
    segments: [
      { tag: 'form', id: 'f1' },
      { tag: 'input', nth: 2 },
    ],
  };
  assert.equal(L.stableIdentityForElement(spec), 'textbox|text|名字|form#f1>input:nth-of-type(2)');
  assert.equal(L.stableIdentityForElement(spec), L.stableIdentityForElement(spec));
  assert.equal(
    L.locatorCssPathForElement({ locatorPath: 'div#host >>> input#x', segments: [{ tag: 'input', id: 'x' }] }),
    'div#host >>> input#x',
  );
  assert.equal(
    L.locatorCssPathForElement({ segments: [{ tag: 'div', id: 'a' }, { tag: 'input', nth: 3 }] }),
    'div#a > input:nth-of-type(3)',
  );
});

test('logic: snapshot budget phases', () => {
  assert.equal(L.SNAPSHOT_SOFT_BUDGET_MS, 1500);
  assert.equal(L.SNAPSHOT_HARD_BUDGET_MS, 3000);
  assert.equal(L.snapshotBudgetState(0).phase, 'within');
  assert.equal(L.snapshotBudgetState(0).exceeded, false);
  assert.equal(L.snapshotBudgetState(1499).phase, 'within');
  assert.equal(L.snapshotBudgetState(1500).phase, 'soft');
  assert.equal(L.snapshotBudgetState(1500).exceeded, true);
  assert.equal(L.snapshotBudgetState(2999).phase, 'soft');
  assert.equal(L.snapshotBudgetState(3000).phase, 'hard');
  assert.equal(L.snapshotBudgetState(Number.NaN).phase, 'within');
});

test('logic: mergeFrameSnapshots aggregates frames, skips passwords, masks sensitive, degrades unreachable', () => {
  const frames = [
    {
      frameId: 0,
      url: 'http://example.test/',
      reachable: true,
      totalElements: 4,
      elements: [
        { tag: 'input', type: 'text', role: 'textbox', ariaLabel: '名字', segments: [{ tag: 'input', id: 'namebox' }], locatorPath: 'input#namebox' },
        { tag: 'input', type: 'password', role: 'textbox', segments: [{ tag: 'input', id: 'pw' }], locatorPath: 'input#pw' },
        {
          tag: 'input',
          type: 'text',
          role: 'textbox',
          nameAttr: 'otp',
          ariaLabel: '验证码',
          value: '123456',
          segments: [{ tag: 'input', id: 'otp' }],
          locatorPath: 'input#otp',
        },
        { tag: 'input', type: 'file', role: 'button', accept: '.txt', segments: [{ tag: 'input', id: 'fu' }], locatorPath: 'input#fu' },
      ],
    },
    {
      frameId: 3,
      url: 'http://example.test/frame',
      reachable: true,
      totalElements: 1,
      elements: [
        { tag: 'button', type: '', role: 'button', text: '框架按钮', segments: [{ tag: 'button' }], locatorPath: 'div > button' },
      ],
    },
    { frameId: 9, url: 'https://other.test/', reachable: false, elements: [] },
  ];
  const merged = L.mergeFrameSnapshots(frames);
  assert.equal(merged.elements.length, 4);
  assert.equal(merged.elements[0].uid, 'e1');
  assert.equal(merged.elements[0].frameId, 0);
  assert.equal('frameUrl' in merged.elements[0], false);
  assert.equal(merged.elements[0].locatorPath, 'input#namebox');
  assert.equal(merged.elements[1].uid, 'e2');
  assert.equal(merged.elements[1].sensitive, true);
  assert.equal(merged.elements[1].value, '[已隐藏]');
  assert.equal(JSON.stringify(merged.elements[1]).includes('123456'), false);
  assert.equal(merged.elements[2].uid, 'e3');
  assert.equal(merged.elements[2].kind, 'file');
  assert.equal(merged.elements[2].accept, '.txt');
  assert.equal(merged.elements[3].uid, 'f3e4');
  assert.equal(merged.elements[3].frameId, 3);
  assert.equal(merged.elements[3].frameUrl, 'http://example.test/frame');
  assert.equal(merged.frames.length, 3);
  assert.equal(merged.frames[1].count, 1);
  assert.equal(merged.frames[2].reachable, false);
  assert.equal(merged.frames[2].count, 0);
  assert.equal(merged.truncated, false);
  const capped = L.mergeFrameSnapshots(frames, 2);
  assert.equal(capped.elements.length, 2);
  assert.equal(capped.truncated, true);
});

test('motion: constants and clamps', () => {
  const params = M.CURSOR_MOTION_PARAMS;
  assert.equal(params.baseMs, 80);
  assert.equal(params.perBitMs, 70);
  assert.equal(params.minMs, 140);
  assert.equal(params.maxMs, 380);
  assert.equal(params.arc, 0.1);
  assert.equal(params.steps, 16);
  assert.equal(params.leanDeg, 9);
  const same = M.planCursorPath({ x: 5, y: 5 }, { x: 5, y: 5 });
  assert.equal(same.totalMs, 0);
  assert.equal(same.points.length, 1);
  const far = M.planCursorPath({ x: 0, y: 0 }, { x: 5000, y: 3000 });
  assert.equal(far.totalMs, 380);
  assert.ok(far.points.length <= 17);
  const near = M.planCursorPath({ x: 0, y: 0 }, { x: 10, y: 4 });
  assert.ok(near.totalMs >= 140 && near.totalMs <= 380);
});

test('motion: path endpoints, monotonic timing, arc deviation, determinism', () => {
  const plan = M.planCursorPath({ x: 0, y: 0 }, { x: 200, y: 0 });
  assert.equal(plan.points[0].x, 0);
  assert.equal(plan.points[0].y, 0);
  assert.equal(plan.points[0].atMs, 0);
  const last = plan.points[plan.points.length - 1];
  assert.equal(last.x, 200);
  assert.equal(last.y, 0);
  assert.equal(last.atMs, plan.totalMs);
  for (let i = 1; i < plan.points.length; i += 1) {
    assert.ok(plan.points[i].atMs >= plan.points[i - 1].atMs);
  }
  const mid = plan.points[Math.floor(plan.points.length / 2)];
  assert.ok(Math.abs(mid.y) > 1, '弧线应偏离直线');
  const again = M.planCursorPath({ x: 0, y: 0 }, { x: 200, y: 0 });
  assert.equal(JSON.stringify(plan), JSON.stringify(again));
});

test('logic: classifyFileChooserPath detects file inputs, non-barrier label controls, and ignores regular controls', () => {
  assert.equal(L.classifyFileChooserPath(null), null);
  assert.equal(L.classifyFileChooserPath([]), null);

  const direct = L.classifyFileChooserPath([{ tag: 'INPUT', type: 'FILE', accept: '.png,.jpg', id: 'avatar', disabled: false }]);
  assert.deepEqual({ ...direct }, {
    blocked: true,
    trigger: 'file_input',
    accept: '.png,.jpg',
    inputId: 'avatar',
    disabled: false,
  });

  const labelDirect = L.classifyFileChooserPath([
    { tag: 'span' },
    { tag: 'label', control: { tag: 'input', type: 'file', accept: '.pdf', id: 'doc', disabled: false } },
    { tag: 'form' },
  ]);
  assert.deepEqual({ ...labelDirect }, {
    blocked: true,
    trigger: 'label_for_file',
    accept: '.pdf',
    inputId: 'doc',
    disabled: false,
  });

  // 按钮在 <label> 内部时属于交互截断：直接点按钮不会激活 <label>.control（若按钮 JS 再调 input.click 由运行时捕获拦截）。
  const buttonInsideLabel = L.classifyFileChooserPath([
    { tag: 'button' },
    { tag: 'label', control: { tag: 'input', type: 'file', accept: '.pdf', id: 'doc', disabled: false } },
  ]);
  assert.equal(buttonInsideLabel, null);

  const linkInsideLabel = L.classifyFileChooserPath([
    { tag: 'a', hasHref: true },
    { tag: 'label', control: { tag: 'input', type: 'file', accept: '.pdf', id: 'doc' } },
  ]);
  assert.equal(linkInsideLabel, null);

  const textLabel = L.classifyFileChooserPath([
    { tag: 'label', control: { tag: 'input', type: 'text', id: 'name' } },
  ]);
  assert.equal(textLabel, null);

  const normalBtn = L.classifyFileChooserPath([{ tag: 'span' }, { tag: 'button' }, { tag: 'body' }]);
  assert.equal(normalBtn, null);

  const res = L.buildFileChooserBlockedResult({
    uid: 'e7',
    hit: { trigger: 'label_for_file', accept: '.txt', inputId: 'file1', disabled: false },
    urlBefore: 'http://127.0.0.1:3214/upload',
  });
  assert.equal(res.uid, 'e7');
  assert.equal(res.clicked, false);
  assert.equal(res.blocked, true);
  assert.equal(res.blockedReason, 'file_chooser');
  assert.equal(res.suggestedTool, 'browser_upload');
  assert.equal(res.message, L.FILE_CHOOSER_MESSAGE);
  assert.match(String(res.message), /browser_upload/);
});

test('file-chooser guard: content.js + file-guard-main.js intercept armed clicks once and never block normal user clicks', () => {
  const contentSrc = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/content.js'), 'utf8');
  const mainGuardSrc = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/content/file-guard-main.js'), 'utf8');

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
    dispatchEvent(ev: { type: string; detail?: unknown }) {
      for (const fn of listeners.get(ev.type) ?? []) fn(ev);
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

  const sharedEnv: Record<string, unknown> = {
    window: fakeWindow,
    document: { getElementById: () => null },
    location: { href: 'http://example.test/' },
    HTMLElement: FakeHTMLElement,
    HTMLInputElement: FakeHTMLInputElement,
    HTMLLabelElement: FakeHTMLLabelElement,
    CustomEvent: FakeCustomEvent,
    DOMException,
    BrowserExtLogic: L,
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
  sharedEnv.globalThis = sharedEnv;

  vm.runInNewContext(mainGuardSrc, sharedEnv, { filename: 'file-guard-main.js' });
  vm.runInNewContext(contentSrc, sharedEnv, { filename: 'content.js' });

  const sendMsg = (msg: Record<string, unknown>) => {
    let reply: Record<string, unknown> | undefined;
    for (const fn of runtimeListeners) {
      fn(msg, {}, (r) => {
        reply = r as Record<string, unknown>;
      });
    }
    return reply;
  };
  const makeClickEvent = (chain: Array<Record<string, unknown>>) => {
    const ev = {
      type: 'click',
      defaultPrevented: false,
      stopped: false,
      immediateStopped: false,
      composedPath: () => chain,
      preventDefault() {
        ev.defaultPrevented = true;
      },
      stopPropagation() {
        ev.stopped = true;
      },
      stopImmediatePropagation() {
        ev.immediateStopped = true;
      },
    };
    return ev;
  };

  // 1) 未布防时：用户自己点文件选择口和调 input.click() 完全放行。
  const userInputEv = makeClickEvent([{ nodeType: 1, tagName: 'INPUT', getAttribute: (k: string) => (k === 'type' ? 'file' : '') }]);
  (fakeWindow.dispatchEvent as (e: unknown) => void)(userInputEv);
  assert.equal(userInputEv.defaultPrevented, false);

  const fileInput = new FakeHTMLInputElement() as unknown as Record<string, unknown> & { click: () => void; showPicker: () => void };
  fileInput.id = 'up1';
  fileInput.type = 'file';
  fileInput.disabled = false;
  fileInput.getAttribute = (k: string) => (k === 'type' ? 'file' : k === 'accept' ? '.png' : '');
  fileInput.click();
  assert.equal(nativeClicks, 1);

  // 2) 布防后命中 capture 阶段 file input：拦截并立即解除布防（一次性），随后用户再点不受影响。
  assert.equal(sendMsg({ type: 'pibext:arm-file-guard', ttlMs: 2000 })?.armed, true);
  const botFileEv = makeClickEvent([
    { nodeType: 1, tagName: 'INPUT', id: 'up1', disabled: false, getAttribute: (k: string) => (k === 'type' ? 'file' : k === 'accept' ? '.png' : '') },
  ]);
  (fakeWindow.dispatchEvent as (e: unknown) => void)(botFileEv);
  assert.equal(botFileEv.defaultPrevented, true);
  assert.equal(botFileEv.stopped, true);
  assert.equal(botFileEv.immediateStopped, true);

  // 一次命中后已自动解除：同一时刻再点不再拦截。
  const afterHitEv = makeClickEvent([
    { nodeType: 1, tagName: 'INPUT', id: 'up1', disabled: false, getAttribute: (k: string) => (k === 'type' ? 'file' : '') },
  ]);
  (fakeWindow.dispatchEvent as (e: unknown) => void)(afterHitEv);
  assert.equal(afterHitEv.defaultPrevented, false);

  const disarmRes1 = sendMsg({ type: 'pibext:disarm-file-guard' });
  assert.equal(disarmRes1?.intercepted, true);
  assert.equal((disarmRes1?.hit as Record<string, unknown>)?.trigger, 'file_input');

  // 3) 布防后命中关联 label。
  sendMsg({ type: 'pibext:arm-file-guard', ttlMs: 2000 });
  const labelEv = makeClickEvent([
    { nodeType: 1, tagName: 'SPAN', getAttribute: () => '' },
    {
      nodeType: 1,
      tagName: 'LABEL',
      control: { nodeType: 1, tagName: 'INPUT', id: 'up1', disabled: false, getAttribute: (k: string) => (k === 'type' ? 'file' : k === 'accept' ? '.pdf' : '') },
      getAttribute: () => '',
    },
  ]);
  (fakeWindow.dispatchEvent as (e: unknown) => void)(labelEv);
  assert.equal(labelEv.defaultPrevented, true);
  const disarmRes2 = sendMsg({ type: 'pibext:disarm-file-guard' });
  assert.equal(disarmRes2?.intercepted, true);
  assert.equal((disarmRes2?.hit as Record<string, unknown>)?.trigger, 'label_for_file');

  // 4) 布防后先点普通按钮（放行），按钮 JS 再调 fileInput.click()（含游离 input）：拦截且不调原生 click。
  sendMsg({ type: 'pibext:arm-file-guard', ttlMs: 2000 });
  const btnEv = makeClickEvent([{ nodeType: 1, tagName: 'BUTTON', getAttribute: () => '' }]);
  (fakeWindow.dispatchEvent as (e: unknown) => void)(btnEv);
  assert.equal(btnEv.defaultPrevented, false, '普通按钮点击必须放行');
  fileInput.click();
  assert.equal(nativeClicks, 1, '布防期间 fileInput.click() 不得走原生 click');
  const disarmRes3 = sendMsg({ type: 'pibext:disarm-file-guard' });
  assert.equal(disarmRes3?.intercepted, true);
  assert.equal((disarmRes3?.hit as Record<string, unknown>)?.trigger, 'js_file_input_click');

  // 5) 伪造 token 的 pibext:file-guard-hit 不得生效；正常 disarm 后用户调用 showPicker / click 照常放行。
  sendMsg({ type: 'pibext:arm-file-guard', ttlMs: 2000 });
  (fakeWindow.dispatchEvent as (e: unknown) => void)(new FakeCustomEvent('pibext:file-guard-hit', { detail: { token: 'forged', trigger: 'js_file_input_click' } }));
  const disarmSpoof = sendMsg({ type: 'pibext:disarm-file-guard' });
  assert.equal(disarmSpoof?.intercepted, false);

  fileInput.click();
  fileInput.showPicker();
  assert.equal(nativeClicks, 2);
  assert.equal(nativeShowPicker, 1);
  assert.equal(nativeOpenPicker, 0);
});

test('logic r8: sanitizeGroupLabel cleans controls, trims, caps at 40, falls back to pi-bot', () => {
  assert.equal(L.sanitizeGroupLabel('  Pi Bot  '), 'Pi Bot');
  const withControls =
    'A' + String.fromCharCode(7) + 'B' + String.fromCharCode(0) + String.fromCharCode(27) + 'C' + String.fromCharCode(127) + 'D';
  assert.equal(L.sanitizeGroupLabel(withControls), 'ABCD');
  assert.equal(L.sanitizeGroupLabel('x'.repeat(50)).length, 40);
  assert.equal(L.sanitizeGroupLabel('a'.repeat(39) + ' b'), 'a'.repeat(39));
  assert.equal(L.sanitizeGroupLabel(''), 'pi-bot');
  assert.equal(L.sanitizeGroupLabel('   '), 'pi-bot');
  assert.equal(L.sanitizeGroupLabel(null), 'pi-bot');
  assert.equal(L.sanitizeGroupLabel(undefined), 'pi-bot');
  assert.equal(L.sanitizeGroupLabel(String.fromCharCode(1, 2, 3)), 'pi-bot');
});

test('logic r8: groupColorForLabel is deterministic and from the tab-group palette', () => {
  const colors = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan'];
  assert.equal(Array.from(L.TAB_GROUP_COLORS).join(','), colors.join(','));
  for (const label of ['Pi Bot', '浏览器冒烟测试', 'pi-bot', '', 'x']) {
    assert.equal(L.groupColorForLabel(label), L.groupColorForLabel(label));
    assert.ok(colors.includes(L.groupColorForLabel(label)), label);
  }
  assert.equal(L.groupColorForLabel(''), L.groupColorForLabel('pi-bot'));
  assert.equal(L.groupColorForLabel('  Pi Bot '), L.groupColorForLabel('Pi Bot'));
});

test('logic r8: needsScrollIntoView viewport containment matrix', () => {
  const vp = { width: 1000, height: 800 };
  assert.equal(L.needsScrollIntoView({ left: 10, top: 10, width: 100, height: 40 }, vp), false);
  assert.equal(L.needsScrollIntoView({ left: 10, top: 900, width: 100, height: 40 }, vp), true);
  assert.equal(L.needsScrollIntoView({ left: -50, top: 10, width: 100, height: 40 }, vp), true);
  assert.equal(L.needsScrollIntoView({ left: 950, top: 10, width: 100, height: 40 }, vp), true);
  assert.equal(L.needsScrollIntoView({ left: 900, top: 760, width: 99, height: 40 }, vp), false);
  assert.equal(L.needsScrollIntoView({ left: 900, top: 760, right: 1001, bottom: 800 }, vp), false);
  assert.equal(L.needsScrollIntoView({ left: 900, top: 760, right: 1002, bottom: 800 }, vp), true);
  assert.equal(L.needsScrollIntoView({ left: 0, top: 0, width: 0, height: 0 }, vp), false);
  assert.equal(L.needsScrollIntoView(null, vp), false);
  assert.equal(L.needsScrollIntoView({ left: 10, top: 10, width: 10, height: 10 }, null), false);
  assert.equal(L.needsScrollIntoView({ left: 10, top: 10, width: 10, height: 10 }, { width: 0, height: 0 }), false);
});

test('logic r8: fileInputHiddenState catches display/visibility/opacity/zero-size', () => {
  const visible = { display: 'block', visibility: 'visible', opacity: '1', width: 10, height: 10 };
  assert.equal(L.fileInputHiddenState(visible), false);
  assert.equal(L.fileInputHiddenState({ ...visible, display: 'none' }), true);
  assert.equal(L.fileInputHiddenState({ ...visible, visibility: 'hidden' }), true);
  assert.equal(L.fileInputHiddenState({ ...visible, visibility: 'collapse' }), true);
  assert.equal(L.fileInputHiddenState({ ...visible, opacity: '0' }), true);
  assert.equal(L.fileInputHiddenState({ ...visible, width: 0 }), true);
  assert.equal(L.fileInputHiddenState({ ...visible, height: 0 }), true);
});

test('logic r8: serializeSnapshotElement passes fileHidden only for hidden file inputs', () => {
  const hidden = L.serializeSnapshotElement(
    { tag: 'input', type: 'file', fileHidden: true, role: 'button', labelText: '传图' },
    'e9',
  );
  assert.equal(hidden.kind, 'file');
  assert.equal(hidden.fileHidden, true);
  const shown = L.serializeSnapshotElement(
    { tag: 'input', type: 'file', fileHidden: false, role: 'button', labelText: '传图' },
    'e9',
  );
  assert.equal('fileHidden' in shown, false);
  const other = L.serializeSnapshotElement(
    { tag: 'input', type: 'text', fileHidden: true, role: 'textbox', labelText: 'x' },
    'e9',
  );
  assert.equal('fileHidden' in other, false);
});

test('logic r8: sw wires per-scope groups, botLabel, scroll-into-view and drop dispatch', () => {
  const sw = readSwSources();
  assert.match(sw, /function ensureTabInWorkGroup\(tab, scope, rawLabel\)/);
  assert.match(sw, /ensureTabInWorkGroup\(tab, scope, params\.botLabel\)/);
  assert.match(sw, /knownWorkGroupIds\(\)/);
  assert.match(sw, /SESSION_SCOPE_GROUPS_KEY/);
  assert.match(sw, /function pibextScrollIntoViewPage/);
  assert.match(sw, /behavior: 'instant'/);
  assert.match(sw, /needsScrollIntoView\(loc\.rect, loc\.viewport\)/);
  assert.match(sw, /scrolledIntoView,/);
  assert.match(sw, /function pibextDropPage/);
  assert.match(sw, /new DragEvent\(types\[i\]/);
  assert.match(sw, /mode: 'drop'/);
  assert.match(sw, /mode: 'input'/);
  const collector = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/content/collector.js'), 'utf8');
  assert.match(collector, /fileHidden: type === 'file'/);
});

test('collector single source r9: one implementation referenced by content_scripts and SW importScripts', () => {
  const collector = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/content/collector.js'), 'utf8');
  const content = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/content.js'), 'utf8');
  const sw = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/sw.js'), 'utf8');
  assert.match(collector, /function pibextSnapshotPage\(opts\)/);
  assert.match(collector, /fileHidden: type === 'file'/);
  assert.equal(content.includes('function collectSnapshot'), false, 'content.js 不得再持 collector 副本（已删函数头）');
  assert.equal(content.includes('fileHidden:'), false, 'content.js 不得再持 collector 实现（已删 fileHidden 输出）');
  assert.equal(sw.includes('function pibextSnapshotPage'), false, 'sw.js 不得再持 collector 副本（走 importScripts 同源）');
  assert.match(sw, /importScripts\('lib\/logic-fields\.js', 'lib\/logic-snapshot\.js', 'lib\/logic-interact\.js', 'lib\/logic\.js', 'lib\/cursor-motion\.js', 'lib\/net-logic\.js', 'content\/collector\.js'/);
  assert.match(content, /pibextSnapshotPage\(msg\.opts/);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(here, '..', 'tools', 'browser-extension', 'manifest.json'), 'utf8'),
  ) as { content_scripts: Array<{ js?: string[] }> };
  const entry = manifest.content_scripts.find((cs) => (cs.js || []).includes('content.js'))!;
  const js = entry.js!;
  assert.ok(js.indexOf('lib/logic.js') < js.indexOf('content/collector.js'), 'logic 应在 collector 之前');
  assert.ok(js.indexOf('content/collector.js') < js.indexOf('content.js'), 'collector 应在 content.js 之前');
});

test('sw split r9: entry imports modules in dependency order, page fn definitions unique across sources', () => {
  const entry = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/sw.js'), 'utf8');
  const m = entry.match(/importScripts\(([^)]*)\)/);
  assert.ok(m, 'entry 应有 importScripts 装配行');
  const args = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  assert.deepEqual(args, [
    'lib/logic-fields.js',
    'lib/logic-snapshot.js',
    'lib/logic-interact.js',
    'lib/logic.js',
    'lib/cursor-motion.js',
    'lib/net-logic.js',
    'content/collector.js',
    'sw/state.js',
    'sw/groups.js',
    'sw/page-probe.js',
    'sw/upload.js',
    'sw/cursor.js',
    'sw/guard.js',
    'sw/cdp.js',
    'sw/runtime.js',
    'sw/task.js',
    'sw/net.js',
    'sw/emulate.js',
    'sw/cmd-eval.js',
    'sw/nav-wait.js',
    'sw/commands.js',
    'sw/connection.js',
  ]);
  const all = readSwSources();
  const names = [...all.matchAll(/function (pibext\w+)\(/g)].map((x) => x[1]);
  assert.ok(names.length >= 10, `expected page functions, got: ${names.join(',')}`);
  assert.equal(names.length, new Set(names).size, `页面函数定义不得在模块间重复：${names.join(',')}`);
});

test('constants alignment r9: storage keys + snapshot markers single-sourced, SW error code inventory locked', () => {
  const popup = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/popup.js'), 'utf8');
  const state = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/sw/state.js'), 'utf8');
  const swAll = readSwSources();
  const grab = (src: string, name: string) => src.match(new RegExp(`${name} = '([^']+)'`))?.[1];
  assert.equal(grab(state, 'LOCAL_SERVER_URL_KEY'), 'pibot:serverUrl');
  assert.equal(grab(popup, 'SERVER_URL_KEY'), 'pibot:serverUrl');
  for (const [name, lit] of [
    ['LOCAL_WS_URL_KEY', 'pibot:wsUrl'],
    ['LOCAL_TOKEN_KEY', 'pibot:token'],
    ['LOCAL_INSTANCE_ID_KEY', 'pibot:instanceId'],
  ] as const) {
    assert.equal(grab(state, name), lit, name);
    assert.equal(state.split(`'${lit}'`).length - 1, 1, `${lit} should appear once in SW state (definition)`);
  }
  assert.equal(popup.split("'pibot:serverUrl'").length - 1, 1, 'pibot:serverUrl should appear once in popup (definition)');
  assert.equal(swAll.includes('pibot:cursorFx'), false, '光标开关存储键应删除');
  // 快照标记字面量挪到了 browser-ext-format.ts（与工具表分开），守卫要覆盖两个文件。
  const plugin = [
    fs.readFileSync(path.join(here, '..', 'src/plugins/browser-ext.ts'), 'utf8'),
    fs.readFileSync(path.join(here, '..', 'src/plugins/browser-ext-format.ts'), 'utf8'),
  ].join('\n');
  assert.match(plugin, /SNAPSHOT_FILE_MARKER = '\[文件控件'/);
  assert.match(plugin, /SNAPSHOT_HIDDEN_MARKER = ' \[隐藏\]'/);
  assert.match(plugin, /SNAPSHOT_SENSITIVE_MARKER = ' \[敏感\]'/);
  assert.match(plugin, /SNAPSHOT_SETTABLE_MARKER = ' \[可填\]'/);
  assert.match(plugin, /SNAPSHOT_READONLY_MARKER = ' \[只读\]'/);
  const codes = [...new Set([...swAll.matchAll(/extError\(\s*'([a-z_]+)'/g)].map((m) => m[1]))].sort();
  assert.deepEqual(codes, [
    'bad_condition',
    'bad_coords',
    'bad_emulate',
    'bad_eval',
    'bad_file_data',
    'bad_filter',
    'bad_key',
    'bad_seq',
    'bad_step',
    'bad_url',
    'cancelled',
    'close_failed',
    'covered',
    'debugger_attach_failed',
    'debugger_busy',
    'debugger_command_failed',
    'debugger_detached',
    'debugger_not_attached',
    'debugger_unavailable',
    'emulate_cleanup_failed',
    'emulate_release_failed',
    'eval_error',
    'eval_timeout',
    'fill_mismatch',
    'missing_criteria',
    'missing_key',
    'missing_selector',
    'missing_uid',
    'multiple_select_unsupported',
    'net_empty',
    'net_not_started',
    'no_active_tab',
    'no_work_tab',
    'not_committed',
    'not_selectable',
    'not_settable',
    'option_disabled',
    'option_not_found',
    'option_out_of_range',
    'out_of_viewport',
    'queued_timeout',
    'screenshot_failed',
    'script_failed',
    'select_disabled',
    'select_not_applied',
    'sensitive_refused',
    'seq_not_found',
    'stale_generation',
    'stale_uid',
    'tab_not_in_group',
    'tab_not_in_scope',
    'timeout',
    'unknown_tool',
    'upload_failed',
  ]);
});

test('r16 wiring: subprotocol token, sensitive fill/read, collector metadata', () => {
  const sw = readSwSources();
  const connection = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/sw/connection.js'), 'utf8');
  const commands = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/sw/commands.js'), 'utf8');
  const collector = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/content/collector.js'), 'utf8');
  assert.match(connection, /L\.buildWsUrl\(wsUrl\)/);
  assert.match(connection, /L\.wsTokenProtocol\(token\)/);
  assert.match(connection, /new WebSocket\(url, protocols\)/);
  assert.equal(sw.includes("searchParams.get('token')"), false);
  assert.match(commands, /L\.isSensitiveField\(loc\.fieldMeta\)/);
  assert.match(commands, /L\.isSensitiveField\(focused\.fieldMeta\)/);
  assert.match(commands, /L\.isSensitiveField\(res\.fieldMeta\)/);
  assert.match(commands, /skippedSensitive: 1/);
  assert.match(collector, /nameAttr: el\.getAttribute\('name'\)/);
  assert.match(collector, /domId: el\.id/);
  assert.match(collector, /autocomplete: el\.getAttribute\('autocomplete'\)/);
  assert.match(collector, /logic\.isSensitiveField\(spec\)/);
  const relay = fs.readFileSync(path.join(here, '..', 'src/runtime/browser-ext-relay.ts'), 'utf8');
  assert.equal(relay.includes("searchParams.get('token')"), false);
  assert.match(relay, /browserExtTokenFromProtocols\(req\.headers\['sec-websocket-protocol'\]\)/);
  assert.match(relay, /handleProtocols/);
});

test('r17 logic: browser name normalize, UA-CH default and pair body carries label/baseLabel', () => {
  assert.equal(L.BROWSER_NAME_MAX_LENGTH, 30);
  const blank = L.normalizeBrowserName('   ');
  assert.equal(blank.ok, false);
  assert.equal(blank.code, 'name_required');
  const missing = L.normalizeBrowserName(null);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'name_required');

  const long = L.normalizeBrowserName('名'.repeat(40));
  assert.equal(long.ok, true);
  assert.equal(Array.from(long.name!).length, 30);

  const spaced = L.normalizeBrowserName('  办公室   Mac 的 Chrome  ');
  assert.equal(spaced.ok, true);
  assert.equal(spaced.name, '办公室 Mac 的 Chrome');

  assert.equal(L.defaultBrowserName(undefined), '浏览器');
  assert.equal(
    L.defaultBrowserName({ platform: 'macOS', brands: [{ brand: 'Chromium', version: '120' }, { brand: 'Google Chrome', version: '120' }] }),
    'macOS · Chrome',
  );
  assert.equal(
    L.defaultBrowserName({ platform: 'Windows', brands: [{ brand: 'Microsoft Edge', version: '120' }] }),
    'Windows · Microsoft Edge',
  );
  assert.equal(L.defaultBrowserName({ platform: 'Linux', brands: [{ brand: 'Brave' }] }), 'Linux · Brave');
  assert.equal(L.defaultBrowserName({ platform: 'Chrome OS', brands: [{ brand: 'Opera' }] }), 'Chrome OS · Opera');
  assert.equal(L.defaultBrowserName({ platform: 'macOS', brands: [{ brand: 'Chromium' }] }), '浏览器');
  assert.equal(L.defaultBrowserName({ brands: [{ brand: 'Google Chrome' }] }), '浏览器');

  const body = L.buildPairRequestBody({
    instanceId: 'inst',
    password: 'pw',
    label: 'macOS · Chrome',
    baseLabel: '旧名字',
  });
  assert.equal(body.instanceId, 'inst');
  assert.equal(body.password, 'pw');
  assert.equal(body.label, 'macOS · Chrome');
  assert.equal(body.baseLabel, '旧名字');
  assert.equal(L.buildPairRequestBody({ instanceId: 'inst' }).baseLabel, '');
  assert.equal(L.buildPairRequestBody(undefined).label, '');
});

test('logic r18: snapshot uid covers the whole page (no 200 cap) and paginates by character budget', () => {
  const specs = Array.from({ length: 260 }, (_, i) => ({
    tag: 'button',
    type: '',
    role: 'button',
    text: `按钮 ${i + 1}`,
    segments: [{ tag: 'button' }],
    locatorPath: `div > button:nth-of-type(${i + 1})`,
  }));
  const merged = L.mergeFrameSnapshots([{ frameId: 0, reachable: true, elements: specs, totalElements: 260 }]);
  assert.equal(merged.elements.length, 260, 'uid 必须覆盖 200 之后的元素');
  assert.equal(merged.elements[243].uid, 'e244', '第 244 个元素也要有 uid');
  assert.equal(merged.truncated, false);

  const rows = merged.elements.map((row, i) => ({ ...row, uid: `e${i + 1}g2` }));
  const page1 = L.snapshotPageWindow(rows, { budgetChars: 600 });
  assert.ok(page1.rows.length > 0 && page1.rows.length < rows.length, `预算应裁剪列表，实际 ${page1.rows.length}`);
  assert.equal(page1.offset, 0);
  assert.equal(page1.nextOffset, page1.rows.length);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.budgetLimited, true);
  assert.equal(page1.rows[0].uid, 'e1g2');

  const page2 = L.snapshotPageWindow(rows, { offset: page1.nextOffset!, budgetChars: 600 });
  assert.equal(page2.rows[0].uid, rows[page1.nextOffset!].uid, 'offset 从下一页的第一个元素开始');
  assert.equal(page2.offset, page1.nextOffset);

  const limited = L.snapshotPageWindow(rows, { limit: 5 });
  assert.equal(limited.rows.length, 5);
  assert.equal(limited.nextOffset, 5);
  assert.equal(limited.hasMore, true);

  const beyond = L.snapshotPageWindow(rows, { offset: 999 });
  assert.equal(beyond.rows.length, 0);
  assert.equal(beyond.offsetOutOfRange, true);
  assert.equal(beyond.hasMore, false);
});

test('logic r18: uid generation reuses identical snapshots and expires old generations', () => {
  const baseRows = [
    { uid: 'e1', tag: 'select', role: 'combobox', name: '国家', locatorPath: 'div > select' },
    { uid: 'e2', tag: 'button', role: 'button', name: '提交', locatorPath: 'div > button' },
  ];
  const first = L.planSnapshotGeneration(null, baseRows);
  assert.equal(first.generation, 1);
  assert.equal(first.reused, false);

  const same = L.planSnapshotGeneration({ generation: 1, fingerprints: first.fingerprints }, baseRows);
  assert.equal(same.generation, 1, '同代重取且身份一致应沿用');
  assert.equal(same.reused, true);

  const changed = baseRows.map((row, i) => (i === 0 ? { ...row, name: '国家/地区' } : row));
  const bumped = L.planSnapshotGeneration({ generation: 1, fingerprints: first.fingerprints }, changed);
  assert.equal(bumped.generation, 2);
  assert.equal(bumped.reused, false);

  const generated = L.applyUidGeneration(baseRows, 3);
  assert.equal(generated[0].uid, 'e1g3');
  assert.equal(generated[1].uid, 'e2g3');
  assert.equal(L.uidGenerationOf('e1g3'), 3);
  assert.equal(L.uidGenerationOf('f2e7g12'), 12);
  assert.equal(L.uidGenerationOf('e1'), null);

  const record = { generation: 2, uids: { e1g2: { cssPath: 'select', frameId: 0 } } };
  const hit = L.classifyUidLookup(record, 'e1g2');
  assert.equal(hit.ok, true);
  const stale = L.classifyUidLookup(record, 'e1g1');
  assert.equal(stale.ok, false);
  assert.equal(!stale.ok && stale.code, 'stale_generation', '旧代 uid 必须判过期');
  const missing = L.classifyUidLookup(record, 'e9g2');
  assert.equal(!missing.ok && missing.code, 'stale_uid');
  const noRecord = L.classifyUidLookup(null, 'e1g1');
  assert.equal(!noRecord.ok && noRecord.code, 'stale_uid');
});

test('logic r18: select option matching priority, disabled rejection, and candidate listing', () => {
  const options = [
    { index: 0, label: '请选择', value: '', disabled: true },
    { index: 1, label: '美国', value: 'US' },
    { index: 2, label: 'United States', value: 'USA' },
    { index: 3, label: ' 中国 ', value: 'CN' },
    { index: 4, label: '中国香港', value: 'HK' },
  ];
  const exact = L.resolveSelectOption(options, { label: '美国' });
  assert.equal(exact.ok, true);
  assert.equal(exact.ok && exact.option.index, 1);
  assert.equal(exact.ok && exact.matchedBy, 'label_exact');

  const normalized = L.resolveSelectOption(options, { label: 'UNITED STATES' });
  assert.equal(normalized.ok, true);
  assert.equal(normalized.ok && normalized.option.index, 2, '大小写/空白归一后精确命中');
  assert.equal(normalized.ok && normalized.matchedBy, 'label_normalized');

  const contains = L.resolveSelectOption(options, { label: '香港' });
  assert.equal(contains.ok, true);
  assert.equal(contains.ok && contains.option.index, 4);
  assert.equal(contains.ok && contains.matchedBy, 'label_contains');

  const byValue = L.resolveSelectOption(options, { value: 'USA' });
  assert.equal(byValue.ok, true);
  assert.equal(byValue.ok && byValue.option.index, 2);
  assert.equal(byValue.ok && byValue.matchedBy, 'value_exact');

  const labelWins = L.resolveSelectOption(options, { label: '美国', value: 'USA' });
  assert.equal(labelWins.ok, true);
  assert.equal(labelWins.ok && labelWins.option.index, 1, 'label 与 value 同时给时 label 优先');

  const disabled = L.resolveSelectOption(options, { label: '请选择' });
  assert.equal(disabled.ok, false);
  assert.equal(!disabled.ok && disabled.code, 'option_disabled');

  const byIndex = L.resolveSelectOption(options, { index: 4 });
  assert.equal(byIndex.ok, true);
  assert.equal(byIndex.ok && byIndex.option.value, 'HK');

  const disabledIndex = L.resolveSelectOption(options, { index: 0 });
  assert.equal(!disabledIndex.ok && disabledIndex.code, 'option_disabled');

  const outOfRange = L.resolveSelectOption(options, { index: 99 });
  assert.equal(!outOfRange.ok && outOfRange.code, 'option_out_of_range');

  const notFound = L.resolveSelectOption(options, { label: '火星' });
  assert.equal(!notFound.ok && notFound.code, 'option_not_found');

  const missing = L.resolveSelectOption(options, {});
  assert.equal(!missing.ok && missing.code, 'missing_selector');

  const list = L.formatSelectOptions(options, 3);
  assert.equal(list.total, 5);
  assert.equal(list.shown, 3);
  assert.match(list.text, /请选择/);
  assert.match(list.text, /等共 5 个/);

  assert.equal(L.dropdownCommitVerdict({ before: '请选择', after: '美国', label: '美国' }).committed, true);
  assert.equal(L.dropdownCommitVerdict({ before: '请选择', after: '请选择', label: '美国' }).committed, false);
  assert.equal(L.dropdownCommitVerdict({ before: '', after: '', label: '美国' }).reason, 'no_display');
});

test('logic r18: browser_find matches by text/role/label/placeholder/testid and suggests near candidates', () => {
  const rows = [
    {
      uid: 'e1g1',
      tag: 'select',
      role: 'combobox',
      name: '国家',
      labelText: '国家',
      ariaLabel: '',
      text: '中国 美国 日本',
      placeholder: '',
      testId: 'country-select',
      disabled: false,
      type: '',
    },
    {
      uid: 'e2g1',
      tag: 'button',
      role: 'button',
      name: '提交订单',
      labelText: '',
      ariaLabel: '',
      text: '提交订单',
      placeholder: '',
      testId: '',
      disabled: false,
      type: '',
    },
    {
      uid: 'e3g1',
      tag: 'input',
      role: 'textbox',
      name: '邮箱',
      labelText: '邮箱',
      ariaLabel: '',
      text: '',
      placeholder: 'you@example.com',
      testId: 'email',
      disabled: false,
      type: 'email',
    },
    {
      uid: 'e4g1',
      tag: 'button',
      role: 'button',
      name: '取消订单',
      labelText: '',
      ariaLabel: '取消',
      text: '取消订单',
      placeholder: '',
      testId: '',
      disabled: false,
      type: '',
    },
  ];
  const byText = L.matchFindRows(rows, { text: '订单' }, 10);
  assert.deepEqual([...byText.matches].map((m) => m.uid), ['e2g1', 'e4g1']);
  assert.equal(byText.totalMatched, 2);

  const byRole = L.matchFindRows(rows, { role: 'textbox' }, 10);
  assert.equal(byRole.matches.length, 1);
  assert.equal(byRole.matches[0].uid, 'e3g1');

  const byLabel = L.matchFindRows(rows, { label: '邮箱' }, 10);
  assert.equal(byLabel.matches[0].uid, 'e3g1');
  const byAria = L.matchFindRows(rows, { label: '取消' }, 10);
  assert.equal(byAria.matches[0].uid, 'e4g1', 'aria-label 也算 label');

  const byPlaceholder = L.matchFindRows(rows, { placeholder: 'example' }, 10);
  assert.equal(byPlaceholder.matches[0].uid, 'e3g1');

  const byTestId = L.matchFindRows(rows, { testid: 'country-select' }, 10);
  assert.equal(byTestId.matches[0].uid, 'e1g1');
  const byTestIdPartial = L.matchFindRows(rows, { testid: 'email' }, 10);
  assert.equal(byTestIdPartial.matches[0].uid, 'e3g1');

  const combined = L.matchFindRows(rows, { role: 'combobox', label: '国家' }, 10);
  assert.equal(combined.matches[0].uid, 'e1g1');

  const zero = L.matchFindRows(rows, { text: '登录' }, 10);
  assert.equal(zero.totalMatched, 0);
  const suggestions = L.suggestFindRows(rows, { role: 'link', text: '取消' }, 3);
  assert.equal(suggestions[0].uid, 'e4g1', '零命中给同文本前缀的相近候选');
  const roleSuggestions = L.suggestFindRows(rows, { role: 'button', label: '不存在' }, 3);
  assert.equal(roleSuggestions.length, 2);
  assert.equal(roleSuggestions[0].role, 'button');

  const capped = L.matchFindRows(rows, { role: 'button' }, 1);
  assert.equal(capped.matches.length, 1);
  assert.equal(capped.totalMatched, 2);
  assert.equal(capped.limited, true);
});

// 页面函数（pibext*）在真实 Chrome 里被序列化进页面执行，这里用最小假 DOM 直接跑同一份源码：
// 原生 select 必须「设值 + 派发 input/change + 回读」而不是去点 option（系统弹层点不到）。
test('page fn r18: native select applies value by index and dispatches input/change, never clicks options', () => {
  const probeSource = fs.readFileSync(
    path.join(here, '..', 'tools/browser-extension', 'sw', 'page-probe.js'),
    'utf8',
  );

  class FakeEvent {
    type: string;
    bubbles: boolean;
    constructor(type: string, init?: { bubbles?: boolean }) {
      this.type = type;
      this.bubbles = init?.bubbles === true;
    }
  }

  const makeSelect = (opts: { disabled?: boolean; multiple?: boolean; selectedIndex?: number } = {}) => {
    const options = [
      { label: '请选择', textContent: '请选择', value: '', disabled: false },
      { label: '美国', textContent: '美国', value: 'US', disabled: false },
      { label: '日本', textContent: '日本', value: 'JP', disabled: false },
      { label: '禁用国家', textContent: '禁用国家', value: 'DISA', disabled: true },
    ];
    const el: Record<string, unknown> = {
      tagName: 'SELECT',
      disabled: opts.disabled === true,
      multiple: opts.multiple === true,
      selectedIndex: opts.selectedIndex ?? 0,
      options,
      events: [] as FakeEvent[],
      attrs: {} as Record<string, string>,
      getAttribute(name: string) {
        const attrs = el.attrs as Record<string, string>;
        return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
      },
      focused: false,
      focus() {
        el.focused = true;
      },
      dispatchEvent(ev: FakeEvent) {
        (el.events as FakeEvent[]).push(ev);
        return true;
      },
    };
    Object.defineProperty(el, 'value', {
      get() {
        const picked = options[el.selectedIndex as number];
        return picked ? picked.value : '';
      },
    });
    return el;
  };

  const select = makeSelect();
  const sandbox: Record<string, unknown> = {
    document: { querySelector: (sel: string) => (String(sel).includes('country') ? select : null) },
    Event: FakeEvent,
    window: {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  };
  vm.runInNewContext(probeSource, sandbox);

  const info = (sandbox.pibextSelectInfoPage as (l: unknown) => Record<string, unknown>)({ cssPath: '#country' });
  assert.equal(info.found, true);
  assert.equal(info.tag, 'select');
  assert.equal(info.role, 'combobox');
  assert.equal(info.value, '');
  assert.equal(info.displayValue, '请选择');
  assert.equal((info.options as unknown[]).length, 4);
  assert.equal((info.options as Array<{ disabled: boolean }>)[3].disabled, true);

  const apply = sandbox.pibextApplySelectPage as (arg: unknown) => Record<string, unknown>;
  const applied = apply({ cssPath: '#country', index: 2 });
  assert.equal(applied.found, true);
  assert.equal(applied.selectedIndex, 2, '必须真的设置 selectedIndex');
  assert.equal(applied.value, 'JP');
  assert.equal(applied.label, '日本');
  assert.equal(select.selectedIndex, 2);
  assert.equal(select.value, 'JP', '页面上的 select.value 必须真的变了');
  assert.equal(select.focused, true);
  const events = select.events as FakeEvent[];
  assert.deepEqual(events.map((e) => e.type), ['input', 'change'], '必须派发 input 和 change');
  assert.ok(events.every((e) => e.bubbles === true), '事件必须 bubbles:true 才能被框架监听器收到');

  // 禁用项：拒绝且不改选择
  const disabled = apply({ cssPath: '#country', index: 3 });
  assert.equal(disabled.disabledOption, true);
  assert.equal(select.selectedIndex, 2, '禁用项不得改变当前选择');

  // 越界：报 missing，不抛
  const missing = apply({ cssPath: '#country', index: 99 });
  assert.equal(missing.missing, true);
  assert.equal(select.selectedIndex, 2);

  // 找不到元素
  assert.equal(apply({ cssPath: '#nope', index: 1 }).found, false);
});

// ---------------------------------------------------------------- r19：等待收敛 / 批量操作 / 重锚

/** vm 里造出来的对象/数组原型不同，deepStrictEqual 会判不等；先过一遍 JSON 再比。 */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

test('logic r19: wait 条件归一化、超时上限与静默窗口默认值', () => {
  assert.deepEqual(plain(L.WAIT_CONDITIONS), ['load', 'networkIdle', 'domSettled', 'elementReady']);
  assert.equal(L.WAIT_TIMEOUT_DEFAULT_MS, 5000);
  assert.equal(L.WAIT_TIMEOUT_MAX_MS, 30000);
  assert.equal(L.normalizeWaitCondition('networkIdle'), 'networkIdle');
  assert.equal(L.normalizeWaitCondition(' networkIdle '), 'networkIdle');
  assert.equal(L.normalizeWaitCondition('idle'), null);
  assert.equal(L.normalizeWaitCondition(undefined), null);
  assert.equal(L.clampWaitTimeout(undefined), 5000);
  assert.equal(L.clampWaitTimeout(999999), 30000);
  assert.equal(L.clampWaitTimeout(50), 200);
  assert.equal(L.clampWaitTimeout(777), 777);
  assert.equal(L.waitQuietMs('networkIdle', undefined), 500);
  assert.equal(L.waitQuietMs('domSettled', undefined), 150);
  assert.equal(L.waitQuietMs('domSettled', 400), 400);
  assert.equal(L.waitQuietMs('load', 400), 0);
});

test('logic r19: 四类 condition 的判定与 reason（含超时状态描述）', () => {
  // load：已加载直接完成，没加载完要说清 readyState
  assert.deepEqual(plain(L.waitVerdict('load', { readyState: 'complete' }, {})), { done: true, reason: 'load', detail: '' });
  const loading = L.waitVerdict('load', { readyState: 'interactive' }, {});
  assert.equal(loading.done, false);
  assert.match(loading.detail, /readyState=interactive/);

  // networkIdle：在飞 > 0 一律不算；归零后必须満静默窗口；超时文案要点出在飞请求
  const busy = L.waitVerdict(
    'networkIdle',
    {
      available: true,
      inflight: 2,
      quietMs: 0,
      pending: [{ url: 'https://x.test/api/slow?ms=3000', method: 'GET', ageMs: 1200 }],
    },
    { idleMs: 500 },
  );
  assert.equal(busy.done, false);
  assert.match(busy.detail, /还有 2 个请求没结束/);
  assert.match(busy.detail, /\/api\/slow\?ms=3000/);
  assert.match(busy.detail, /已 1200ms/);
  assert.equal(L.waitVerdict('networkIdle', { available: true, inflight: 0, quietMs: 120 }, { idleMs: 500 }).done, false);
  assert.deepEqual(plain(L.waitVerdict('networkIdle', { available: true, inflight: 0, quietMs: 620 }, { idleMs: 500 })), {
    done: true,
    reason: 'idle',
    detail: '',
  });
  // 页面没有请求计数时如实说明，不假装精确
  const untracked = L.waitVerdict('networkIdle', { available: false, inflight: 0, quietMs: 0 }, { idleMs: 500 });
  assert.equal(untracked.done, true);
  assert.equal(untracked.reason, 'idle');
  assert.match(untracked.detail, /没有请求计数/);

  // domSettled：必须等到静默窗口满
  assert.equal(L.waitVerdict('domSettled', { quietMs: 40 }, { idleMs: 150 }).done, false);
  assert.match(L.waitVerdict('domSettled', { quietMs: 40 }, { idleMs: 150 }).detail, /最后一次 DOM 变更在 40ms 前/);
  assert.deepEqual(plain(L.waitVerdict('domSettled', { quietMs: 151 }, { idleMs: 150 })), {
    done: true,
    reason: 'settled',
    detail: '',
  });

  // elementReady：禁用/遮挡都算没就绪，文案给出卡在哪一项
  const disabled = { found: true, visible: true, disabled: true, centerInViewport: true, covered: false, name: '提交' };
  const pending = L.waitVerdict('elementReady', { facts: disabled }, {});
  assert.equal(pending.done, false);
  assert.match(pending.detail, /「提交」/);
  assert.match(pending.detail, /禁用/);
  const covered = {
    found: true,
    visible: true,
    disabled: false,
    centerInViewport: true,
    covered: true,
    coveredBy: '<div#mask.mask>「加载中」',
    name: '提交',
  };
  assert.match(L.waitVerdict('elementReady', { facts: covered }, {}).detail, /挡住它的是 <div#mask\.mask>「加载中」/);
  const ready = { found: true, visible: true, disabled: false, centerInViewport: true, covered: false, name: '提交' };
  assert.deepEqual(plain(L.waitVerdict('elementReady', { facts: ready }, {})), { done: true, reason: 'ready', detail: '' });
});

test('logic r19: elementReadyVerdict 逐项给原因（存在/可见/禁用/视口/遮挡）', () => {
  assert.deepEqual(plain(L.elementReadyVerdict({ found: false })), { ready: false, reasons: ['missing'], coveredBy: '' });
  const covered = L.elementReadyVerdict({
    found: true,
    visible: true,
    disabled: false,
    centerInViewport: true,
    covered: true,
    coveredBy: '<div.mask>「提示」',
  });
  assert.deepEqual(plain(covered.reasons), ['covered']);
  assert.match(L.describeElementBlock(covered), /元素中心点被其他元素盖住；挡住它的是 <div\.mask>「提示」/);
  assert.deepEqual(
    plain(
      L.elementReadyVerdict({ found: true, visible: false, disabled: true, centerInViewport: false, covered: false })
        .reasons,
    ),
    ['hidden', 'disabled', 'out_of_view'],
  );
  assert.equal(L.elementReadyVerdict({ found: true, visible: true, disabled: false, centerInViewport: true }).ready, true);
});

test('logic r19: 重锚只接受唯一命中（零命中/多命中都判过期）', () => {
  const anchor = { role: 'button', name: '提交', path: 'div > button:nth-of-type(2)', frameId: 0 };
  const rows = [
    { uid: 'e1g1', role: 'button', name: '提交', locatorPath: 'form > div:nth-of-type(3) > button', frameId: 0 },
    { uid: 'e2g1', role: 'button', name: '取消', locatorPath: 'form > div > button:nth-of-type(2)', frameId: 0 },
  ];
  const one = L.reanchorDecision(anchor, rows);
  assert.equal(one.ok, true);
  assert.equal(one.matchedBy, 'name');
  assert.equal(one.row!.uid, 'e1g1');

  const zero = L.reanchorDecision(anchor, [rows[1]]);
  assert.deepEqual([zero.ok, zero.code, zero.candidateCount], [false, 'no_match', 0]);

  const dup = [...rows, { uid: 'e3g1', role: 'button', name: ' 提交 ', locatorPath: 'section > button', frameId: 0 }];
  const ambiguous = L.reanchorDecision(anchor, dup);
  assert.deepEqual([ambiguous.ok, ambiguous.code, ambiguous.candidateCount], [false, 'ambiguous', 2]);

  // 同名多个时，路径也唯一对上才用
  const byPath = L.reanchorDecision({ ...anchor, path: 'section > button' }, dup);
  assert.equal(byPath.ok, true);
  assert.equal(byPath.matchedBy, 'name+path');
  assert.equal(byPath.row!.uid, 'e3g1');

  // role 不一致不算命中；没有可访问名就不重锚（宁可让 Bot 重取快照）
  assert.equal(L.reanchorDecision(anchor, [{ uid: 'e9g1', role: 'link', name: '提交', locatorPath: 'x > a' }]).code, 'no_match');
  assert.equal(L.reanchorDecision({ role: 'button', name: '', path: 'a' }, rows).code, 'no_match');
  assert.deepEqual(plain(L.snapshotAnchorForRow({ role: 'button', name: '提交', locatorPath: 'a > b', tag: 'button', frameId: 3 })), {
    role: 'button',
    name: '提交',
    path: 'a > b',
    tag: 'button',
    frameId: 3,
  });
});

test('logic r19: normalizeActSteps 校验步数/动作/参数并回带第几步', () => {
  const ok = L.normalizeActSteps([
    { action: 'click', uid: 'e1g1' },
    { action: 'fill', uid: 'e2g1', text: 'x' },
    { action: 'select', uid: 'e3g1', label: '美国' },
    { action: 'press', key: 'Enter' },
    { action: 'scroll', direction: 'down', amount: 300 },
    { action: 'wait', condition: 'networkIdle', timeoutMs: 4000 },
  ]);
  assert.equal(ok.ok, true);
  assert.equal(ok.steps!.length, 6);
  assert.equal(ok.steps![2].uid, 'e3g1');

  assert.equal(L.normalizeActSteps([]).code, 'missing_steps');
  assert.equal(L.normalizeActSteps('nope').code, 'missing_steps');
  const tooMany = L.normalizeActSteps(Array.from({ length: L.ACT_MAX_STEPS + 1 }, () => ({ action: 'press', key: 'Tab' })));
  assert.equal(tooMany.code, 'too_many_steps');
  const badAction = L.normalizeActSteps([{ action: 'click', uid: 'e1' }, { action: 'drag', uid: 'e2' }]);
  assert.equal(badAction.code, 'bad_step');
  assert.equal(badAction.index, 2);
  assert.match(badAction.message!, /第 2 步/);
  assert.equal(L.normalizeActSteps([{ action: 'click' }]).code, 'bad_step');
  assert.match(L.normalizeActSteps([{ action: 'fill', uid: 'e1' }]).message!, /缺 text/);
  assert.match(L.normalizeActSteps([{ action: 'select', uid: 'e1' }]).message!, /label \/ value \/ index/);
  assert.match(L.normalizeActSteps([{ action: 'wait', condition: 'idle' }]).message!, /condition 只能是/);
  assert.match(L.normalizeActSteps([{ action: 'wait', condition: 'elementReady' }]).message!, /需要 uid/);
  assert.equal(L.normalizeActSteps([{ action: 'scroll' }]).code, 'bad_step');
  assert.match(L.normalizeActSteps([{ action: 'press' }]).message!, /缺 key/);
});

test('logic r19: actStepSummary 每步一行，带关键回读与重锚/导航标注', () => {
  assert.equal(
    L.actStepSummary('click', { uid: 'e1g1', changed: { urlChanged: false, textChanged: true } }),
    '已点击 e1g1（可见文本有变化）',
  );
  assert.match(
    L.actStepSummary('click', { uid: 'e2g1', reanchored: true, changed: { urlChanged: false, textChanged: false } }),
    /已点击 e2g1（已按名称重新定位；/,
  );
  assert.match(
    L.actStepSummary('click', { uid: 'e3g1', changed: { urlChanged: true, urlAfter: 'https://x.test/next?q=1' } }),
    /页面已导航到 \/next\?q=1/,
  );
  assert.equal(
    L.actStepSummary('click', { uid: 'e5g1', blocked: true }),
    '未点击 e5g1：是文件选择口，改用 browser_upload',
  );
  assert.equal(
    L.actStepSummary('click', { uid: 'e5g1', blocked: true, uploadUid: 'fc1', capturedInput: true }),
    '未点击 e5g1：是文件选择口（已捕获控件 uid=fc1），改用 browser_upload',
  );
  assert.equal(L.actStepSummary('fill', { uid: 'e4g1', valueLength: 12 }), '已填写 e4g1（12 字符）');
  assert.match(L.actStepSummary('fill', { uid: 'e5g1', skipped: true }), /已跳过 e5g1（敏感字段/);
  assert.equal(L.actStepSummary('select', { uid: 'e6g1', committed: true, selected: { label: '美国' } }), '已选中「美国」');
  assert.equal(
    L.actStepSummary('select', { uid: 'e6g1', committed: false, selected: { label: '美国' } }),
    '已高亮「美国」但未提交',
  );
  assert.equal(L.actStepSummary('press', { key: 'Enter' }), '已按下 Enter');
  assert.equal(L.actStepSummary('hover', { uid: 'e7g1' }), '已悬停 e7g1');
  assert.equal(L.actStepSummary('scroll', { message: '已向下滚动 600 像素。' }), '已向下滚动 600 像素。');
  assert.match(
    L.actStepSummary('wait', { condition: 'networkIdle', elapsedMs: 3520, reason: 'idle' }),
    /等待结束：networkIdle（3520ms，idle）/,
  );
});

test('logic r19: 五类错误分类与可执行建议', () => {
  assert.deepEqual(plain(L.BROWSER_ERROR_CLASSES), ['covered', 'not_committed', 'timeout', 'navigated', 'stale_uid', 'fill_mismatch']);
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['covered', { code: 'covered' }, 'covered'],
    ['not_committed', { code: 'not_committed' }, 'not_committed'],
    ['select_not_applied', { code: 'select_not_applied' }, 'not_committed'],
    ['timeout', { code: 'timeout' }, 'timeout'],
    ['navigated', { code: 'stale_uid', navigated: true }, 'navigated'],
    ['navigated_only', { navigated: true }, 'navigated'],
    ['stale_uid', { code: 'stale_uid' }, 'stale_uid'],
    ['stale_generation', { code: 'stale_generation' }, 'stale_uid'],
  ];
  for (const [label, input, expected] of cases) {
    const got = L.classifyBrowserError(input);
    assert.equal(got.errorClass, expected, label);
    assert.ok(got.advice.length > 8, `${label} 必须给一句可执行建议`);
  }
});

// 页面函数在真实 Chrome 里被序列化进页面执行：这里用最小假 DOM 验证「就绪事实 / 遮挡判定」同一口径。
test('page fn r19: 元素就绪事实与遮挡判定（locate / waitElement 同一口径）', async () => {
  const probeSource = fs.readFileSync(path.join(here, '..', 'tools', 'browser-extension', 'sw', 'page-probe.js'), 'utf8');
  const makeButton = (opts: { disabled?: boolean } = {}) => {
    const attrs: Record<string, string> = {};
    const el: Record<string, unknown> = {
      nodeType: 1,
      tagName: 'BUTTON',
      disabled: opts.disabled === true,
      id: '',
      textContent: '提交',
      innerText: '提交',
      value: '',
      isContentEditable: false,
      getAttribute(name: string) {
        return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
      },
      getBoundingClientRect() {
        return { left: 100, top: 100, width: 80, height: 30, right: 180, bottom: 130 };
      },
      scrollIntoView() {},
      contains(other: unknown) {
        return other === el;
      },
    };
    return el;
  };
  const overlay = {
    nodeType: 1,
    tagName: 'DIV',
    id: 'mask',
    innerText: '加载中',
    textContent: '加载中',
    getAttribute(name: string) {
      return name === 'class' ? 'mask show' : null;
    },
  };
  const button = makeButton();
  let hit: unknown = overlay;
  const sandbox: Record<string, unknown> = {
    window: { innerWidth: 1000, innerHeight: 800, top: { innerWidth: 1000, innerHeight: 800 } },
    document: {
      querySelector: (sel: string) => (String(sel).includes('#submit') ? button : null),
      getElementById: () => null,
      elementFromPoint: () => hit,
      documentElement: {},
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
  };
  vm.runInNewContext(probeSource, sandbox);

  const locate = sandbox.pibextLocatePage as (locator: unknown) => Record<string, unknown>;
  const covered = locate({ cssPath: '#submit' });
  assert.equal(covered.found, true);
  assert.equal(covered.covered, true);
  assert.match(String(covered.coveredBy), /<div#mask\.mask/);
  assert.match(String(covered.coveredBy), /加载中/);
  assert.equal(covered.visible, true);
  assert.equal(covered.disabled, false);
  assert.equal(covered.name, '提交');

  hit = button;
  const clear = locate({ cssPath: '#submit' });
  assert.equal(clear.covered, false);
  assert.equal(clear.coveredBy, '');

  const waitElement = sandbox.pibextWaitElementPage as (arg: unknown) => Promise<Record<string, unknown>>;
  hit = overlay;
  const blockedFacts = await waitElement({ locator: { cssPath: '#submit', noScroll: true }, budgetMs: 0 });
  assert.equal(blockedFacts.found, true);
  assert.equal(blockedFacts.covered, true);
  assert.match(String(blockedFacts.coveredBy), /mask/);
  assert.equal(L.elementReadyVerdict(blockedFacts).ready, false);

  hit = button;
  const readyFacts = await waitElement({ locator: { cssPath: '#submit', noScroll: true }, budgetMs: 0 });
  assert.equal(readyFacts.covered, false);
  assert.equal(L.elementReadyVerdict(readyFacts).ready, true);
});

// 易用性（同名按钮 + fill 回读）：列表每行都有「编辑」，光看 uid+名称模型不知道点第几行；
// fill 只发 Input.insertText、从不回读，「已填写 N 字符」会把截断和日期格式错报成成功。
const sameNameRow = (uid: string, rowText: string): Record<string, unknown> => ({
  uid,
  tag: 'button',
  role: 'button',
  name: '编辑',
  text: '编辑',
  rowText,
  disabled: false,
  type: '',
  inViewport: true,
});

test('ux 1: 同名按钮 find 给「匹配 i/N」与附近行文本', () => {
  const rows = [
    sameNameRow('e1g1', '  张三\n zhangsan@example.com  编辑 '),
    sameNameRow('e2g1', '李四 lisi@example.com 编辑'),
    sameNameRow('e3g1', '王五 wangwu@example.com 编辑'),
  ];
  const res = L.matchFindRows(rows, { text: '编辑' }, 10);
  assert.deepEqual(
    plain(res.matches).map((m) => [m.uid, m.matchIndex, m.matchTotal]),
    [
      ['e1g1', 1, 3],
      ['e2g1', 2, 3],
      ['e3g1', 3, 3],
    ],
  );
  assert.match(String(res.matches[0].nearby), /^张三 zhangsan@example\.com 编辑$/, '换行要一次性清理');
  assert.match(String(res.matches[2].nearby), /王五/);
  // 一条命中也是 1/1，但格式化层只在 gather 后决定要不要打印，纯逻辑照实给。
  const one = L.matchFindRows([sameNameRow('e1g1', '张三')], { text: '编辑' }, 10);
  assert.equal(one.matches[0].matchIndex, 1);
  assert.equal(one.matches[0].matchTotal, 1);
  // limit 截断时 N 仍是真实命中数，序号按文档顺序数。
  const capped = L.matchFindRows(rows, { text: '编辑' }, 2);
  assert.deepEqual(plain(capped.matches).map((m) => m.matchIndex), [1, 2]);
  assert.equal(capped.matches[0].matchTotal, 3);
});

test('ux 1: 附近行文本一次清理 + 40 字上限', () => {
  assert.equal(L.NEARBY_TEXT_MAX, 40);
  assert.equal(L.nearbyRowText('  a\n\n b\t c  '), 'a b c');
  assert.equal(L.nearbyRowText(''), '');
  assert.equal(L.nearbyRowText(null), '');
  assert.equal(Array.from(L.nearbyRowText('行'.repeat(80))).length, 40);
});

test('ux 1: 快照同名标注只对重复 name 打标（唯一名字不加噪音）', () => {
  const marked = L.markDuplicateNames([
    { uid: 'e1g1', name: '编辑' },
    { uid: 'e2g1', name: '编辑' },
    { uid: 'e3g1', name: '保存' },
    { uid: 'e4g1', name: '' },
  ]);
  assert.deepEqual(
    plain(marked).map((r) => [r.dupIndex ?? null, r.dupTotal ?? null]),
    [
      [1, 2],
      [2, 2],
      [null, null],
      [null, null],
    ],
  );
  assert.equal('dupIndex' in marked[2], false, '唯一的 name 不加字段');
});

test('ux 3: fill 回读比对（正常 / 截断 / 日期格式 / 空）', () => {
  const ok = L.compareFillValue({ expected: 'abc', actual: 'abc', type: 'text' });
  assert.equal(ok.ok, true);
  assert.equal(ok.code, '');

  const truncated = L.compareFillValue({ expected: 'abcdef', actual: 'abc', type: 'text' });
  assert.equal(truncated.ok, false);
  assert.equal(truncated.code, 'fill_mismatch');
  assert.match(truncated.message, /期望 6 字符，页面实际只有 3 字符/);
  assert.match(truncated.message, /截断/);

  const date = L.compareFillValue({ expected: '2026/12/13', actual: '2026-12-13', type: 'date' });
  assert.equal(date.ok, false);
  assert.equal(date.code, 'fill_mismatch');
  assert.match(date.message, /YYYY-MM-DD/);
  const okDate = L.compareFillValue({ expected: '2026-12-13', actual: '2026-12-13', type: 'date' });
  assert.equal(okDate.ok, true);

  const empty = L.compareFillValue({ expected: 'hello', actual: '', type: 'text' });
  assert.equal(empty.ok, false);
  assert.match(empty.message, /空的/);

  // contenteditable 带回的行尾换行不算差异
  assert.equal(L.compareFillValue({ expected: '你好', actual: '你好\n', type: '' }).ok, true);

  assert.equal(L.fillValueFormatHint('month'), 'YYYY-MM');
  assert.equal(L.fillValueFormatHint('time'), 'HH:mm');
  assert.equal(L.fillValueFormatHint('datetime-local'), 'YYYY-MM-DDTHH:mm');
  assert.equal(L.fillValueFormatHint('text'), '');
  assert.deepEqual(plain(L.FILL_VALUE_FORMATS).date, 'YYYY-MM-DD');

  // 敏感字段：跳过回执要写明后果；成功回执带元素名称
  assert.match(String(L.actStepSummary('fill', { uid: 'e2g1', skipped: true })), /未填写，提交时该字段会为空/);
  assert.equal(L.actStepSummary('fill', { uid: 'e3g1', name: '邮箱', valueLength: 12 }), '已填写 e3g1「邮箱」（12 字符）');
});

test('ux 6: 快照字符预算按「默认值不打印」重估，同预算能多装元素', () => {
  assert.equal(L.estimateSnapshotRowChars({ uid: 'e1g1', role: 'button', name: '编辑' }), 20);
  assert.equal(L.estimateSnapshotRowChars({ uid: 'e1g1', role: 'button', name: '编辑', disabled: true }), 34);
  const rows = Array.from({ length: 400 }, (_, i) => ({
    uid: `e${i + 1}g1`,
    role: 'button',
    name: `第${i + 1}行的操作按钮`,
  }));
  const win = L.snapshotPageWindow(rows, { budgetChars: L.SNAPSHOT_CHAR_BUDGET });
  // 老估算（固定 24 + 不扣默认标记）同预算下约 150 行；重估后必须明显更多，且绝不能更少。
  assert.ok(win.rows.length >= 190, `9000 字符预算只装了 ${win.rows.length} 个元素`);
  assert.ok(win.rows.length < rows.length, '预算仍要生效（不是无限装）');
});

// 日期/时间控件不吃 Input.insertText：回归护栏钉住「直接赋值 + 派发 input/change + 读回」这条兜底。
test('page fn ux: pibextSetValuePage 赋值并派发 input/change，非法值如实回落', () => {
  const probeSource = fs.readFileSync(path.join(here, '..', 'tools', 'browser-extension', 'sw', 'page-probe.js'), 'utf8');
  const makeSandbox = (accepts: (v: string) => boolean) => {
    const events: string[] = [];
    let stored = '';
    const el = {
      nodeType: 1,
      tagName: 'INPUT',
      focus() {},
      dispatchEvent(ev: { type: string }) {
        events.push(String(ev.type));
        return true;
      },
    };
    Object.defineProperty(el, 'value', {
      get: () => stored,
      set: (v: string) => {
        stored = accepts(String(v)) ? String(v) : '';
      },
    });
    const box: Record<string, unknown> = {
      document: { querySelector: () => el },
      Event: class {
        type: string;
        constructor(type: string) {
          this.type = type;
        }
      },
    };
    vm.runInNewContext(probeSource, box);
    return { box, events };
  };

  const good = makeSandbox((v) => /^\d{4}-\d{2}-\d{2}$/.test(v));
  const set = good.box.pibextSetValuePage as (arg: unknown) => Record<string, unknown>;
  const applied = set({ cssPath: '#birthday', value: '2026-12-13' });
  assert.equal(applied.found, true);
  assert.equal(applied.applied, true);
  assert.equal(applied.value, '2026-12-13');
  assert.deepEqual(plain(good.events), ['input', 'change'], '要派发 input+change，页面框架才认');

  const bad = makeSandbox((v) => /^\d{4}-\d{2}-\d{2}$/.test(v));
  const setBad = bad.box.pibextSetValuePage as (arg: unknown) => Record<string, unknown>;
  const rejected = setBad({ cssPath: '#birthday', value: '2026/12/13' });
  assert.equal(rejected.found, true);
  assert.equal(rejected.applied, false, '非法格式浏览器会置空，必须如实报 applied=false');
  assert.equal(rejected.value, '');
});

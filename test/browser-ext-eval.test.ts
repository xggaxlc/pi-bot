/**
 * 第 22 轮：页面内执行脚本工具 `browser_eval`（第一个高危工具）。
 *
 * 口径（已与用户谈定）：
 *   1. 开关 `browser.allowEval` 默认关闭、`overridable: false`；关着时工具**不注册**（注册表里没有它），
 *      但会话缓存里残留的定义被调用时，执行层要明确报「去 设置 → 浏览器 打开」并给出开关位置；
 *   2. 审批完全走全局安全预设：工具进 `BROWSER_WRITE_TOOLS`（开放=不弹、标准=弹、严格=拒），不另判；
 *   3. 脚本没有长度上限，审批卡完整展示且可滚动；
 *   4. 扩展侧经 CDP `Runtime.evaluate` 执行，异常映射 `eval_error`，无返回值写「(无返回值)」，
 *      返回太长截断并报总长度。
 *
 * 负对照：第 2 个用例先断言关着时注册表里没有 `browser_eval`，再把开关改成 true 用同一条构建路径
 * 断言它出现 —— 实现若无条件注册，第一半立刻红；若无条件不注册，第二半红。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { h, importWeb, renderUi } from './helpers/web.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

// `src/config.ts` 在 import 期读环境，先给它一个临时数据目录（同 browser-capability-policy.test.ts）。
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-browser-eval-'));
process.env.PI_BOT_DATA = dataDir;

const { createBrowserExtPlugin, BROWSER_EXT_DECLARED_TOOL_NAMES } = await import('../src/plugins/browser-ext.js');
const { getSpec, resolveSettings, writeGlobalSettings } = await import('../src/domain/settings.js');
const { isBrowserCapabilityEnabled } = await import('../src/domain/browser-capability.js');
const {
  BROWSER_CAPABILITIES,
  BROWSER_RISK_TAG,
  BROWSER_TOOL_RISK,
  browserToolsOfTier,
} = await import('../src/contracts/browser-capability.js');
const { BROWSER_EVAL_DISABLED_MESSAGE } = await import('../src/plugins/browser-ext-eval.js');
const { BROWSER_WRITE_TOOLS } = await import('../src/runtime/browser-ext/approval.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

type Call = { tool: string; params: Record<string, unknown> };

function buildPlugin(resultRef: { current: Record<string, unknown> }, calls: Call[] = []) {
  const services = {
    browserExtCall: async (input: { tool: string; params: Record<string, unknown> }) => {
      calls.push({ tool: input.tool, params: input.params });
      return { ok: true as const, assetId: 'asset_test', label: '测试浏览器', result: resultRef.current };
    },
  };
  return createBrowserExtPlugin(services as never);
}

function textOf(result: { output: Array<{ type: string; text?: string }> }): string {
  return result.output
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
}

const api = { conversationId: 'dm:eval' } as never;

function withAllowEval<T>(enabled: boolean, run: () => T): T {
  writeGlobalSettings({ 'browser.allowEval': enabled });
  try {
    return run();
  } finally {
    writeGlobalSettings({ 'browser.allowEval': false });
  }
}

// ---------------------------------------------------------------- 开关与注册表

test('allowEval 开关：默认关闭、全局 only（overridable:false）、走既有设置注册表', () => {
  writeGlobalSettings({ 'browser.allowEval': false });
  const spec = getSpec('browser.allowEval')!;
  assert.equal(spec.type, 'boolean');
  assert.equal(spec.default, false, '默认必须是关闭');
  assert.equal(spec.overridable, false, '实例级口径，不允许单 Bot 覆盖');
  assert.equal(spec.group, 'browser');
  assert.equal(resolveSettings().values['browser.allowEval'], false);
  assert.equal(isBrowserCapabilityEnabled('allowEval'), false);

  for (const must of ['不注册', '主世界', '审批', '立刻关掉']) {
    assert.ok(spec.hint.includes(must), `设置项说明里少了「${must}」：${spec.hint}`);
  }

  const capability = BROWSER_CAPABILITIES.find((entry) => entry.id === 'allowEval')!;
  assert.ok(capability, '契约里要有 allowEval 这一项（设置页与注册表共用同一份文案）');
  assert.equal(capability.setting, 'browser.allowEval');
  assert.equal(capability.label, '允许在页面内执行脚本');
  const lines = capability.lines.join('\n');
  for (const must of ['主世界', '发出请求', '页面也能看到', '既有的写入审批', '完整脚本', '不注册', '设置 → 浏览器', '立刻关掉']) {
    assert.ok(lines.includes(must), `开关说明里少了「${must}」：${lines}`);
  }

  writeGlobalSettings({ 'browser.allowEval': true });
  assert.equal(isBrowserCapabilityEnabled('allowEval'), true, '写进设置后立刻判定为开');
  writeGlobalSettings({ 'browser.allowEval': false });
  assert.equal(isBrowserCapabilityEnabled('allowEval'), false, '关回去也立刻生效');
});

test('关着时 browser_eval 不在注册表里；打开后才注册（负对照：同一构建路径两种开关状态）', () => {
  const offNames = withAllowEval(false, () =>
    buildPlugin({ current: {} }).tools!.map((tool) => tool.name),
  );
  assert.equal(offNames.includes('browser_eval'), false, `关着时注册表里不该有 browser_eval：${offNames.join(',')}`);
  // 其余浏览器工具在关着时照常注册（开关只管这一个新工具，不误伤存量）。
  assert.ok(offNames.includes('browser_snapshot'));
  assert.ok(offNames.includes('browser_emulate'));

  const onNames = withAllowEval(true, () =>
    buildPlugin({ current: {} }).tools!.map((tool) => tool.name),
  );
  assert.ok(onNames.includes('browser_eval'), `开关打开后 browser_eval 必须进注册表：${onNames.join(',')}`);
});

test('打开后：browser_eval 是高危档、描述合规、延迟载入、参数说明写清无长度上限', () => {
  const plugin = withAllowEval(true, () => buildPlugin({ current: {} }));
  const tool = plugin.tools!.find((entry) => entry.name === 'browser_eval')!;
  assert.ok(tool, '开关打开后必须能找到 browser_eval');
  const registeredBrowser = (plugin.tools ?? []).map((item) => item.name).filter((name) => name.startsWith('browser_'));
  assert.deepEqual(
    [...registeredBrowser].sort(),
    [...BROWSER_EXT_DECLARED_TOOL_NAMES].sort(),
    '静态声明清单必须与开关打开时注册的浏览器工具恰好一致（含被开关控制的 browser_eval）',
  );
  assert.ok(BROWSER_EXT_DECLARED_TOOL_NAMES.includes('browser_eval'), '静态声明清单必须包含 browser_eval（关着时标签孤儿检查靠它）');

  assert.equal(BROWSER_TOOL_RISK['browser_eval'], 'dangerous');
  assert.deepEqual(browserToolsOfTier('dangerous'), ['browser_eval'], '高危档由 browser_eval 填上');
  assert.equal(tool.deferred, true, '延迟工具：先 tool_search 再调');

  const description = tool.description ?? '';
  assert.ok(description.startsWith(BROWSER_RISK_TAG['dangerous']), `描述要带高危前缀：${description}`);
  assert.equal(description.includes('\n'), false, '描述单行');
  assert.ok(Array.from(description).length <= 90, `描述 ${Array.from(description).length} 字，超过 90：${description}`);
  for (const must of ['主世界', '页面能看到', 'JSON', '不可序列化', '错误与行号', '超时']) {
    assert.ok(description.includes(must), `描述里少了「${must}」：${description}`);
  }

  const schemaText = JSON.stringify(tool.parameters ?? {});
  for (const must of ['没有长度上限', '主世界', '发请求', 'JSON', 'eval_timeout']) {
    assert.ok(schemaText.includes(must), `参数说明里少了「${must}」：${schemaText}`);
  }
});

test('审批完全走全局预设：browser_eval 在 BROWSER_WRITE_TOOLS 里（开放不弹/标准弹/严格拒由预设决定）', () => {
  assert.equal(BROWSER_WRITE_TOOLS.has('browser_eval'), true);
  // 只读工具不进这个集合（对照组，证明集合本身有区分度而不是误把全部工具塞进去）。
  assert.equal(BROWSER_WRITE_TOOLS.has('browser_snapshot'), false);
  assert.equal(BROWSER_WRITE_TOOLS.has('browser_emulate'), false, '设备模拟按口径不弹审批，不进写集合');
});

// ---------------------------------------------------------------- 工具执行层

test('残留调用：工具注册后关掉开关，再次调用被拒并给出开关位置，扩展不被下发命令', async () => {
  const calls: Call[] = [];
  // 先在「开」的状态下构建插件（工具进注册表），再关开关 —— 模拟会话已缓存工具定义、用户中途关开关。
  const plugin = withAllowEval(true, () => buildPlugin({ current: { tabId: 42, hasValue: true, valueText: '2' } }, calls));
  const tool = plugin.tools!.find((entry) => entry.name === 'browser_eval')!;
  assert.ok(tool);

  writeGlobalSettings({ 'browser.allowEval': false });
  try {
    const result = await tool.execute({ script: '1+1' }, api, {} as never);
    assert.equal(result.isError, true);
    const text = textOf(result);
    assert.equal(text, BROWSER_EVAL_DISABLED_MESSAGE);
    assert.match(text, /设置 → 浏览器 → 允许在页面内执行脚本/);
    assert.deepEqual(calls, [], '开关关着时绝不能把命令下发给扩展');
  } finally {
    writeGlobalSettings({ 'browser.allowEval': false });
  }
});

test('工具执行：正常返回把 JSON 值带回、无返回值写 (无返回值)、不可序列化说明原因、超长报总长度', async () => {
  const calls: Call[] = [];
  const resultRef = { current: {} as Record<string, unknown> };
  // 注册与执行都要在开关打开期间（执行层每次调用都会复检开关）。
  writeGlobalSettings({ 'browser.allowEval': true });
  const plugin = buildPlugin(resultRef, calls);
  const tool = plugin.tools!.find((entry) => entry.name === 'browser_eval')!;

  resultRef.current = { tabId: 42, hasValue: true, valueText: '2', truncated: false, totalChars: 1 };
  const ok = await tool.execute({ script: '1+1' }, api, {} as never);
  assert.equal(ok.isError, undefined, textOf(ok));
  assert.match(textOf(ok), /返回值（JSON）：2/);
  assert.deepEqual(calls[0]!.tool, 'eval');
  assert.deepEqual(calls[0]!.params, { script: '1+1', tabId: undefined, assetId: undefined });

  resultRef.current = { tabId: 42, hasValue: false, valueText: null, truncated: false, totalChars: 0 };
  const none = await tool.execute({ script: 'document.title = "x"' }, api, {} as never);
  assert.match(textOf(none), /\(无返回值\)/);

  resultRef.current = {
    tabId: 42,
    hasValue: true,
    valueText: null,
    truncated: false,
    totalChars: 0,
    unserializableReason: '返回值类型 function 无法序列化为 JSON',
  };
  const unserializable = await tool.execute({ script: '() => 1' }, api, {} as never);
  assert.match(textOf(unserializable), /无法序列化为 JSON/);
  assert.match(textOf(unserializable), /function/);

  resultRef.current = {
    tabId: 42,
    hasValue: true,
    valueText: 'x'.repeat(20000),
    truncated: true,
    totalChars: 25002,
  };
  const long = await tool.execute({ script: '"x".repeat(25000)' }, api, {} as never);
  assert.match(textOf(long), /已截断/);
  assert.match(textOf(long), /共 25002 字符/);
  writeGlobalSettings({ 'browser.allowEval': false });
});

test('工具执行：空 script 在平台侧就拒绝，不下发命令（长度上限仍不存在，只是空的没法跑）', async () => {
  const calls: Call[] = [];
  writeGlobalSettings({ 'browser.allowEval': true });
  const plugin = buildPlugin({ current: {} }, calls);
  const tool = plugin.tools!.find((entry) => entry.name === 'browser_eval')!;
  for (const args of [{}, { script: '' }, { script: '   ' }]) {
    const result = await tool.execute(args, api, {} as never);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(textOf(result), /缺少 script/);
  }
  assert.deepEqual(calls, []);
  writeGlobalSettings({ 'browser.allowEval': false });
});

// ---------------------------------------------------------------- 命令层（sw/cmd-eval.js 原样加载）

const cmdEvalSource = fs.readFileSync(
  path.join(repoRoot, 'tools/browser-extension/sw/cmd-eval.js'),
  'utf8',
);

interface EvalCall {
  tabId: number;
  method: string;
  params: Record<string, unknown>;
}

/**
 * 用桩依赖加载真命令层文件：只替换 cdpSend 的回执，其余（参数、映射、截断）跑真代码。
 * options.timeoutMs：给 currentTask 一个假时钟上的 deadlineAt（offset 假时钟，随真实时间推进），
 *   命令层算出的 timeout 应精确等于该值附近；options.cdpSendImpl：完全接管假 CDP 行为
 *   （永不返回 / 到点以 Internal error 拒绝）。sessionEvents 记录会话的 acquire/release，
 *   断言超时后会话确实在 finally 里释放。
 */
function loadCmdEval(
  nextResponse: () => unknown,
  options: {
    timeoutMs?: number;
    cdpSendImpl?: (tabId: number, method: string, params: Record<string, unknown>) => Promise<unknown>;
  } = {},
) {
  const calls: EvalCall[] = [];
  const sessionEvents: string[] = [];
  const sandbox: Record<string, unknown> = {
    // vm 新上下文没有宿主计时器，命令层的本地竞速需要它们（真实 SW 里有）。
    setTimeout,
    clearTimeout,
    currentTask: null,
    extError: (code: string, message: string) => {
      const err = new Error(message) as Error & { extCode: string };
      err.extCode = code;
      return err;
    },
    resolveTargetTab: async () => ({ id: 42 }),
    cdpWithSession: async (_tabId: number, _owner: string, task: () => Promise<unknown>) => {
      sessionEvents.push('acquire');
      try {
        return await task();
      } finally {
        sessionEvents.push('release');
      }
    },
    cdpSend: async (tabId: number, method: string, params: Record<string, unknown>) => {
      calls.push({ tabId, method, params });
      if (options.cdpSendImpl) return options.cdpSendImpl(tabId, method, params);
      return nextResponse();
    },
  };
  if (options.timeoutMs != null) {
    const realBase = Date.now();
    const fakeBase = 1_700_000_000_000;
    sandbox['currentTask'] = { deadlineAt: fakeBase + options.timeoutMs };
    sandbox['Date'] = { now: () => fakeBase + (Date.now() - realBase) };
  }
  vm.runInNewContext(cmdEvalSource, sandbox, { filename: 'tools/browser-extension/sw/cmd-eval.js' });
  const cmdEval = sandbox['cmdEval'] as (params: Record<string, unknown>) => Promise<any>;
  assert.equal(typeof cmdEval, 'function', 'cmd-eval.js 应定义 cmdEval');
  return { cmdEval, calls, sessionEvents };
}

/** vm 里造出来的对象原型在另一个 realm，deepEqual 前先拍平。 */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

test('命令层正常返回：Runtime.evaluate 的参数精确（awaitPromise/returnByValue/userGesture:false、无期限时不带 timeout），结果按 JSON 回传', async () => {
  const { cmdEval, calls } = loadCmdEval(() => ({ result: { type: 'number', value: 2 } }));
  const wire = await cmdEval({ script: '1+1' });
  assert.deepEqual(plain(wire), { tabId: 42, hasValue: true, valueText: '2', truncated: false, totalChars: 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.tabId, 42);
  assert.equal(calls[0]!.method, 'Runtime.evaluate');
  // userGesture 必须 false：不模拟用户手势，也不靠它承诺能过弹窗/剪贴板类限制。
  assert.deepEqual(plain(calls[0]!.params), {
    expression: '1+1',
    awaitPromise: true,
    returnByValue: true,
    userGesture: false,
  });
  assert.equal('timeout' in calls[0]!.params, false, '老平台不带 deadlineAt 时不传 timeout，保持原行为');
});

test('命令层执行期限：currentTask.deadlineAt 的剩余时间原样传给 Runtime.evaluate 的 timeout', async () => {
  const { cmdEval, calls } = loadCmdEval(() => ({ result: { type: 'number', value: 2 } }), { timeoutMs: 30_000 });
  await cmdEval({ script: '1+1' });
  const timeout = calls[0]!.params['timeout'];
  assert.equal(typeof timeout, 'number');
  assert.ok((timeout as number) > 29_000 && (timeout as number) <= 30_000, `timeout 应为剩余期限附近：${timeout}`);
});

test('命令层执行超时（同步死循环）：CDP 到点以 Internal error 中止 → 映射 eval_timeout 并释放会话', async () => {
  // 真机（Chrome 158）实测：同步死循环 + timeout 到点后 sendCommand 以 Internal error 拒绝。
  const { cmdEval, calls, sessionEvents } = loadCmdEval(() => ({ result: { type: 'number', value: 2 } }), {
    timeoutMs: 150,
    cdpSendImpl: (_tabId, _method, params) =>
      new Promise((_resolve, reject) => {
        setTimeout(
          () => reject(Object.assign(new Error('Runtime.evaluate 失败：Internal error'), { extCode: 'debugger_command_failed' })),
          params['timeout'] as number,
        );
      }),
  });
  const startedAt = Date.now();
  let caught: any;
  try {
    await cmdEval({ script: 'while (true) {}' });
  } catch (err) {
    caught = err;
  }
  const elapsedMs = Date.now() - startedAt;
  assert.equal(caught?.extCode, 'eval_timeout', `到点中止必须映射 eval_timeout，实际：${caught?.message}`);
  assert.ok(elapsedMs >= 100 && elapsedMs < 3_000, `应在期限附近中止而不是等到宽限/无限等：${elapsedMs}ms`);
  assert.equal(typeof calls[0]!.params['timeout'], 'number', '期限必须传进 Runtime.evaluate');
  assert.deepEqual(sessionEvents, ['acquire', 'release'], '超时后会话必须在 finally 里释放');
});

test('命令层执行超时（未 settle 的 Promise）：假 CDP 永不返回 → 本地竞速在期限附近中止并释放会话（负对照：去掉 timeout 链路本例会挂死）', async () => {
  // 真机实测 CDP timeout 打不断未 settle 的 Promise：无限等的防线是本地竞速。
  // 负对照：删掉 evalCdpEvaluate 的 timeout 传参+竞速后，假 CDP 永不返回 → 本例永远不 settle（外层 timeout 跑红）。
  const { cmdEval, calls, sessionEvents } = loadCmdEval(() => ({ result: { type: 'number', value: 2 } }), {
    timeoutMs: 120,
    cdpSendImpl: () => new Promise(() => {}),
  });
  const startedAt = Date.now();
  let caught: any;
  try {
    await cmdEval({ script: 'new Promise(() => {})' });
  } catch (err) {
    caught = err;
  }
  const elapsedMs = Date.now() - startedAt;
  assert.equal(caught?.extCode, 'eval_timeout', `永不返回必须被期限中止，实际：${caught?.message}`);
  assert.ok(elapsedMs >= 120 && elapsedMs < 4_000, `假时钟期限 120ms 应在宽限内中止：${elapsedMs}ms`);
  const timeout = calls[0]!.params['timeout'] as number;
  assert.ok(timeout > 0 && timeout <= 120, `timeout 应传剩余期限：${timeout}`);
  assert.deepEqual(sessionEvents, ['acquire', 'release'], '本地竞速超时后会话必须在 finally 里释放');
});

test('命令层异常映射：exceptionDetails → eval_error，错误信息原样带回', async () => {
  const { cmdEval } = loadCmdEval(() => ({
    result: { type: 'object', subtype: 'error', className: 'Error', description: 'Error: boom\n    at <anonymous>:1:7' },
    exceptionDetails: {
      text: 'Uncaught',
      exception: { type: 'object', subtype: 'error', description: 'Error: boom\n    at <anonymous>:1:7' },
      lineNumber: 0,
      columnNumber: 6,
    },
  }));
  let caught: any;
  try {
    await cmdEval({ script: 'throw new Error("boom")' });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, '脚本抛错必须以异常形式回给上层，不能当成功返回');
  assert.equal(caught.extCode, 'eval_error');
  assert.match(String(caught.message), /boom/);
  assert.match(String(caught.message), /1:7/, '错误信息里要带行号线索');
});

test('命令层无返回值：undefined → hasValue=false（平台层据此写 (无返回值)）', async () => {
  const { cmdEval } = loadCmdEval(() => ({ result: { type: 'undefined' } }));
  const wire = await cmdEval({ script: 'window.__x = 1' });
  assert.deepEqual(plain(wire), { tabId: 42, hasValue: false, valueText: null, truncated: false, totalChars: 0 });
});

test('命令层不可序列化：函数返回值如实说明类型，不假装回了值', async () => {
  const { cmdEval } = loadCmdEval(() => ({
    result: { type: 'function', className: 'Function', description: 'function () { return 1; }' },
  }));
  const wire = await cmdEval({ script: '() => 1' });
  assert.equal(wire.hasValue, true);
  assert.equal(wire.valueText, null);
  assert.match(String(wire.unserializableReason), /无法序列化为 JSON/);
  assert.match(String(wire.unserializableReason), /function/);
});

test('命令层不可序列化：NaN/Infinity/-0/BigInt 带上 CDP 的 unserializableValue 原文，不止说「无法序列化」', async () => {
  // 真机 CDP 形状：这类值没有 `value`，原文在 `unserializableValue`（如 "NaN"、"-0"、"10n"）。
  const cases: Array<{ result: Record<string, unknown>; uv: string; source: string }> = [
    { result: { type: 'number', unserializableValue: 'NaN', description: 'NaN' }, uv: 'NaN', source: 'NaN' },
    { result: { type: 'number', unserializableValue: 'Infinity', description: 'Infinity' }, uv: 'Infinity', source: 'Infinity' },
    { result: { type: 'number', unserializableValue: '-Infinity', description: '-Infinity' }, uv: '-Infinity', source: '-Infinity' },
    { result: { type: 'number', unserializableValue: '-0', description: '-0' }, uv: '-0', source: '-0' },
    { result: { type: 'bigint', unserializableValue: '10n', description: '10n' }, uv: '10n', source: '10n' },
  ];
  for (const entry of cases) {
    const { cmdEval } = loadCmdEval(() => ({ result: entry.result }));
    const wire = await cmdEval({ script: entry.source });
    assert.equal(wire.hasValue, true, entry.uv);
    assert.equal(wire.valueText, null, `不可序列化值不能假装回了值：${entry.uv}`);
    assert.match(String(wire.unserializableReason), /无法序列化为 JSON/, entry.uv);
    assert.ok(
      String(wire.unserializableReason).includes(`unserializableValue: ${entry.uv}`),
      `${entry.uv} 的原因必须带 unserializableValue 原文：${wire.unserializableReason}`,
    );
  }
});

test('命令层超长截断：按 20000 字符截断并报总长度（JSON 文本长度）', async () => {
  const value = 'x'.repeat(25000);
  const { cmdEval } = loadCmdEval(() => ({ result: { type: 'string', value } }));
  const wire = await cmdEval({ script: '"x".repeat(25000)' });
  // JSON.stringify 后多一对引号：总长 = 25002，只显示前 20000。
  assert.equal(wire.truncated, true);
  assert.equal(wire.totalChars, 25002);
  assert.equal(String(wire.valueText).length, 20000);
  assert.equal(String(wire.valueText).startsWith('"xxx'), true);
});

test('命令层空 script：bad_eval 拒绝且不碰 CDP', async () => {
  const { cmdEval, calls } = loadCmdEval(() => ({ result: { type: 'number', value: 1 } }));
  let caught: any;
  try {
    await cmdEval({ script: '   ' });
  } catch (err) {
    caught = err;
  }
  assert.equal(caught?.extCode, 'bad_eval');
  assert.deepEqual(calls, []);
});

// ---------------------------------------------------------------- 审批卡渲染

const { SafetyApprovalCard } = await importWeb<{ SafetyApprovalCard: any }>('features/board/SafetyApprovalCard');

test('审批卡：browser_eval 的脚本完整展示且限高滚动（长脚本的尾部标记必须出现）', async () => {
  const tailMarker = 'TAILMARKER_EVAL_END';
  const script = `(() => { const s = '${'a'.repeat(12000)}'; return document.title + '${tailMarker}'; })()`;
  const approval = {
    id: 'ap-eval',
    botId: 'bot-eval',
    tool: 'browser_eval',
    capability: 'extension.tool.write',
    args: { script },
    reason: '浏览器写操作：browser_eval',
    createdAt: 1_800_000_000_000,
  };
  const html = await renderUi(
    h(SafetyApprovalCard, { approval, botName: '豆见', onDecide: async () => {} }),
  );
  assert.ok(html.includes('页面内执行的脚本'), '审批卡要有脚本区标题');
  assert.ok(html.includes('a'.repeat(1000)), '脚本中段不能被截掉');
  // 只锁脚本框那一段：尾部标记在脚本 <pre> 里、该段带限高滚动类（旧断言只看整页，参数 JSON 里也有一份，抓不住撑爆）。
  const tailIndex = html.indexOf(tailMarker);
  assert.ok(tailIndex >= 0, `长脚本尾部不能被截断（脚本共 ${script.length} 字符）`);
  const scriptBox = html.slice(html.lastIndexOf('<pre', tailIndex), html.indexOf('</pre>', tailIndex));
  assert.ok(scriptBox.includes(tailMarker), '尾部标记必须落在脚本框这一段里');
  assert.ok(scriptBox.includes('overflow-auto'), '脚本框要可滚动');
  assert.ok(scriptBox.includes('max-h-[40vh]'), '脚本框要限高滚动而不是把卡片无限撑长');
  // 折叠+省略后脚本全文只能出现一次：参数详情不再重复整段脚本（未修复时整页会出现两份）。
  assert.equal(html.split(tailMarker).length - 1, 1, '脚本尾部标记整页只应出现一次（脚本框），参数 JSON 不许重复脚本');
  assert.ok(scriptBox.includes('a'.repeat(1000)), '脚本中段必须落在脚本框这一段里（纯 a 串本身无法计数，用所在段断言）');
  // 详细参数默认折叠，且参数区同样限高滚动。
  const detailsTag = html.match(/<details[^>]*>/)?.[0] ?? '';
  assert.ok(detailsTag, '要有详细参数的 details');
  assert.equal(/\bopen(?=[\s=>])/.test(detailsTag), false, `browser_eval 的参数详情应默认折叠：${detailsTag}`);
  assert.ok((html.match(/max-h-\[40vh\]/g) ?? []).length >= 2, '脚本框与参数区都要限高（至少两处 max-h-[40vh]）');
  assert.equal(html.includes('建议拆分'), false, '不要给用户「建议拆分」之类的提示行');
});

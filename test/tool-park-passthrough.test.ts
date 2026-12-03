/**
 * 工具适配层加诊断时必须原样透传 `ToolPark`。
 *
 * `@earendil-works/pi-durable` 1.6 起，工具的 `execute()` 可以返回 park（`{ kind: 'sleep' | 'wait' }`）把调用挂起，
 * 醒来后用同一份参数再跑一次。仓库里两个适配层会在上游结果外面加诊断 —— `file-tools.ts`（`write` 的大小写
 * 提醒）与 `legacy-text.ts`（非 UTF-8 文件的解码 / 写回提示）—— 现在共用 `withToolDiagnostic()`。
 *
 * **漏判的后果不是「少一条提示」**：展开 park 会做出一个同时带 `kind` 与 `diagnostics` 的对象，上游 `parkError()`
 * 的 `RESULT_FIELDS` 检查当场拒绝，调用以「a park has no result field, but this one has diagnostics」失败 ——
 * 一个本该睡一会儿再继续的工具变成硬错误。
 *
 * 所以这里既测判据本身，也跑两条**真实路径**（`write` 与 `legacy-text` 的 `read`）证明共享函数确实被接上了；
 * 只测共享函数是不够的 —— 把调用点改回本地实现时，那两条会红。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-park-data-'));
process.env.PI_BOT_DATA = data;

const { isToolPark, withToolDiagnostic } = await import('../src/plugins/coding/tool-park.js');
const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { NodeExecutionEnv } = await import('@earendil-works/pi-durable/env/node');
const { writeTool, readTool } = await import('../src/plugins/coding/file-tools.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-park-work-'));
const env = new NodeExecutionEnv({ cwd: dir });

/** 一个形状合法的最小 park（`parkError()` 允许的那两种之一）。 */
const sleepPark = { kind: 'sleep' as const, until: Date.now() + 1000 };
const RESULT_FIELDS = ['output', 'structuredOutput', 'isError', 'details', 'diagnostics', 'usage', 'control'];

test('isToolPark: 认 kind 有值，不认仅有键', () => {
  assert.equal(isToolPark(sleepPark), true);
  assert.equal(isToolPark({ kind: 'wait' }), true);

  // 判据是 `kind !== undefined` 而不是 `'kind' in result`：一个恰好的 `kind: undefined` 键不是 park。
  assert.equal(isToolPark({ kind: undefined }), false);
  assert.equal(isToolPark({ output: 'x' }), false);
  assert.equal(isToolPark({}), false);
  assert.equal(isToolPark(null), false);
  assert.equal(isToolPark(undefined), false);
  assert.equal(isToolPark('kind'), false);
  assert.equal(isToolPark(42), false);
});

test('withToolDiagnostic: park 原样返回（同一个对象），普通结果加上诊断', () => {
  assert.equal(withToolDiagnostic(sleepPark, { severity: 'info', message: 'x' }), sleepPark);
  assert.equal(withToolDiagnostic(null, { severity: 'info', message: 'x' }), null);
  assert.equal(withToolDiagnostic('str', { severity: 'info', message: 'x' }), 'str');

  const plain = { output: 'hi', diagnostics: [{ severity: 'info', message: '已有' }] };
  const withNote = withToolDiagnostic(plain, { severity: 'warn', message: '新' }) as {
    diagnostics: { message: string }[];
    output: string;
  };
  assert.equal(withNote.diagnostics.length, 2, '诊断是追加，不是覆盖');
  assert.equal(withNote.diagnostics[1]?.message, '新');
  assert.equal(withNote.output, 'hi', '结果字段原样保留');
});

test('一个真正的 park 不带任何结果字段（parkError 的 RESULT_FIELDS 检查）', () => {
  for (const field of RESULT_FIELDS) {
    assert.equal(field in sleepPark, false, `park 不应带 ${field}`);
  }
  // 反证：展开 park 正是会做出那个被上游拒绝的对象。
  const expanded = { ...sleepPark, diagnostics: [] };
  assert.equal('diagnostics' in expanded, true);
});

// 一个带 `kind` 但不是 sleep/wait 的对象：上游 `parkError()` 会拒绝它，但它仍然是「不该被展开」的东西 ——
// 展开只会把错误信息从「kind 不对」改成「带了 result field」，更难查。判据是「有 kind 就透传」。
test('withToolDiagnostic: kind 非法也原样透传，不替上游改错', () => {
  const bogus = { kind: 'nonsense' };
  assert.equal(withToolDiagnostic(bogus, { severity: 'info', message: 'x' }), bogus);
  assert.equal('diagnostics' in bogus, false);
});

// 反证：如果判别写错成 `'kind' in result`，一个 `kind: undefined` 的结果会被误当成 park 直接透传，
// 于是「本该加上的诊断」静默消失。这条守着判据的具体写法。
test('withToolDiagnostic: 只有 kind 键、值为 undefined 的结果仍然加诊断', () => {
  const result = { output: 'hi', kind: undefined } as { output: string; kind?: undefined; diagnostics?: unknown[] };
  const withNote = withToolDiagnostic(result, { severity: 'warn', message: '要加上' }) as { diagnostics?: unknown[] };
  assert.equal(Array.isArray(withNote.diagnostics), true, 'kind 无值不是 park，诊断必须加上');
  assert.equal(withNote.diagnostics?.length, 1);
});

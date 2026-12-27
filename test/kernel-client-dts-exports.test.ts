/**
 * `test/helpers/dts-module-exports.ts` 的回归测试（#1133 合后复审的 2 个 P2）。
 *
 * 五方一致性测试第 5 方曾经用正则 + `indexOf('\n}')` 扫 `pi-bot-client.d.ts`，复审实测有两个假绿：
 * 1. 把真声明 `export const LayoutGroup` 挪进块注释，正则照样扫到 → 测试仍 8/8 绿；
 * 2. 在文件末尾追加第二个 `declare module 'pi-bot/client' { export const extra… }`，
 *    TS 声明合并后 tsc 通过，但只切首块看不到 → 测试仍 8/8 绿，运行时 shim 却是 undefined。
 *
 * 这里用合成源码钉死 AST helper 的行为：注释/字符串不算导出、多个同名块必须能数出来并合并收集、
 * `export default` 单独记录不混进具名导出。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAmbientModuleExports } from './helpers/dts-module-exports.js';

const NORMAL = `
declare module 'pi-bot/client' {
  export interface Props { open: boolean }
  export type Mode = 'a' | 'b';
  export const slots: Props;
  export function cn(...inputs: string[]): string;
  export class ErrorBoundary {}
  export enum ModeEnum { A, B }
  export declare const declaredConst: string;
  const client: Props;
  export default client;
}
`;

test('正常块：只收具名值导出（含 export declare …），interface/type 与 export default 不算具名导出', () => {
  const parsed = parseAmbientModuleExports(NORMAL, 'pi-bot/client', 'sample.d.ts');
  assert.equal(parsed.moduleBlockCount, 1);
  assert.deepEqual(parsed.namedExports, ['slots', 'cn', 'ErrorBoundary', 'ModeEnum', 'declaredConst']);
  assert.equal(parsed.hasDefaultExport, true);
});

test('P2-1 注释/字符串诱饵：被注释掉的声明不能算导出（漏真实导出必须能被抓到）', () => {
  const decoy = `
declare module "pi-bot/client" {
  export const slots: { a: number };
  export const cn: () => string;
  /*
  export const LayoutGroup: (props: any) => any;
  */
  // export const Another: () => void;
  const stringDecoy = "export const LayoutGroup: (props: any) => any;";
  const templateDecoy = \`export const TemplateOnly: () => void;\`;
}
`;
  const parsed = parseAmbientModuleExports(decoy, 'pi-bot/client', 'sample.d.ts');
  assert.equal(parsed.moduleBlockCount, 1);
  assert.deepEqual(parsed.namedExports, ['slots', 'cn']);
  assert.equal(parsed.namedExports.includes('LayoutGroup'), false, '注释/字符串里的 export const 不能算导出');
  assert.equal(parsed.namedExports.includes('Another'), false, '行注释里的 export const 不能算导出');
  assert.equal(parsed.namedExports.includes('TemplateOnly'), false, '模板字符串里的 export const 不能算导出');
});

test('P2-1 正控：同样的声明写成真语句就会被收集', () => {
  const real = `declare module 'pi-bot/client' { export const LayoutGroup: () => void; }`;
  const parsed = parseAmbientModuleExports(real, 'pi-bot/client', 'sample.d.ts');
  assert.deepEqual(parsed.namedExports, ['LayoutGroup']);
});

test('P2-2 声明合并：第二个同名 declare module 块（含单双引号混写）被计数并合并收集导出', () => {
  const merged = `
declare module 'pi-bot/client' {
  export const slots: unknown;
}
declare module "pi-bot/client" {
  export const extraNonContractExport: () => void;
}
`;
  const parsed = parseAmbientModuleExports(merged, 'pi-bot/client', 'sample.d.ts');
  assert.equal(parsed.moduleBlockCount, 2, '多个同名模块块必须能被数出来（调用方据此断言只允许一块）');
  assert.deepEqual(parsed.namedExports, ['slots', 'extraNonContractExport'], '所有块的导出必须合并收集');
});

test('export default 单独记录：不混进具名导出，也不会被当成名为 default 的具名导出', () => {
  const withDefault = `declare module 'pi-bot/client' {
  export const slots: unknown;
  const client: { slots: typeof slots };
  export default client;
}`;
  const parsed = parseAmbientModuleExports(withDefault, 'pi-bot/client', 'sample.d.ts');
  assert.deepEqual(parsed.namedExports, ['slots']);
  assert.equal(parsed.hasDefaultExport, true);

  const withoutDefault = parseAmbientModuleExports(
    `declare module 'pi-bot/client' { export const slots: unknown; }`,
    'pi-bot/client',
    'sample.d.ts',
  );
  assert.equal(withoutDefault.hasDefaultExport, false);
});

test('重复声明保留重复项，供调用方断言去重', () => {
  const dup = `declare module 'pi-bot/client' {
  export const slots: unknown;
  export function slots(): void;
}`;
  assert.deepEqual(parseAmbientModuleExports(dup, 'pi-bot/client', 'sample.d.ts').namedExports, ['slots', 'slots']);
});

test('只统计目标 specifier 的模块块，其它 declare module 不影响', () => {
  const source = `
declare module 'react' { export const useState: unknown; }
declare module 'pi-bot/client' { export const slots: unknown; }
declare module 'pi-bot/client/sub' { export const nope: unknown; }
`;
  const parsed = parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts');
  assert.equal(parsed.moduleBlockCount, 1);
  assert.deepEqual(parsed.namedExports, ['slots']);
});

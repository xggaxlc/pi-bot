/**
 * `test/helpers/dts-module-exports.ts` 的回归测试（#1133 合后复审的 2 个 P2 + PR #1140 review 的 fail-closed 收紧）。
 *
 * 五方一致性测试第 5 方曾经用正则 + `indexOf('\n}')` 扫 `pi-bot-client.d.ts`，复审实测有两个假绿：
 * 1. 把真声明 `export const LayoutGroup` 挪进块注释，正则照样扫到 → 测试仍 8/8 绿；
 * 2. 在文件末尾追加第二个 `declare module 'pi-bot/client' { export const extra… }`，
 *    TS 声明合并后 tsc 通过，但只切首块看不到 → 测试仍 8/8 绿，运行时 shim 却是 undefined。
 *
 * 后续 review 又发现 helper 的静默跳过面：`export { … }` / `export *` / `export =` / `export as namespace` /
 * `export default interface` 都能绕过核对。这里用合成源码钉死全部行为：注释/字符串不算导出、多个同名块
 * 必须能数出来并合并收集、`export default` 单独记录、无法静态核对的导出形态一律抛错（fail-closed）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAmbientModuleExports } from './helpers/dts-module-exports.js';

const NORMAL = `
declare module 'pi-bot/client' {
  export interface Props { open: boolean }
  export interface Sdk { slots: unknown; Button: unknown }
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
  assert.deepEqual(parsed.interfaceFields, { Props: ['open'], Sdk: ['slots', 'Button'] });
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

test('export default 值形态：匿名/具名 class、function、表达式与具名导入都不产生具名导出', () => {
  const anon = `declare module 'pi-bot/client' {
  export default class {}
}`;
  assert.deepEqual(parseAmbientModuleExports(anon, 'pi-bot/client', 'sample.d.ts'), {
    namedExports: [],
    hasDefaultExport: true,
    moduleBlockCount: 1,
    interfaceFields: {},
  });
  for (const snippet of [
    `export default function (): void;`,
    `export default 42;`,
    `const client: unknown; export default client;`,
    `export default class Foo {}`,
  ]) {
    const parsed = parseAmbientModuleExports(
      `declare module 'pi-bot/client' { ${snippet} }`,
      'pi-bot/client',
      'sample.d.ts',
    );
    assert.equal(parsed.hasDefaultExport, true, `default form: ${snippet}`);
    assert.deepEqual(parsed.namedExports, [], `default form: ${snippet}`);
  }
});

test('export default interface 是纯类型默认导出：必须抛错（不能误判成运行时 default）', () => {
  assert.throws(
    () =>
      parseAmbientModuleExports(
        `declare module 'pi-bot/client' { export default interface DummyDefault { x: number } }`,
        'pi-bot/client',
        'sample.d.ts',
      ),
    /export default 必须是值声明/,
  );
});

test('export { … } / export { … } from：按导出名计入（别名取 as 后的名字）', () => {
  const source = `declare module 'pi-bot/client' {
  const extra: () => void;
  export { extra };
  export const slots: unknown;
  export { slots as extraAlias };
  export { useState } from 'react';
}`;
  const parsed = parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts');
  assert.deepEqual(parsed.namedExports, ['extra', 'slots', 'extraAlias', 'useState']);
});

test('export { client as default }：设置 hasDefaultExport 且不产生名为 default 的具名导出', () => {
  const source = `declare module 'pi-bot/client' {
  const client: unknown;
  export { client as default };
  export const slots: unknown;
}`;
  const parsed = parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts');
  assert.deepEqual(parsed.namedExports, ['slots']);
  assert.equal(parsed.hasDefaultExport, true);
});

test('type-only 重导出（export type { … } / export type { … } from / export { type X }）跳过', () => {
  const source = `declare module 'pi-bot/client' {
  export type { X };
  export type { Y } from 'm';
  export { type A as B, Y2 };
}`;
  const parsed = parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts');
  assert.deepEqual(parsed.namedExports, ['Y2']);
  assert.equal(parsed.hasDefaultExport, false);
});

test('export * / export * as ns（非 type-only）：抛错，不能静默跳过', () => {
  for (const snippet of [`export * from 'x';`, `export * as ns from 'x';`]) {
    assert.throws(
      () =>
        parseAmbientModuleExports(
          `declare module 'pi-bot/client' { ${snippet} }`,
          'pi-bot/client',
          'sample.d.ts',
        ),
      /export \*/,
      snippet,
    );
  }
});

test('type-only export *（export type * / export type * as ns）：允许跳过', () => {
  const source = `declare module 'pi-bot/client' {
  export const slots: unknown;
  export type * from 'x';
  export type * as tns from 'x';
}`;
  const parsed = parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts');
  assert.deepEqual(parsed.namedExports, ['slots']);
});

test('export = 与 export as namespace：抛错（无法静态核对）', () => {
  assert.throws(
    () =>
      parseAmbientModuleExports(
        `declare module 'pi-bot/client' { const c: unknown; export = c; }`,
        'pi-bot/client',
        'sample.d.ts',
      ),
    /export =/,
  );
  assert.throws(
    () =>
      parseAmbientModuleExports(
        `declare module 'pi-bot/client' { export as namespace MyClient; }`,
        'pi-bot/client',
        'sample.d.ts',
      ),
    /export as namespace/,
  );
});

test('export declare var 不被 oxc 的 exportKind=type 误杀；export const enum 也按值导出计入', () => {
  const source = `declare module 'pi-bot/client' {
  export declare var dv: number;
  export const enum CE { A }
}`;
  const parsed = parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts');
  assert.deepEqual(parsed.namedExports, ['dv', 'CE']);
});

test('重复声明保留重复项，供调用方断言去重', () => {
  const dup = `declare module 'pi-bot/client' {
  export const slots: unknown;
  export function slots(): void;
}`;
  assert.deepEqual(parseAmbientModuleExports(dup, 'pi-bot/client', 'sample.d.ts').namedExports, ['slots', 'slots']);
});

test('只统计目标 specifier 的 string literal 模块块，其它 declare module / namespace 不影响', () => {
  const source = `
declare module 'react' { export const useState: unknown; }
declare module 'pi-bot/client' { export const slots: unknown; }
declare module 'pi-bot/client/sub' { export const nope: unknown; }
declare namespace piBotClient { const ignored: unknown; }
`;
  const parsed = parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts');
  assert.equal(parsed.moduleBlockCount, 1);
  assert.deepEqual(parsed.namedExports, ['slots']);
});

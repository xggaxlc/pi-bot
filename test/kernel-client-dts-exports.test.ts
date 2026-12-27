/**
 * `test/helpers/dts-module-exports.ts` 的回归测试（#1133 合后复审的 2 个 P2 + PR #1140 review 的 fail-closed 收紧
 * + #1140 合后复审的 P2-1/2/3）。
 *
 * 五方一致性测试第 5 方曾经用正则 + `indexOf('\n}')` 扫 `pi-bot-client.d.ts`，复审实测有两个假绿：
 * 1. 把真声明 `export const LayoutGroup` 挪进块注释，正则照样扫到 → 测试仍 8/8 绿；
 * 2. 在文件末尾追加第二个 `declare module 'pi-bot/client' { export const extra… }`，
 *    TS 声明合并后 tsc 通过，但只切首块看不到 → 测试仍 8/8 绿，运行时 shim 却是 undefined。
 *
 * 后续 review 又发现 helper 的静默跳过面：`export { … }` / `export *` / `export =` / `export as namespace` /
 * `export default interface` 都能绕过核对。这里用合成源码钉死全部行为：注释/字符串不算导出、多个同名块
 * 必须能数出来并合并收集、`export default` 单独记录、无法静态核对的导出形态一律抛错（fail-closed）。
 *
 * #1140 合后复审又实测出 3 个 P2 假绿面，本文件同时钉死：
 * - P2-1：本地 interface/type alias 经 `export { X }` / `export { X as default }` 被当成运行时值导出；
 * - P2-2：`export default` 只核存在性，没核实际绑定的类型（错误类型 / any / class default 都能过）；
 * - P2-3：`collectInterfaceFields` 静默跳过 `extends` 继承成员与索引/调用/构造签名。
 *
 * PR #1143 Gemini review 又实测出 4 个绕过面，本文件同样钉死：`import type` 绑定被算成值、
 * 非导出 interface 与导出 interface 同名合并、纯类型 namespace 被算成值、计算属性键被当字面量字段名。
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
  assert.deepEqual({ ...parsed.interfaceFields }, { Props: ['open'], Sdk: ['slots', 'Button'] });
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
  const parsedAnon = parseAmbientModuleExports(anon, 'pi-bot/client', 'sample.d.ts');
  assert.equal(parsedAnon.hasDefaultExport, true);
  assert.deepEqual(parsedAnon.namedExports, []);
  assert.equal(parsedAnon.moduleBlockCount, 1);
  assert.deepEqual({ ...parsedAnon.interfaceFields }, {});
  assert.equal(parsedAnon.defaultTypeName, undefined);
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

test('#1140 P2-1 本地纯类型导出：interface/type alias 经 export { … } 按 type-only 跳过（不计 namedExports / 不置 default）', () => {
  const source = `declare module 'pi-bot/client' {
  interface LocalOnly { a: number }
  type LayoutGroup = (props: any) => any;
  interface Button { fake: true }
  export { LocalOnly as default };
  export { Button };
  export { LayoutGroup };
}`;
  const parsed = parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts');
  assert.deepEqual(parsed.namedExports, []);
  assert.equal(
    parsed.hasDefaultExport,
    false,
    '本地 interface 作为 default 是纯类型默认导出，没有运行时 default',
  );
  assert.equal(parsed.defaultTypeName, undefined);
});

test('#1140 P2-1 正控：同名有值声明（const）或 import 绑定时 export { X } 仍按值导出计入', () => {
  const source = `declare module 'pi-bot/client' {
  interface Dual { a: number }
  export const Dual: unknown;
  export { Dual };
  import { Imported } from 'm';
  interface Imported { b: number }
  export { Imported };
}`;
  const parsed = parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts');
  assert.deepEqual(parsed.namedExports, ['Dual', 'Dual', 'Imported']);
});

test('#1140 P2-1 export default 直接指向本地纯类型：抛错（没有运行时默认导出）', () => {
  assert.throws(
    () =>
      parseAmbientModuleExports(
        `declare module 'pi-bot/client' { interface LocalOnly { a: number } export default LocalOnly; }`,
        'pi-bot/client',
        'sample.d.ts',
      ),
    /export default 指向本地纯类型 LocalOnly/,
  );
});

test('#1140 P2-2 defaultTypeName：export default client / export { client as default } 回溯简单类型注解', () => {
  const direct = `declare module 'pi-bot/client' {
  export const slots: unknown;
  export interface PiBotClientSdk { slots: typeof slots }
  const client: PiBotClientSdk;
  export default client;
}`;
  const parsedDirect = parseAmbientModuleExports(direct, 'pi-bot/client', 'sample.d.ts');
  assert.equal(parsedDirect.hasDefaultExport, true);
  assert.equal(parsedDirect.defaultTypeName, 'PiBotClientSdk');

  const alias = `declare module 'pi-bot/client' {
  const client: PiBotClientSdk;
  export { client as default };
}`;
  const parsedAlias = parseAmbientModuleExports(alias, 'pi-bot/client', 'sample.d.ts');
  assert.equal(parsedAlias.hasDefaultExport, true);
  assert.equal(parsedAlias.defaultTypeName, 'PiBotClientSdk');
});

test('#1140 P2-2 假绿形态被拒：错误默认类型 / any / 无注解 / class default / 非简单类型引用都拿不到 PiBotClientSdk', () => {
  const cases: Array<[string, string]> = [
    [
      '错误类型字面量',
      `declare module 'pi-bot/client' { const client: { totallyWrongDefault: number }; export default client; }`,
    ],
    ['any', `declare module 'pi-bot/client' { const client: any; export default client; }`],
    ['无类型注解', `declare module 'pi-bot/client' { const client = 1; export default client; }`],
    ['class default', `declare module 'pi-bot/client' { export default class CompletelyDifferent {} }`],
    [
      '带泛型实参的 TSTypeReference',
      `declare module 'pi-bot/client' { const client: Promise<PiBotClientSdk>; export default client; }`,
    ],
    [
      'qualified name TSTypeReference',
      `declare module 'pi-bot/client' { const client: Ns.PiBotClientSdk; export default client; }`,
    ],
    ['表达式 default', `declare module 'pi-bot/client' { export default 42; }`],
  ];
  for (const [label, source] of cases) {
    const parsed = parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts');
    assert.equal(parsed.hasDefaultExport, true, label);
    assert.equal(parsed.defaultTypeName, undefined, `${label} 的 defaultTypeName 必须为 undefined`);
  }
});

test('#1140 P2-3 接口 extends 继承子句：默认严格模式下抛错（继承成员无法静态计入 interfaceFields）', () => {
  const source = `declare module 'pi-bot/client' {
  interface ExtraInherited { extra: number }
  export interface PiBotClientSdk extends ExtraInherited { slots: unknown }
}`;
  assert.throws(
    () => parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts'),
    /接口 PiBotClientSdk 带 extends 继承子句（ExtraInherited）/,
  );
});

test('#1140 P2-3 接口索引/调用/构造签名：抛错而不是静默跳过', () => {
  for (const snippet of [
    `export interface PiBotClientSdk { slots: unknown; [key: string]: any }`,
    `export interface PiBotClientSdk { slots: unknown; (): void }`,
    `export interface PiBotClientSdk { slots: unknown; new (): object }`,
  ]) {
    assert.throws(
      () =>
        parseAmbientModuleExports(
          `declare module 'pi-bot/client' { ${snippet} }`,
          'pi-bot/client',
          'sample.d.ts',
        ),
      /未支持的成员类型/,
      snippet,
    );
  }
});

test('#1140 P2-3 strictInterfaces 限定：非严格接口允许 extends（只收自身字段），指定接口不存在也抛错', () => {
  const source = `declare module 'pi-bot/client' {
  interface ExtraInherited { extra: number }
  export interface FancyProps extends ExtraInherited { own: number }
  export interface PiBotClientSdk { slots: unknown }
}`;
  const parsed = parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts', {
    strictInterfaces: ['PiBotClientSdk'],
  });
  assert.deepEqual({ ...parsed.interfaceFields }, { FancyProps: ['own'], PiBotClientSdk: ['slots'] });
  assert.throws(
    () =>
      parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts', {
        strictInterfaces: ['MissingInterface'],
      }),
    /严格接口 MissingInterface 未声明为 export interface/,
  );
});

test('#1143 P2-1 import type 绑定按纯类型处理：export { X } 跳过、export default 拒绝；值 import 正控', () => {
  const typeOnly = `declare module 'pi-bot/client' {
  import type { LayoutGroup } from 'motion/react';
  import { type AnimatePresence } from 'motion/react';
  import type * as ReactNs from 'react';
  export { LayoutGroup };
  export { AnimatePresence as default };
  export { ReactNs };
}`;
  const parsed = parseAmbientModuleExports(typeOnly, 'pi-bot/client', 'sample.d.ts');
  assert.deepEqual(parsed.namedExports, []);
  assert.equal(parsed.hasDefaultExport, false);
  assert.equal(parsed.defaultTypeName, undefined);

  assert.throws(
    () =>
      parseAmbientModuleExports(
        `declare module 'pi-bot/client' { import type { LayoutGroup } from 'motion/react'; export default LayoutGroup; }`,
        'pi-bot/client',
        'sample.d.ts',
      ),
    /export default 指向本地纯类型 LayoutGroup/,
  );

  const withValues = `declare module 'pi-bot/client' {
  import { type LayoutGroup, valueThing } from 'm';
  export { valueThing };
  import type Bar = require('m');
  export { Bar };
  import Baz = Ns.Qux;
  export { Baz };
}`;
  assert.deepEqual(
    parseAmbientModuleExports(withValues, 'pi-bot/client', 'sample.d.ts').namedExports,
    ['valueThing', 'Baz'],
  );
});

test('#1143 P2-2 非导出 interface 与 export interface 同名合并：抛错 fail-closed（含正控）', () => {
  const source = `declare module 'pi-bot/client' {
  interface ExtraInherited { extraField: number }
  export interface PiBotClientSdk { slots: unknown }
  interface PiBotClientSdk extends ExtraInherited { sneakyField: number; [k: string]: any }
}`;
  assert.throws(
    () =>
      parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts', {
        strictInterfaces: ['PiBotClientSdk'],
      }),
    /非导出 interface PiBotClientSdk与 export interface 同名/,
  );
  // 默认严格模式（全部接口）同样拒绝
  assert.throws(
    () => parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts'),
    /非导出 interface PiBotClientSdk与 export interface 同名/,
  );
  // 非导出 interface 命中严格名单（但未导出）也拒绝
  assert.throws(
    () =>
      parseAmbientModuleExports(
        `declare module 'pi-bot/client' { interface PiBotClientSdk { a: number } }`,
        'pi-bot/client',
        'sample.d.ts',
        { strictInterfaces: ['PiBotClientSdk'] },
      ),
    /非导出 interface PiBotClientSdk命中严格接口名单/,
  );
  // 正控：不重名的非导出 interface 允许存在，不影响导出接口字段
  const ok = `declare module 'pi-bot/client' {
  interface LocalHelper { helper: number }
  export interface PiBotClientSdk { slots: unknown }
}`;
  const parsed = parseAmbientModuleExports(ok, 'pi-bot/client', 'sample.d.ts');
  assert.deepEqual({ ...parsed.interfaceFields }, { PiBotClientSdk: ['slots'] });
});

test('#1143 P2-3 纯类型 namespace 按 type-only 处理；含值 namespace 仍算值（正控）', () => {
  const typeOnly = `declare module 'pi-bot/client' {
  namespace LayoutGroup { export interface Foo { a: number } export type T = string; }
  export { LayoutGroup };
}`;
  const parsed = parseAmbientModuleExports(typeOnly, 'pi-bot/client', 'sample.d.ts');
  assert.deepEqual(parsed.namedExports, []);
  assert.equal(parsed.hasDefaultExport, false);

  assert.throws(
    () =>
      parseAmbientModuleExports(
        `declare module 'pi-bot/client' { namespace LayoutGroup { export interface Foo { a: number } } export default LayoutGroup; }`,
        'pi-bot/client',
        'sample.d.ts',
      ),
    /export default 指向本地纯类型 LayoutGroup/,
  );

  const withValues = `declare module 'pi-bot/client' {
  namespace Valued { export const x: number; }
  export { Valued };
  namespace Nested { export namespace Inner { export function f(): void; } }
  export { Nested };
  namespace Empty {}
  export { Empty };
}`;
  assert.deepEqual(
    parseAmbientModuleExports(withValues, 'pi-bot/client', 'sample.d.ts').namedExports,
    ['Valued', 'Nested'],
  );
});

test('#1143 P2-4 计算属性键：非字面量 key 抛错，字面量 computed key 仍可静态取名', () => {
  assert.throws(
    () =>
      parseAmbientModuleExports(
        `declare module 'pi-bot/client' { export interface PiBotClientSdk { slots: unknown; [LayoutGroup]: typeof LayoutGroup } }`,
        'pi-bot/client',
        'sample.d.ts',
      ),
    /含计算属性键成员（Identifier）/,
  );
  assert.throws(
    () =>
      parseAmbientModuleExports(
        `declare module 'pi-bot/client' { export interface PiBotClientSdk { [key: string]: any } }`,
        'pi-bot/client',
        'sample.d.ts',
      ),
    /未支持的成员类型 TSIndexSignature/,
  );
  const literalComputed = `declare module 'pi-bot/client' { export interface PiBotClientSdk { ['slots']: unknown } }`;
  const parsed = parseAmbientModuleExports(literalComputed, 'pi-bot/client', 'sample.d.ts');
  assert.deepEqual({ ...parsed.interfaceFields }, { PiBotClientSdk: ['slots'] });
});

test('#1143 P3 重复 const 声明后声明覆盖类型注解；多个 export default 抛错', () => {
  const redeclared = `declare module 'pi-bot/client' {
  const client: PiBotClientSdk;
  const client: { wrong: number };
  export default client;
}`;
  assert.equal(
    parseAmbientModuleExports(redeclared, 'pi-bot/client', 'sample.d.ts').defaultTypeName,
    undefined,
    '后一声明没有简单类型注解时必须清掉先前的 PiBotClientSdk 记录',
  );

  assert.throws(
    () =>
      parseAmbientModuleExports(
        `declare module 'pi-bot/client' { const a: PiBotClientSdk; const b: PiBotClientSdk; export default a; export default b; }`,
        'pi-bot/client',
        'sample.d.ts',
      ),
    /多个 export default/,
  );
  assert.throws(
    () =>
      parseAmbientModuleExports(
        `declare module 'pi-bot/client' { const a: PiBotClientSdk; export default a; export { a as default }; }`,
        'pi-bot/client',
        'sample.d.ts',
      ),
    /多个 export default/,
  );
});

test('#1143 P3 严格接口只写 setter 抛错（非严格接口不受影响）；strictInterfaces 空数组抛错', () => {
  const source = `declare module 'pi-bot/client' {
  export interface PiBotClientSdk { slots: unknown; set onlyWrite(v: string); }
  export interface Other { ok: unknown }
}`;
  assert.throws(
    () => parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts'),
    /含只写 setter 成员 onlyWrite/,
  );
  const lenient = parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts', {
    strictInterfaces: ['Other'],
  });
  assert.deepEqual({ ...lenient.interfaceFields }, {
    PiBotClientSdk: ['slots', 'onlyWrite'],
    Other: ['ok'],
  });

  assert.throws(
    () =>
      parseAmbientModuleExports(
        `declare module 'pi-bot/client' { export interface X { a: number } }`,
        'pi-bot/client',
        'sample.d.ts',
        { strictInterfaces: [] },
      ),
    /strictInterfaces 不能是空数组/,
  );
});

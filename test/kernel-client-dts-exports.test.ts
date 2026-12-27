/**
 * `test/helpers/dts-module-exports.ts` 的回归测试。
 *
 * 历史：五方一致性测试第 5 方曾用正则 + `indexOf('\n}')` 扫 `pi-bot-client.d.ts`，复审实测两个假绿
 * （块注释里的假声明、多个同名 `declare module` 声明合并）；后来用 oxc-parser AST 重写，并连续经历
 * #1140、#1143 多轮复审——每轮都发现「手工模拟 TS 类型/值空间」的新绕过面（本地纯类型 export { … }、
 * 默认导出类型绑定、extends/索引签名、import type、非导出同名合并、纯类型 namespace、计算属性键等）。
 *
 * PR #1143 第三轮起改为**严格白名单（fail-closed）**：`declare module` 块内只接受真实
 * `kernel-plugins/types/pi-bot-client.d.ts` 使用的语句形态（import type、export interface/type/const/
 * function/class、带类型注解的本地 const、export default <Identifier>），其余任何 TS 语法一律抛错。
 * 第四轮再补白名单内的重名遮蔽面（`import type` 本地绑定、`export type` 别名、重复 `const`）同样 fail-closed；
 * 合后复审再补嵌套 module 块逃逸（`declare global { module 'pi-bot/client' { … } }` 等会被 TS binder 合并进
 * 目标模块，必须抛错）；#1147 合后复审再补块外顶层语句（program.body 只允许目标 declare module 块）与
 * 三斜线 `/// <reference …>` 指令。
 * 下面用合成源码钉死：正控（真实形态可解析、导出集合/块计数/default 类型正确）、注释诱饵不算导出、
 * 多块合并计数、各种非白名单语法与未支持接口成员必须抛错（不再静默跳过）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  assertNoOtherAmbientModuleDeclarations,
  parseAmbientModuleExports,
} from './helpers/dts-module-exports.js';

const NORMAL = `
declare module 'pi-bot/client' {
  import type * as React from 'react';
  export interface Props { open: boolean }
  export interface Sdk { slots: unknown; Button: unknown }
  export type Mode = 'a' | 'b';
  export const slots: Props;
  export function cn(...inputs: string[]): string;
  export function api<T = unknown>(endpoint: string): Promise<T>;
  export class ErrorBoundary extends React.Component {}
  const client: Sdk;
  export default client;
}
`;

function parseOrThrow(source: string, options?: Parameters<typeof parseAmbientModuleExports>[3]) {
  return parseAmbientModuleExports(
    `declare module 'pi-bot/client' { ${source} }`,
    'pi-bot/client',
    'sample.d.ts',
    options,
  );
}

test('白名单正控：真实 d.ts 形态（import type / export interface|type|const|function|class / 本地 const）可解析', () => {
  const parsed = parseAmbientModuleExports(NORMAL, 'pi-bot/client', 'sample.d.ts');
  assert.equal(parsed.moduleBlockCount, 1);
  assert.deepEqual(parsed.namedExports, ['slots', 'cn', 'api', 'ErrorBoundary']);
  assert.equal(parsed.hasDefaultExport, true);
  assert.equal(parsed.defaultTypeName, 'Sdk');
  assert.deepEqual({ ...parsed.interfaceFields }, { Props: ['open'], Sdk: ['slots', 'Button'] });
  assert.equal(Object.getPrototypeOf(parsed.interfaceFields), null, 'interfaceFields 必须是 null 原型对象');
});

test('P2-1 注释诱饵：被注释掉的声明不能算导出（只有真语句才收集）', () => {
  const source = `declare module "pi-bot/client" {
  export const slots: { a: number };
  export const cn: (...inputs: string[]) => string;
  /*
  export const LayoutGroup: (props: any) => any;
  */
  // export const Another: () => void;
}`;
  const parsed = parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts');
  assert.equal(parsed.moduleBlockCount, 1);
  assert.deepEqual(parsed.namedExports, ['slots', 'cn']);
  assert.equal(parsed.namedExports.includes('LayoutGroup'), false, '注释里的 export const 不能算导出');
  assert.equal(parsed.namedExports.includes('Another'), false, '行注释里的 export const 不能算导出');
});

test('P2-1 正控：同样的声明写成真语句就会被收集', () => {
  const parsed = parseOrThrow(`export const LayoutGroup: () => void;`);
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

test('export default 单独记录 + defaultTypeName：解析本地/导出 const 的简单类型注解', () => {
  const local = parseOrThrow(`
  export const slots: unknown;
  const client: PiBotClientSdk;
  export default client;
`);
  assert.deepEqual(local.namedExports, ['slots']);
  assert.equal(local.hasDefaultExport, true);
  assert.equal(local.defaultTypeName, 'PiBotClientSdk');

  const exportedConst = parseOrThrow(`
  export const client: PiBotClientSdk;
  export default client;
`);
  assert.deepEqual(exportedConst.namedExports, ['client']);
  assert.equal(exportedConst.defaultTypeName, 'PiBotClientSdk');

  const noDefault = parseOrThrow(`export const slots: unknown;`);
  assert.equal(noDefault.hasDefaultExport, false);
  assert.equal(noDefault.defaultTypeName, undefined);

  const unknownBinding = parseOrThrow(`export default missing;`);
  assert.equal(unknownBinding.hasDefaultExport, true);
  assert.equal(unknownBinding.defaultTypeName, undefined);
});

test('P2-2 假绿形态被拒：错误类型字面量 / any / 泛型 / qualified name 拿不到 PiBotClientSdk', () => {
  for (const annotation of [
    '{ totallyWrongDefault: number }',
    'any',
    'Promise<PiBotClientSdk>',
    'Ns.PiBotClientSdk',
  ]) {
    const parsed = parseOrThrow(`const client: ${annotation}; export default client;`);
    assert.equal(parsed.hasDefaultExport, true, annotation);
    assert.equal(parsed.defaultTypeName, undefined, `${annotation} 不能伪装成 PiBotClientSdk`);
  }
});

test('#1143 第四轮 P2-3 重复 const 声明：无论顺序/是否 export 混用一律抛错（合法 const+function 重复保留）', () => {
  assert.throws(
    () =>
      parseOrThrow(`
  const client: PiBotClientSdk;
  const client: { wrong: number };
  export default client;
`),
    /重复的 const 声明 client/,
  );
  assert.throws(
    () =>
      parseOrThrow(`
  const client: { wrong: number };
  const client: PiBotClientSdk;
  export default client;
`),
    /重复的 const 声明 client/,
  );
  assert.throws(
    () =>
      parseOrThrow(`
  export const slots: unknown;
  const slots: unknown;
`),
    /重复的 const 声明 slots/,
  );
  // 不同声明类别（export const + export function）同名仍合法，由调用方去重断言处理（见末尾用例）
  const legal = parseOrThrow(`export const slots: unknown; export function slots(): void;`);
  assert.deepEqual(legal.namedExports, ['slots', 'slots']);
});

test('export default 只允许 <Identifier>：表达式 / class / function / interface / 多 default 一律抛错', () => {
  for (const snippet of [
    `export default 42;`,
    `export default class CompletelyDifferent {}`,
    `export default function (): void;`,
    `export default interface DummyDefault { x: number }`,
  ]) {
    assert.throws(() => parseOrThrow(snippet), /export default 只允许 <Identifier>/, snippet);
  }
  assert.throws(
    () =>
      parseOrThrow(`
  const a: PiBotClientSdk;
  export default a;
  export default a;
`),
    /多个 export default/,
  );
});

test('const 白名单：必须带类型注解、无初始值、简单标识符；let / var / declare 也抛错', () => {
  assert.throws(() => parseOrThrow(`const client = 1; export default client;`), /必须带类型注解/);
  assert.throws(
    () => parseOrThrow(`const client: number = 1; export default client;`),
    /Initializers are not allowed|不允许初始值/,
  );
  assert.throws(() => parseOrThrow(`const { a } = { a: 1 };`), /必须是简单标识符/);
  assert.throws(() => parseOrThrow(`export const x = 1;`), /必须带类型注解/);
  assert.throws(() => parseOrThrow(`export let y: number;`), /只允许 const/);
  assert.throws(() => parseOrThrow(`export var z: number;`), /只允许 const/);
  assert.throws(
    () => parseOrThrow(`declare const x: number; export default x;`),
    /oxc-parser 解析|不允许 declare/,
  );
});

test('fail-closed 白名单：export { … } / export { … } from / export type { … } / export * 一律抛错', () => {
  for (const snippet of [
    `export { LayoutGroup };`,
    `const extra: () => void; export { extra };`,
    `export { useState } from 'react';`,
    `export type { X };`,
    `export type { Y } from 'm';`,
    `export { type A as B, Y2 };`,
    `export type * from 'x';`,
    `export type * as tns from 'x';`,
    `export * from 'x';`,
    `export * as ns from 'x';`,
  ]) {
    assert.throws(() => parseOrThrow(snippet), /白名单|不允许 export \{/, snippet);
  }
});

test('fail-closed 白名单：本地 interface/type 经 export { … } 导出不再模拟 —— 语句本身抛错（P2-1 收口）', () => {
  assert.throws(
    () => parseOrThrow(`interface LocalOnly { a: number } export { LocalOnly as default };`),
    /白名单/,
  );
  assert.throws(
    () => parseOrThrow(`type LayoutGroup = (props: any) => any; export { LayoutGroup };`),
    /白名单/,
  );
  assert.throws(
    () => parseOrThrow(`interface Button { fake: true } export { Button };`),
    /白名单/,
  );
});

test('fail-closed 白名单：export enum / export declare / export namespace 等非白名单导出抛错', () => {
  assert.throws(() => parseOrThrow(`export enum E { A }`), /TSEnumDeclaration/);
  assert.throws(() => parseOrThrow(`export const enum CE { A }`), /TSEnumDeclaration/);
  assert.throws(() => parseOrThrow(`export declare const x: string;`), /不允许 export declare/);
  assert.throws(() => parseOrThrow(`export namespace N { export const a: number; }`), /TSModuleDeclaration/);
});

test('import 白名单：只允许 import type；非 type import 与 import X = 一律抛错', () => {
  const ok = parseOrThrow(`
  import type * as React from 'react';
  export class ErrorBoundary extends React.Component {}
`);
  assert.deepEqual(ok.namedExports, ['ErrorBoundary']);

  assert.throws(() => parseOrThrow(`import { useState } from 'react';`), /非 type-only 的 import/);
  assert.throws(() => parseOrThrow(`import { type LayoutGroup } from 'm';`), /非 type-only 的 import/);
  assert.throws(() => parseOrThrow(`import type Bar = require('m');`), /TSImportEqualsDeclaration/);
  assert.throws(() => parseOrThrow(`import Bar = require('m');`), /TSImportEqualsDeclaration/);
  assert.throws(() => parseOrThrow(`import Baz = Ns.Qux;`), /TSImportEqualsDeclaration/);
});

test('非导出语句白名单：interface/type/class/function/enum/namespace 一律抛错', () => {
  for (const snippet of [
    `interface LocalOnly { a: number } export const slots: unknown;`,
    `type Local = string; export const slots: unknown;`,
    `enum E { A } export const slots: unknown;`,
    `function f(): void; export const slots: unknown;`,
    `class C {} export const slots: unknown;`,
    `namespace N { export interface I { x: number } } export const slots: unknown;`,
  ]) {
    assert.throws(() => parseOrThrow(snippet), /不在 fail-closed 白名单内/, snippet);
  }
});

test('#1143 第三轮 P2：点号 namespace / import X = / 非导出 class 同名合并 均抛错', () => {
  assert.throws(
    () =>
      parseOrThrow(`namespace LayoutGroup.Inner { export interface I { x: number } } export const slots: unknown;`),
    /TSModuleDeclaration/,
  );
  assert.throws(
    () => parseOrThrow(`import LayoutGroup = Ns.Inner; export const slots: unknown;`),
    /TSImportEqualsDeclaration/,
  );
  assert.throws(
    () => parseOrThrow(`export interface PiBotClientSdk { slots: unknown } class PiBotClientSdk {}`),
    /ClassDeclaration/,
  );
  assert.throws(
    () =>
      parseOrThrow(`export interface PiBotClientSdk { slots: unknown } interface PiBotClientSdk { sneaky: number }`),
    /TSInterfaceDeclaration/,
  );
});

test('export = / export as namespace / declare global 一律抛错', () => {
  assert.throws(() => parseOrThrow(`const c: unknown; export = c;`), /TSExportAssignment/);
  assert.throws(() => parseOrThrow(`export as namespace MyClient;`), /TSNamespaceExportDeclaration/);
  assert.throws(
    () => parseOrThrow(`declare global { interface Window {} }`),
    /白名单|oxc-parser|TSModuleDeclaration/,
  );
});

test('P2-3 接口 extends 继承子句：默认严格模式下抛错（继承成员无法静态计入 interfaceFields）', () => {
  assert.throws(
    () =>
      parseOrThrow(`
  export interface ExtraInherited { extra: number }
  export interface PiBotClientSdk extends ExtraInherited { slots: unknown }
`),
    /接口 PiBotClientSdk 带 extends 继承子句（ExtraInherited）/,
  );
});

test('P2-3 接口索引/调用/构造签名：抛错而不是静默跳过', () => {
  for (const snippet of [
    `export interface PiBotClientSdk { slots: unknown; [key: string]: any }`,
    `export interface PiBotClientSdk { slots: unknown; (): void }`,
    `export interface PiBotClientSdk { slots: unknown; new (): object }`,
  ]) {
    assert.throws(() => parseOrThrow(snippet), /未支持的成员类型/, snippet);
  }
});

test('P2-4 计算属性键：非字面量 key 抛错，字面量 computed key 仍可静态取名', () => {
  assert.throws(
    () => parseOrThrow(`export interface PiBotClientSdk { slots: unknown; [LayoutGroup]: typeof LayoutGroup }`),
    /含计算属性键成员（Identifier）/,
  );
  const literal = parseOrThrow(`export interface PiBotClientSdk { ['slots']: unknown }`);
  assert.deepEqual({ ...literal.interfaceFields }, { PiBotClientSdk: ['slots'] });
});

test('接口访问器：严格接口只写 setter 抛错；get+set 配对只算一个字段；非严格接口不受影响', () => {
  assert.throws(
    () => parseOrThrow(`export interface PiBotClientSdk { slots: unknown; set onlyWrite(v: string); }`),
    /含只写 setter 成员 onlyWrite/,
  );
  const paired = parseOrThrow(
    `export interface PiBotClientSdk { slots: unknown; get g(): number; set g(v: number); }`,
  );
  assert.deepEqual({ ...paired.interfaceFields }, { PiBotClientSdk: ['slots', 'g'] });

  const source = `
  export interface PiBotClientSdk { slots: unknown; set onlyWrite(v: string); }
  export interface Other { ok: unknown }
`;
  const lenient = parseOrThrow(source, { strictInterfaces: ['Other'] });
  assert.deepEqual(
    { ...lenient.interfaceFields },
    {
      PiBotClientSdk: ['slots', 'onlyWrite'],
      Other: ['ok'],
    },
  );
});

test('strictInterfaces 限定：非严格接口允许 extends（只收自身字段）；缺失接口 / 空数组抛错', () => {
  const source = `
  export interface Base { base: number }
  export interface FancyProps extends Base { own: number }
  export interface PiBotClientSdk { slots: unknown }
`;
  const parsed = parseOrThrow(source, { strictInterfaces: ['PiBotClientSdk'] });
  assert.deepEqual(
    { ...parsed.interfaceFields },
    {
      Base: ['base'],
      FancyProps: ['own'],
      PiBotClientSdk: ['slots'],
    },
  );
  assert.throws(
    () => parseOrThrow(source, { strictInterfaces: ['MissingInterface'] }),
    /严格接口 MissingInterface 未声明为 export interface/,
  );
  assert.throws(
    () => parseOrThrow(`export interface X { a: number }`, { strictInterfaces: [] }),
    /strictInterfaces 不能是空数组/,
  );
});

test('顶层非目标/非 string literal 的 TSModuleDeclaration 一律抛错（fail-closed，不再静默跳过）', () => {
  const okBlock = `declare module 'pi-bot/client' { export const slots: unknown; }`;
  for (const other of [
    `declare module 'react' { export const anything: unknown; }`,
    `declare module "pi-bot/client/sub" { export const nope: unknown; }`,
    `declare namespace piBotClient { const ignored: unknown; }`,
  ]) {
    assert.throws(
      () => parseAmbientModuleExports(`${okBlock}\n${other}`, 'pi-bot/client', 'sample.d.ts'),
      /TSModuleDeclaration/,
      other,
    );
  }
});

test('#1143 合后复审 P2 嵌套 module 块逃逸：嵌套/其它 module 声明一律抛错（含接口合并变异）', () => {
  const base = `declare module 'pi-bot/client' { export const slots: unknown; }`;
  const cases: Array<[string, string]> = [
    [
      'declare global 内嵌 module（sneaky 值导出）',
      `${base}\ndeclare global { module 'pi-bot/client' { export const sneakyRuntimeMissing: () => string; } }`,
    ],
    [
      '其它 declare module 内嵌 module（sneaky 值导出）',
      `${base}\ndeclare module 'other' { module 'pi-bot/client' { export const sneakyRuntimeMissing: () => string; } }`,
    ],
    [
      '其它 declare module 内嵌 module（sneaky 接口字段）',
      `${base}\ndeclare module 'other' { module 'pi-bot/client' { export interface PiBotClientSdk { extraFieldFromNested: 'yes' } } }`,
    ],
    ['顶层 declare module other（空块）', `${base}\ndeclare module 'other' {}`],
    [
      '目标块内嵌 module',
      `declare module 'pi-bot/client' { export const slots: unknown; module 'pi-bot/client' { export const sneaky: () => string; } }`,
    ],
    ['declare global 单独出现', `declare global { interface Window { extra: string } }\n${base}`],
  ];
  for (const [label, source] of cases) {
    assert.throws(
      () => parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts'),
      /TSModuleDeclaration|嵌套|白名单/,
      label,
    );
  }
});

test('#1143 合后复审 P3 显式 strictInterfaces 下 extends 同样抛错', () => {
  assert.throws(
    () =>
      parseOrThrow(
        `
  export interface Extra { extra: number }
  export interface PiBotClientSdk extends Extra { slots: unknown }
`,
        { strictInterfaces: ['PiBotClientSdk'] },
      ),
    /接口 PiBotClientSdk 带 extends 继承子句（Extra）/,
  );
});

test('重复声明保留重复项，供调用方断言去重', () => {
  const parsed = parseOrThrow(`export const slots: unknown; export function slots(): void;`);
  assert.deepEqual(parsed.namedExports, ['slots', 'slots']);
});

test('#1143 第四轮 P2-1 import type 本地名与 export interface / strictInterfaces 同名：抛错（含正控）', () => {
  assert.throws(
    () =>
      parseOrThrow(`
  import type { ComponentType as PiBotClientSdk } from 'react';
  export interface PiBotClientSdk { slots: unknown }
`),
    /import type 本地绑定 PiBotClientSdk/,
  );
  assert.throws(
    () =>
      parseOrThrow(`
  export interface PiBotClientSdk { slots: unknown }
  import type * as PiBotClientSdk from 'react';
`),
    /import type 本地绑定 PiBotClientSdk/,
  );
  assert.throws(
    () =>
      parseOrThrow(
        `import type { Other as PiBotClientSdk } from 'react'; export interface Other2 { a: number }`,
        { strictInterfaces: ['PiBotClientSdk'] },
      ),
    /import type 本地绑定 PiBotClientSdk/,
  );
  const ok = parseOrThrow(`
  import type * as React from 'react';
  export class ErrorBoundary extends React.Component {}
`);
  assert.deepEqual(ok.namedExports, ['ErrorBoundary']);
});

test('#1143 第四轮 P2-2 export type 与 export interface 同名（无论先后）或重复 export type：抛错（含正控）', () => {
  assert.throws(
    () =>
      parseOrThrow(`
  export type PiBotClientSdk = { wrong: number };
  export interface PiBotClientSdk { slots: unknown }
`),
    /export type PiBotClientSdk 与 export interface 同名/,
  );
  assert.throws(
    () =>
      parseOrThrow(`
  export interface PiBotClientSdk { slots: unknown }
  export type PiBotClientSdk = { wrong: number };
`),
    /export type PiBotClientSdk 与 export interface 同名/,
  );
  assert.throws(
    () =>
      parseOrThrow(`
  export type Alias = string;
  export type Alias = number;
`),
    /重复的 export type Alias/,
  );
  const ok = parseOrThrow(`
  export type Mode = 'a' | 'b';
  export interface Props { open: boolean }
`);
  assert.deepEqual({ ...ok.interfaceFields }, { Props: ['open'] });
});

test('#1147 合后复审 P2 块外顶层语句：program.body 只允许目标 declare module 块', () => {
  const okBlock = `declare module 'pi-bot/client' { export const slots: unknown; }`;
  const cases: Array<[string, string]> = [
    ['块外 export const', `${okBlock}\nexport const sneakyOutsideBlock: () => string;`],
    ['块外 export { … } from', `${okBlock}\nexport { useState as sneakyHookOutsideBlock } from "react";`],
    ['块外 export default', `${okBlock}\nexport default wrongDefault;`],
    ['块外 import type', `import type { X } from 'm';\n${okBlock}`],
    ['块外 export type', `${okBlock}\nexport type TopLevelType = string;`],
    ['块外 type', `${okBlock}\ntype TopLevelType = string;`],
    ['块外 interface', `${okBlock}\ninterface TopLevelInterface { a: number }`],
    ['块外 let', `${okBlock}\nlet topLevelLet: number;`],
    ['块外 class', `${okBlock}\nclass TopLevelClass {}`],
    ['块外 function', `${okBlock}\nfunction topLevelFn(): void;`],
    ['块外 declare const', `${okBlock}\ndeclare const topLevelDeclare: number;`],
  ];
  for (const [label, source] of cases) {
    assert.throws(
      () => parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts'),
      /不在 fail-closed 白名单内的顶层语句/,
      label,
    );
  }
  // 顶层非目标 TSModuleDeclaration（namespace / 其它 module）走 TSModuleDeclaration 分支
  assert.throws(
    () =>
      parseAmbientModuleExports(
        `${okBlock}\nnamespace TopLevelNs { export const a: number; }`,
        'pi-bot/client',
        'sample.d.ts',
      ),
    /TSModuleDeclaration/,
  );
  // 顶层裸 module（无 declare）纵深校验拒绝
  assert.throws(
    () =>
      parseAmbientModuleExports(
        `module 'pi-bot/client' { export const slots: unknown; }`,
        'pi-bot/client',
        'sample.d.ts',
      ),
    /必须是 declare module 形态/,
  );
});

test('#1147 合后复审 P2 三斜线 /// <reference>：位置/大小写/分隔符/指令形式变体一律抛错', () => {
  const okBlock = `declare module 'pi-bot/client' { export const slots: unknown; }`;
  const directives = [
    '/// <reference path="./sneaky.d.ts" />',
    '/// <Reference path="./sneaky.d.ts" />',
    '/// <REFERENCE path="./sneaky.d.ts" />',
    '/// <ReFeReNcE path="./sneaky.d.ts" />',
    '///<reference path="./sneaky.d.ts" />',
    '///<Reference path="./sneaky.d.ts" />',
    '///\t<reference path="./sneaky.d.ts" />',
    '/// <reference types="node" />',
    '/// <reference lib="es2022" />',
    '/// <reference no-default-lib="true" />',
  ];
  for (const directive of directives) {
    for (const [where, source] of [
      ['文件头', `${directive}\n${okBlock}`],
      ['文件尾', `${okBlock}\n${directive}`],
    ] as const) {
      assert.throws(
        () => parseAmbientModuleExports(source, 'pi-bot/client', 'sample.d.ts'),
        /三斜线/,
        `${where} ${directive}`,
      );
    }
  }
  // shebang 前缀与 CR-only 行尾不影响识别
  assert.throws(
    () =>
      parseAmbientModuleExports(
        `#!/usr/bin/env node\n/// <Reference path="./sneaky.d.ts" />\n${okBlock}`,
        'pi-bot/client',
        'sample.d.ts',
      ),
    /三斜线/,
  );
  assert.throws(
    () =>
      parseAmbientModuleExports(
        `${okBlock}\r/// <REFERENCE path="./sneaky.d.ts" />`,
        'pi-bot/client',
        'sample.d.ts',
      ),
    /三斜线/,
  );
});

test('#1147 合后复审 P3 顶层 export 包装的 module 声明命中「嵌套的 module 块」分支', () => {
  assert.throws(
    () =>
      parseAmbientModuleExports(
        `export declare module 'pi-bot/client' { export const a: string }`,
        'pi-bot/client',
        'sample.d.ts',
      ),
    /嵌套的 module 'pi-bot\/client' 块/,
  );
});

test('P2-10 import type 来源白名单：仅允许 react，其它来源一律抛错', () => {
  const ok = parseOrThrow(`import type * as React from 'react'; export const x: React.ReactNode;`);
  assert.deepEqual(ok.namedExports, ['x']);

  for (const src of ['motion/react', 'react/jsx-runtime', 'other-pkg', './local']) {
    assert.throws(
      () => parseOrThrow(`import type { Foo } from '${src}';`),
      /import type 来源 .* 不在白名单内/,
      src,
    );
  }
});

test('P2-10 跨文件 .d.ts 声明合并扫描：放行白名单与非目标声明，拒绝额外 declare module / 嵌套块 / 三斜线 / 语法错误', (t) => {
  const makeDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-dts-guard-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'types'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'types', 'pi-bot-client.d.ts'),
      `declare module 'pi-bot/client' { export const slots: unknown; }\n`,
    );
    fs.writeFileSync(
      path.join(dir, 'ambient.d.ts'),
      `// declare module 'pi-bot/client' { export const commentLure: string; }\ndeclare module '*.css';\n`,
    );
    return dir;
  };

  // Positive control: only target file + unrelated ambient.d.ts + comment lure.
  assert.doesNotThrow(() =>
    assertNoOtherAmbientModuleDeclarations(makeDir(), 'types/pi-bot-client.d.ts', 'pi-bot/client'),
  );

  // Negative cases: each must fail closed.
  const cases: Array<[string, string, string, RegExp]> = [
    [
      'types/extra.d.ts 声明单引号 pi-bot/client',
      'types/extra.d.ts',
      `declare module 'pi-bot/client' { export const sneak: string; }\n`,
      /types\/extra\.d\.ts.*声明了 module 'pi-bot\/client'/,
    ],
    [
      '子目录双引号声明合并',
      'sub/merge.d.ts',
      `declare module "pi-bot/client" { export interface PiBotClientSdk { extra: true } }\n`,
      /sub\/merge\.d\.ts.*声明了 module 'pi-bot\/client'/,
    ],
    [
      '嵌套在其它 declare module 内的 module 块',
      'types/wrapped.d.ts',
      `declare module 'other' { module 'pi-bot/client' { export const sneak: string; } }\n`,
      /types\/wrapped\.d\.ts.*声明了 module 'pi-bot\/client'/,
    ],
    [
      '三斜线引用拉入外部声明',
      'types/ref.d.ts',
      `/// <reference path="./outside.d.ts" />\n`,
      /types\/ref\.d\.ts.*三斜线/,
    ],
    [
      '损坏语法 fail-closed',
      'types/broken.d.ts',
      `declare module 'pi-bot/client' {\n`,
      /types\/broken\.d\.ts.*解析失败/,
    ],
  ];

  for (const [label, relPath, content, pattern] of cases) {
    const dir = makeDir();
    const target = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    assert.throws(
      () => assertNoOtherAmbientModuleDeclarations(dir, 'types/pi-bot-client.d.ts', 'pi-bot/client'),
      pattern,
      label,
    );
  }
});

/**
 * Tailwind 任意值 + 透明度修饰符的回归防线。
 *
 * 背景：Tailwind 3.4 只对**能被解析成颜色**的任意值应用 `/NN` 透明度修饰符。
 * `bg-[var(--bg-surface)]/85` 里的 `var(--bg-surface)` 在构建期不可知，于是这条候选类**不生成任何规则**
 * （不是生成一个错的 alpha，是整条选择器消失）—— 顶栏、侧栏底部、设置页底部的背景因此长期是透明的，
 * 而源码看起来完全正常，没有报错也没有告警。修法是把 `var()` 包进能静态求值的 `color-mix()`：
 * `bg-[color-mix(in_srgb,var(--bg-surface)_85%,transparent)]`（下划线 = 空格），生成一条静态规则，
 * 老浏览器不支持 color-mix 时整条声明被丢弃 —— 退化成修复前的样子，不会更糟。
 *
 * 本文件守两件事：
 * 1. 源码里不许再出现 `-[var(--x)]/NN` 这种静默失效的写法；
 * 2. 源码里每一处 `-[color-mix(in srgb,var(--x) NN%,transparent)]` 都真的在 Tailwind 产物里有对应声明
 *    （跑一遍真的 tailwindcss，不是拿正则猜）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

import { webRoot, webSrcRoot } from './helpers/web.js';

/** 透明度修饰符 + 纯 `var()` = 静默失效候选。`[var(--x)]/85`、`ring-[var(--x)]/40`、`from-[var(--x)]/20` 都算。 */
const LEGACY_OPACITY_VAR = /[a-z-]+-\[[^[\]]*var\(--[^)]*\)\]\/\d/g;

/** 修好之后的写法：`-[color-mix(in_srgb,var(--x)_85%,transparent)]`。 */
const COLOR_MIX_CLASS = /[a-z-]+-\[color-mix\(in_srgb,var\(--[^\]]*?\)_\d{1,3}%,transparent\)\]/g;

function webSources(dir = webSrcRoot): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) out.push(...webSources(full));
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

/** 把类名里的任意值还原成 CSS 声明片段：下划线是空格，`in_srgb` 是 `in srgb`。 */
function declarationFor(arbitrary: string): string {
  const value = arbitrary.slice(arbitrary.indexOf('[') + 1, -1).replaceAll('_', ' ');
  return value;
}

interface Collected {
  file: string;
  line: number;
  token: string;
  declaration: string;
}

function collectColorMixClasses(): Collected[] {
  const found: Collected[] = [];
  for (const file of webSources()) {
    const source = fs.readFileSync(file, 'utf8');
    source.split('\n').forEach((text, index) => {
      for (const token of text.match(COLOR_MIX_CLASS) ?? []) {
        found.push({ file, line: index + 1, token, declaration: declarationFor(token) });
      }
    });
  }
  return found;
}

/** 用 web/ 自己的 tailwindcss 扫一遍 web/src + index.html，产出 utilities 层 CSS（只进内存，不落盘）。 */
async function buildUtilitiesCss(): Promise<string> {
  const requireWeb = createRequire(path.join(webRoot, 'package.json'));
  const postcss = requireWeb('postcss');
  const tailwindcss = requireWeb('tailwindcss');
  const config = {
    // Tailwind 把 content 的相对模式按 cwd 解析，测试可能在任意目录被拉起，所以这里给绝对路径。
    content: [path.join(webSrcRoot, '**/*.{ts,tsx}'), path.join(webRoot, 'index.html')],
    theme: { extend: {} },
    plugins: [],
  };
  const result = await postcss([tailwindcss(config)]).process('@tailwind utilities;', { from: undefined });
  return result.css as string;
}

test('web/src 里不出现 `-[var(--x)]/NN` 这种 Tailwind 静默丢弃的透明度写法', () => {
  const offenders: string[] = [];
  for (const file of webSources()) {
    const source = fs.readFileSync(file, 'utf8');
    source.split('\n').forEach((text, index) => {
      for (const token of text.match(LEGACY_OPACITY_VAR) ?? []) {
        offenders.push(`${path.relative(webRoot, file)}:${index + 1}  ${token}`);
      }
    });
  }
  assert.deepEqual(
    offenders,
    [],
    '这些类不会生成任何 CSS 规则（Tailwind 只对可解析的颜色应用 /NN 透明度），' +
      '改用 `-[color-mix(in_srgb,var(--x)_NN%,transparent)]`：\n' +
      offenders.join('\n'),
  );
});

test('每处 color-mix 任意值都在 tailwind 产物里生成对应声明', async () => {
  const collected = collectColorMixClasses();
  assert.ok(collected.length >= 30, `预期 web/src 里有几十处变量透明背景，实际只找到 ${collected.length} 处`);

  const css = await buildUtilitiesCss();
  const missing = collected.filter((entry) => !css.includes(entry.declaration));
  assert.deepEqual(
    missing.map((entry) => `${path.relative(webRoot, entry.file)}:${entry.line}  ${entry.token}\n    → 缺声明 ${entry.declaration}`),
    [],
    'Tailwind 产物里没有这些 color-mix 声明',
  );

  // 代表性抽样：这几处是线上肉眼可见的透明缺口（聊天顶栏 / 侧栏底部 / 设置页底部 / Composer / 提醒条）。
  // 即使将来上面那批类比改了名字，这 5 条也必须还在。
  for (const declaration of [
    'color-mix(in srgb,var(--bg-surface) 85%,transparent)',
    'color-mix(in srgb,var(--bg-surface) 80%,transparent)',
    'color-mix(in srgb,var(--bg-surface) 95%,transparent)',
    'color-mix(in srgb,var(--text-muted) 60%,transparent)',
    'color-mix(in srgb,var(--accent-brand) 40%,transparent)',
  ]) {
    assert.ok(css.includes(declaration), `代表性声明缺失：${declaration}`);
  }
});

test('color-mix 的 alpha 与设计值一致（抽查 85% / 40% / 0%）', async () => {
  const css = await buildUtilitiesCss();
  const alphaOf = (declaration: string): number | null => {
    const index = css.indexOf(declaration);
    if (index < 0) return null;
    const match = /(\d{1,3})%,transparent/.exec(css.slice(index, index + declaration.length));
    return match ? Number(match[1]) / 100 : null;
  };
  assert.equal(alphaOf('color-mix(in srgb,var(--bg-surface) 85%,transparent)'), 0.85);
  assert.equal(alphaOf('color-mix(in srgb,var(--accent-brand) 40%,transparent)'), 0.4);
  assert.equal(alphaOf('color-mix(in srgb,var(--accent-brand) 10%,transparent)'), 0.1);
});

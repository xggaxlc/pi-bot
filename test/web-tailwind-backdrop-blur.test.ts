/**
 * Tailwind `backdrop-blur-*` 与 SwarmDrawer 遮罩模糊的回归防线。
 *
 * 背景：
 * 1. `SwarmDrawer` 遮罩曾写成 `backdrop-blur-[1px]`，视觉上几乎无模糊，与其它标准弹窗（`backdrop-blur-sm` / 4px）不一致。
 * 2. Tailwind 3.4 默认没有 `backdrop-blur-xs`，项目里有 17 个文件 / 18 处用了该类，因缺少 `theme.extend.backdropBlur.xs`
 *    导致线上 CSS 静默丢失规则。
 *
 * 本文件锁住三件事：
 * 1. SwarmDrawer 遮罩使用 `backdrop-blur-sm`，不再使用 `backdrop-blur-[1px]`；
 * 2. `web/tailwind.config.js` 的 `theme.extend.backdropBlur.xs === '2px'`，且 postcss + tailwindcss 编译能产出 `blur(2px)`；
 * 3. `web/src` 中所有 `backdrop-blur-<name>` 命名档（排除 `[...]` 任意值）必须是 Tailwind 默认档或配置扩展档。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { webRoot, webSrcRoot } from './helpers/web.js';

const NAMED_BACKDROP_BLUR_RE = /\bbackdrop-blur-(?!\[)([A-Za-z0-9_.-]+)/g;
const EXPECTED_NAMED_KEYS = ['none', 'sm', 'md', 'lg', 'xl', '2xl', '3xl', 'xs'] as const;

function webSources(dir = webSrcRoot): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...webSources(full));
    else if (/\.(?:ts|tsx|js|jsx|css|html)$/.test(entry.name)) out.push(full);
  }
  return out;
}

async function loadTailwindConfig(): Promise<Record<string, any>> {
  const configMod = await import(pathToFileURL(path.join(webRoot, 'tailwind.config.js')).href);
  return configMod.default ?? configMod;
}

test('SwarmDrawer 遮罩使用 backdrop-blur-sm，不再使用 backdrop-blur-[1px]', () => {
  const drawerPath = path.join(webSrcRoot, 'features', 'swarm', 'SwarmDrawer.tsx');
  const source = fs.readFileSync(drawerPath, 'utf8');
  assert.doesNotMatch(source, /backdrop-blur-\[1px\]/, 'SwarmDrawer 不应再使用几乎无效的 backdrop-blur-[1px]');

  const overlayLines = source
    .split('\n')
    .filter((line) => line.includes('closeSwarmDrawer') && line.includes('aria-hidden="true"'));
  assert.equal(overlayLines.length, 1, '应能唯一定位 SwarmDrawer 遮罩节点');
  assert.match(overlayLines[0]!, /\bbg-black\/40\b/);
  assert.match(overlayLines[0]!, /\bbackdrop-blur-sm\b/);
});

test('tailwind.config.js 扩展 backdropBlur.xs === 2px，且编译 backdrop-blur-xs 产出 blur(2px)', async () => {
  const baseConfig = await loadTailwindConfig();
  assert.equal(baseConfig.theme?.extend?.backdropBlur?.xs, '2px');

  const requireWeb = createRequire(path.join(webRoot, 'package.json'));
  const postcss = requireWeb('postcss');
  const tailwindcss = requireWeb('tailwindcss');
  const result = await postcss([
    tailwindcss({
      ...baseConfig,
      content: [
        path.join(webSrcRoot, 'features', 'dialogs', 'MemoryManagerModal.tsx'),
        path.join(webSrcRoot, 'features', 'swarm', 'SwarmDrawer.tsx'),
      ],
    }),
  ]).process('@tailwind utilities;', { from: undefined });
  const css = result.css as string;

  assert.match(
    css,
    /\.backdrop-blur-xs\s*\{[^}]*--tw-backdrop-blur:\s*blur\(2px\)/,
    'Expected compiled Tailwind CSS to define .backdrop-blur-xs with blur(2px)',
  );
  assert.match(
    css,
    /\.backdrop-blur-sm\s*\{[^}]*--tw-backdrop-blur:\s*blur\(4px\)/,
    'Expected compiled Tailwind CSS to keep default .backdrop-blur-sm at blur(4px)',
  );
});

test('web/src 中所有 backdrop-blur 命名档均在 Tailwind 默认档或扩展档内', async () => {
  const baseConfig = await loadTailwindConfig();
  const requireWeb = createRequire(path.join(webRoot, 'package.json'));
  const resolveConfig = requireWeb('tailwindcss/resolveConfig');
  const resolved = resolveConfig(baseConfig);
  const resolvedKeys = Object.keys(resolved.theme?.backdropBlur ?? {}).filter((key) => key !== 'DEFAULT');
  const validKeys = new Set(resolvedKeys);

  for (const key of EXPECTED_NAMED_KEYS) {
    assert.ok(validKeys.has(key), `tailwind.config.js 解析后的 backdropBlur 缺少预期档位: ${key}`);
  }

  const offenders: string[] = [];
  let matchedXsCount = 0;
  for (const file of webSources()) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      for (const match of line.matchAll(NAMED_BACKDROP_BLUR_RE)) {
        const name = match[1]!;
        if (name === 'xs') matchedXsCount += 1;
        if (!validKeys.has(name)) {
          offenders.push(`${path.relative(webRoot, file)}:${index + 1} ${match[0]}`);
        }
      }
    });
  }

  assert.ok(matchedXsCount > 0, '预期 web/src 中至少能扫到现有 backdrop-blur-xs 用法（避免正则失效假绿）');
  assert.deepEqual(
    offenders,
    [],
    `发现未在 Tailwind backdropBlur 中定义的命名档（会静默丢弃规则）：\n${offenders.join('\n')}`,
  );
});

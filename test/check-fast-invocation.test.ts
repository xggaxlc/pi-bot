import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { buildTsxInvocation, resolveTsxEntry, runTests } from '../scripts/check-fast.mjs';

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 模拟 Windows `npm ci` 后的 tsx 布局：`.bin/tsx` 是无后缀 POSIX sh 包装（不能直接 spawn），
 * 真正的入口在 `node_modules/tsx/dist/cli.mjs`，由 `package.json#bin` 指向。
 */
function makeTsxFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-check-fast-'));
  tempDirs.push(root);
  const tsxEntry = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const shellWrapper = path.join(root, 'node_modules', '.bin', 'tsx');
  fs.mkdirSync(path.dirname(tsxEntry), { recursive: true });
  fs.mkdirSync(path.dirname(shellWrapper), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'node_modules', 'tsx', 'package.json'),
    JSON.stringify({ name: 'tsx', version: '0.0.0-test', bin: './dist/cli.mjs' }),
    'utf8',
  );
  fs.writeFileSync(tsxEntry, '#!/usr/bin/env node\n', 'utf8');
  fs.writeFileSync(shellWrapper, '#!/bin/sh\nexit 1\n', 'utf8');
  return { root, tsxEntry, shellWrapper };
}

const SUBSET = { mode: 'subset', reason: '', tests: ['test/web-render-acp-tab.test.ts'] };

test('check-fast：Windows 布局下选一个测试文件时，启动当前 Node + tsx JS 入口，而不是 .bin 无后缀包装', () => {
  const { root, tsxEntry, shellWrapper } = makeTsxFixture();
  const calls: Array<{ executable: string; args: string[]; options: any }> = [];
  const result = runTests(SUBSET, root, {
    tempDataDir: path.join(root, 'data'),
    spawn: (executable: string, args: string[], options: any) => {
      calls.push({ executable, args, options });
      return { status: 0 };
    },
  });

  assert.equal(result.status, 0);
  assert.equal(result.launchError, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].executable, process.execPath);
  assert.equal(calls[0].args[0], tsxEntry);
  assert.notEqual(calls[0].args[0], shellWrapper);
  assert.ok(calls[0].args.includes('test/web-render-acp-tab.test.ts'));
  assert.equal(calls[0].options.env.PI_BOT_TEST, '1');

  // 纯解析同样不能落到无后缀包装上。
  assert.equal(resolveTsxEntry(root), tsxEntry);
  assert.deepEqual(buildTsxInvocation(root, SUBSET), {
    executable: process.execPath,
    args: [
      tsxEntry,
      '--test',
      '--test-concurrency=8',
      '--import',
      './test/helpers/tmp-cleanup.ts',
      'test/web-render-acp-tab.test.ts',
    ],
    shell: false,
  });
});

test('check-fast：启动失败返回 launchError，与断言失败（非零退出但无 error）区分开', () => {
  const { root } = makeTsxFixture();

  const launchFailure = runTests(SUBSET, root, {
    tempDataDir: path.join(root, 'data'),
    spawn: () => ({
      status: null,
      error: Object.assign(new Error('spawn tsx ENOENT'), { code: 'ENOENT' }),
    }),
  });
  assert.equal(launchFailure.status, 1);
  assert.match(launchFailure.launchError, /启动测试进程失败/);
  assert.match(launchFailure.launchError, /ENOENT/);

  const assertionFailure = runTests(SUBSET, root, {
    tempDataDir: path.join(root, 'data'),
    spawn: () => ({ status: 1 }),
  });
  assert.equal(assertionFailure.status, 1);
  assert.equal(assertionFailure.launchError, null);
});

test('check-fast：full 模式发现嵌套 test/<domain>/*.test.ts 并跳过 helpers/fixtures', () => {
  const { root, tsxEntry } = makeTsxFixture();
  const write = (rel: string) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, 'export {};\n', 'utf8');
  };
  write('test/flat.test.ts');
  write('test/db/nested.test.ts');
  write('test/helpers/ignored.test.ts');
  write('test/fixtures/ignored.test.ts');

  const fullInvocation = buildTsxInvocation(root, { mode: 'full', reason: '', tests: [] });
  assert.deepEqual(fullInvocation, {
    executable: process.execPath,
    args: [
      tsxEntry,
      '--test',
      '--test-concurrency=8',
      '--import',
      './test/helpers/tmp-cleanup.ts',
      'test/db/nested.test.ts',
      'test/flat.test.ts',
    ],
    shell: false,
  });

  const nestedSubset = buildTsxInvocation(root, {
    mode: 'subset',
    reason: '',
    tests: ['test/db/nested.test.ts'],
  });
  assert.ok(nestedSubset.args.includes('test/db/nested.test.ts'));
});

test('check-fast：full 模式在 test/ 为空或仅含忽略目录时不启动 node --test', () => {
  const { root } = makeTsxFixture();
  const write = (rel: string) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, 'export {};\n', 'utf8');
  };
  write('test/helpers/ignored.test.ts');
  write('test/__snapshots__/ignored.test.ts');

  let spawnCount = 0;
  const result = runTests({ mode: 'full', reason: '', tests: [] }, root, {
    tempDataDir: path.join(root, 'data'),
    spawn: () => {
      spawnCount += 1;
      return { status: 1 };
    },
  });
  assert.equal(spawnCount, 0);
  assert.equal(result.status, 0);
  assert.equal(result.launchError, null);
  assert.ok(result.invocation.executable);
});

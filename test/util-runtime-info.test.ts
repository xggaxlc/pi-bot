import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findRepoRoot, formatUptime } from '../src/util/runtime-info.js';

test('runtime-info: formatUptime 格式化边界值', () => {
  assert.equal(formatUptime(0), '0 秒');
  assert.equal(formatUptime(45), '45 秒');
  assert.equal(formatUptime(65), '1 分钟 5 秒');
  assert.equal(formatUptime(125), '2 分钟 5 秒');
  assert.equal(formatUptime(3600), '1 小时 0 分钟 0 秒');
  assert.equal(formatUptime(3665), '1 小时 1 分钟 5 秒');
  assert.equal(formatUptime(86400), '1 天 0 小时 0 分钟 0 秒');
  assert.equal(formatUptime(90061), '1 天 1 小时 1 分钟 1 秒');
});

test('runtime-info: findRepoRoot 返回仓库根目录（含 package.json 与 .git）', () => {
  const previous = process.env.PI_BOT_REPO_ROOT;
  delete process.env.PI_BOT_REPO_ROOT;
  try {
    const root = findRepoRoot();
    const expectedRoot = path.resolve(import.meta.dirname, '..');
    assert.equal(root, expectedRoot);
    assert.ok(fs.existsSync(path.join(root, 'package.json')), '应存在 package.json');
    assert.ok(fs.existsSync(path.join(root, '.git')), '应存在 .git');
  } finally {
    if (previous !== undefined) process.env.PI_BOT_REPO_ROOT = previous;
  }
});

test('runtime-info: findRepoRoot 优先返回显式传入的 startDir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-runtime-info-'));
  try {
    assert.equal(findRepoRoot(dir), path.resolve(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

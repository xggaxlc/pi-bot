/**
 * 扩展版本比较：扩展上报的 `manifest.version` vs 平台内置包版本 → 四种状态。
 *
 * 为什么单独立项：设置页要靠它决定「提示更新 / 不提示」，而版本号一旦用 `!==` 比字符串，
 * `0.10.0` 会排在 `0.9.9` 前面（字符串序），用户就会被告知「你装的是新的」—— 正好反了。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

const { browserExtVersionState, compareVersionTriples, parseVersionTriple } = await import(
  '../src/runtime/version-compare.js'
);

test('parseVersionTriple: 只认 x.y.z（允许 v 前缀与首尾空白），其余一律 null', () => {
  assert.deepEqual(parseVersionTriple('0.2.0'), [0, 2, 0]);
  assert.deepEqual(parseVersionTriple('v1.10.3'), [1, 10, 3]);
  assert.deepEqual(parseVersionTriple('  0.10.0  '), [0, 10, 0]);
  for (const bad of ['', '   ', '0.2', '0.2.0.1', '1.2.a', 'latest', '0.2.0-beta', null, undefined]) {
    assert.equal(parseVersionTriple(bad as string | null | undefined), null, `${String(bad)} 应判定为不可解析`);
  }
});

test('compareVersionTriples: 按数字比，不是按字符串比', () => {
  assert.equal(compareVersionTriples([0, 2, 0], [0, 2, 0]), 0);
  assert.equal(compareVersionTriples([0, 9, 9], [0, 10, 0]), -1);
  assert.equal(compareVersionTriples([0, 10, 0], [0, 9, 9]), 1);
  assert.equal(compareVersionTriples([1, 0, 0], [0, 99, 99]), 1);
  assert.equal(compareVersionTriples([0, 2, 0], [0, 2, 1]), -1);
});

test('version state: 上报旧 → outdated；一致 → upToDate；上报新 → newer', () => {
  assert.equal(browserExtVersionState('0.1.0', '0.2.0'), 'outdated');
  assert.equal(browserExtVersionState('0.2.0', '0.2.0'), 'upToDate');
  assert.equal(browserExtVersionState('0.3.0', '0.2.0'), 'newer');
  // 数字序：0.10.0 比 0.9.0 新，字符串比较会给反答案。
  assert.equal(browserExtVersionState('0.10.0', '0.9.0'), 'newer');
  assert.equal(browserExtVersionState('0.9.0', '0.10.0'), 'outdated');
});

test('version state: unknown —— 老扩展不上报 / 平台内置版本读不到 / 格式不认识，都不提示', () => {
  assert.equal(browserExtVersionState(undefined, '0.2.0'), 'unknown');
  assert.equal(browserExtVersionState('', '0.2.0'), 'unknown');
  assert.equal(browserExtVersionState('0.2.0', undefined), 'unknown');
  assert.equal(browserExtVersionState('0.2.0', ''), 'unknown');
  assert.equal(browserExtVersionState('0.2.0-beta', '0.2.0'), 'unknown');
  assert.equal(browserExtVersionState('0.2.0', 'dev'), 'unknown');
});

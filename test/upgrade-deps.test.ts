import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import {
  PARKED_DIR_PREFIX,
  cleanupParkedNodeModules,
  listParkedDirs,
  newestParkedNodeModules,
  parkNodeModules,
  parkStamp,
  restoreParkedNodeModules,
} from '../src/cli/upgrade-deps.js';

/**
 * 依赖挪开（`src/cli/upgrade-deps.ts`）的文件系统行为。
 *
 * 真正的现场在 Windows：服务进程映射着 `node_modules` 里的原生库，`npm ci` 删不掉（EPERM），但整棵目录可以改名。
 * 这里只验文件系统那一半——「挪走 / 挪回 / 清理 / 挪不动时不破坏已有状态」——流水线怎么用它在 `upgrade-guard.test.ts`
 * 的 f 组。
 */

const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-upgrade-deps-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function seed(dir: string, marker: string): void {
  fs.mkdirSync(path.join(dir, 'node_modules', '@img', 'sharp-win32-x64', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', '@img', 'sharp-win32-x64', 'lib', 'libvips-42.dll'), marker, 'utf8');
  fs.writeFileSync(path.join(dir, 'node_modules', 'marker.txt'), marker, 'utf8');
}

function markerOf(dir: string): string | null {
  const file = path.join(dir, 'node_modules', 'marker.txt');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

test('挪走: 原位置不再有 node_modules，内容整棵进了 .tmp-pibot-parked-<stamp>/node_modules', () => {
  const dir = tempDir();
  seed(dir, '旧依赖');

  const result = parkNodeModules(dir, 'stamp-1');
  assert.ok(result.parked, `应该挪成功: ${result.note}`);
  assert.equal(markerOf(dir), null, '原位置不能再有 node_modules');
  assert.equal(fs.readFileSync(path.join(result.parked!, 'marker.txt'), 'utf8'), '旧依赖');
  assert.equal(
    path.basename(path.dirname(result.parked!)).startsWith(PARKED_DIR_PREFIX),
    true,
    '容器目录名要带 .tmp- 前缀（.gitignore 靠它忽略）',
  );
  assert.equal(newestParkedNodeModules(dir), result.parked);
});

test('挪走: 没有 node_modules 时不抛、不留空壳', () => {
  const dir = tempDir();
  const result = parkNodeModules(dir, 'stamp-1');
  assert.equal(result.parked, undefined);
  assert.match(result.note ?? '', /没有 node_modules/);
  assert.deepEqual(listParkedDirs(dir), []);
});

test('挪走: 同一个 stamp 撞车时挪不动，且绝不删掉已经挪出来的那棵', () => {
  const dir = tempDir();
  seed(dir, '旧依赖');
  const first = parkNodeModules(dir, 'stamp-1');
  assert.ok(first.parked);
  // 又来一个 node_modules（另一个升级），但 stamp 相同：目标已存在，改名失败。
  seed(dir, '第二个升级的依赖');
  const second = parkNodeModules(dir, 'stamp-1');

  assert.equal(second.parked, undefined);
  assert.match(second.note ?? '', /挪开 node_modules 失败/);
  assert.equal(fs.readFileSync(path.join(first.parked!, 'marker.txt'), 'utf8'), '旧依赖', '先前那棵必须还在');
  assert.equal(markerOf(dir), '第二个升级的依赖', '挪不动就原样留着，交给调用方照旧就地装');
});

test('挪回: 新装的那棵被清掉，旧的那棵原样回到 node_modules，容器不残留', () => {
  const dir = tempDir();
  seed(dir, '旧依赖');
  const parked = parkNodeModules(dir, 'stamp-1');
  assert.ok(parked.parked);
  // npm ci 装进空目录（这里模拟成半成品）
  fs.mkdirSync(path.join(dir, 'node_modules', 'half-installed'), { recursive: true });

  const restored = restoreParkedNodeModules(dir, 'stamp-2', parked.parked);
  assert.equal(restored.ok, true, restored.message);
  assert.equal(markerOf(dir), '旧依赖');
  assert.equal(fs.existsSync(path.join(dir, 'node_modules', 'half-installed')), false);
  assert.deepEqual(listParkedDirs(dir), [], '空容器顺手删掉');
  assert.equal(newestParkedNodeModules(dir), undefined);
});

test('挪回: 记录的目录不存在时如实报失败，现役依赖不能被动到', () => {
  const dir = tempDir();
  seed(dir, '现有依赖');
  const restored = restoreParkedNodeModules(dir, 'stamp-1', path.join(dir, '.tmp-pibot-parked-gone', 'node_modules'));
  assert.equal(restored.ok, false);
  assert.match(restored.message, /记录的旧依赖目录已不存在/);
  assert.equal(markerOf(dir), '现有依赖', '现有依赖不能被动到');
});

test('挪回: 旧树改名失败时把新树改回原位，不留一个空 node_modules', () => {
  const dir = tempDir();
  seed(dir, '旧依赖');
  const parked = parkNodeModules(dir, 'stamp-1');
  assert.ok(parked.parked, `应该挪成功: ${parked.note}`);
  seed(dir, '新依赖');

  const realRenameSync = fs.renameSync;
  let calls = 0;
  // 第 1 次是「新树 → discarded」，第 2 次是「旧树 → live」：让后者失败，看新树能不能改回来。
  (fs as { renameSync: typeof fs.renameSync }).renameSync = ((...args: Parameters<typeof fs.renameSync>) => {
    calls += 1;
    if (calls === 2) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return realRenameSync(...args);
  }) as typeof fs.renameSync;

  try {
    const restored = restoreParkedNodeModules(dir, 'stamp-2', parked.parked!);
    assert.equal(restored.ok, false);
    assert.match(restored.message, /把旧依赖目录挪回 node_modules 失败/);
    assert.equal(markerOf(dir), '新依赖', '新树必须被改回原位，不能留下空目录');
    assert.equal(fs.existsSync(parked.parked!), true, '旧树还在原地，没有丢');
  } finally {
    (fs as { renameSync: typeof fs.renameSync }).renameSync = realRenameSync;
  }
});

test('清理: 默认全删；带 minAgeMs 时只删足够老的（别误删另一次正在进行的升级）', async () => {
  const dir = tempDir();
  seed(dir, '老依赖');
  parkNodeModules(dir, 'old');
  seed(dir, '新依赖');
  parkNodeModules(dir, 'fresh');
  assert.equal(listParkedDirs(dir).length, 2);

  const oldContainer = path.join(dir, `${PARKED_DIR_PREFIX}old`);
  const freshContainer = path.join(dir, `${PARKED_DIR_PREFIX}fresh`);
  const now = Date.now();
  fs.utimesSync(oldContainer, new Date(now - 60 * 60 * 1000), new Date(now - 60 * 60 * 1000));
  fs.utimesSync(freshContainer, new Date(now), new Date(now));

  const swept = await cleanupParkedNodeModules(dir, { minAgeMs: 30 * 60 * 1000, now });
  assert.deepEqual(swept.removed, [oldContainer]);
  assert.deepEqual(swept.kept, [freshContainer]);

  const rest = await cleanupParkedNodeModules(dir);
  assert.deepEqual(rest.removed, [freshContainer]);
  assert.deepEqual(listParkedDirs(dir), []);
});

test('清理: 第一次删不掉（进程刚死、句柄没放完）时重试几次再放弃', async () => {
  const dir = tempDir();
  seed(dir, '旧依赖');
  parkNodeModules(dir, 'stamp-1');
  const container = path.join(dir, `${PARKED_DIR_PREFIX}stamp-1`);

  const realRmSync = fs.rmSync;
  let calls = 0;
  // 第一次假装被占用（EBUSY），之后放行：重试必须把这次瞬时占用吃掉。
  (fs as { rmSync: typeof fs.rmSync }).rmSync = ((...args: Parameters<typeof fs.rmSync>) => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return realRmSync(...args);
  }) as typeof fs.rmSync;

  try {
    const swept = await cleanupParkedNodeModules(dir, { attempts: 3, retryDelayMs: 1 });
    assert.deepEqual(swept.removed, [container]);
    assert.deepEqual(swept.kept, []);
    assert.equal(calls, 2, '第一次失败后应当重试');
    assert.deepEqual(listParkedDirs(dir), []);
  } finally {
    (fs as { rmSync: typeof fs.rmSync }).rmSync = realRmSync;
  }
});

test('清理: 一直删不掉就如实记进 kept，不抛', async () => {
  const dir = tempDir();
  seed(dir, '旧依赖');
  parkNodeModules(dir, 'stamp-1');
  const container = path.join(dir, `${PARKED_DIR_PREFIX}stamp-1`);

  const realRmSync = fs.rmSync;
  (fs as { rmSync: typeof fs.rmSync }).rmSync = (() => {
    throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
  }) as typeof fs.rmSync;

  try {
    const swept = await cleanupParkedNodeModules(dir, { attempts: 2, retryDelayMs: 1 });
    assert.deepEqual(swept.removed, []);
    assert.deepEqual(swept.kept, [container]);
    assert.equal(listParkedDirs(dir).length, 1, '删不掉就留着，下次升级再清');
  } finally {
    (fs as { rmSync: typeof fs.rmSync }).rmSync = realRmSync;
  }
});

test('stamp: 时间戳不含冒号（Windows 文件名合法）', () => {
  assert.equal(/[:]/.test(parkStamp(1_700_000_000_000)), false);
});

test('挪走: 第一次改名被瞬时占用（EPERM）时重试一次就能成功', () => {
  const dir = tempDir();
  seed(dir, '旧依赖');

  const realRenameSync = fs.renameSync;
  let calls = 0;
  (fs as { renameSync: typeof fs.renameSync }).renameSync = ((...args: Parameters<typeof fs.renameSync>) => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    return realRenameSync(...args);
  }) as typeof fs.renameSync;

  try {
    const result = parkNodeModules(dir, 'stamp-1');
    assert.ok(result.parked, `重试后应当成功: ${result.note}`);
    assert.equal(calls, 2, '第一次失败后应当重试');
    assert.equal(markerOf(dir), null);
  } finally {
    (fs as { renameSync: typeof fs.renameSync }).renameSync = realRenameSync;
  }
});

test('清理: onlyStamps 只删本次的容器与 discarded，别的一次升级的残留不动', async () => {
  const dir = tempDir();
  seed(dir, '本次依赖');
  assert.ok(parkNodeModules(dir, 'mine').parked);
  seed(dir, '别一次依赖');
  assert.ok(parkNodeModules(dir, 'other').parked);
  const foreignDiscarded = path.join(dir, '.tmp-pibot-discarded-other');
  fs.mkdirSync(foreignDiscarded, { recursive: true });

  const swept = await cleanupParkedNodeModules(dir, { onlyStamps: ['mine'] });
  assert.deepEqual(swept.removed, [path.join(dir, `${PARKED_DIR_PREFIX}mine`)]);
  assert.deepEqual(listParkedDirs(dir), [path.join(dir, `${PARKED_DIR_PREFIX}other`)]);
  assert.equal(fs.existsSync(foreignDiscarded), true, '别的一次升级留下的 discarded 可能正等人手工换回');
});

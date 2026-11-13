/**
 * 测试进程退出时删掉它自己 `mkdtemp` 出来的临时目录（`npm test` 用 `--import` 在每个测试文件的子进程里先载入）。
 *
 * 为什么不逐个文件补 `after()`：一次全量跑以前会在 `/tmp` 留下 50 多个目录（约 50 MB），来源分散在几十个文件里，
 * 还有一部分是被测代码自己建的；逐个补总有漏的，下一个新文件又会忘。这里在进程一级兜底：
 *
 * - 只记 `fs.mkdtempSync` / `fs.mkdtemp` / `fs.promises.mkdtemp` 的返回值，且只记落在系统临时目录下的那些；
 *   别的路径（仓库里、数据目录里）一律不碰。
 * - 进程 `exit` 时同步 `rm -rf`，删不掉就算了（不能让清理把测试结果搞红）。
 * - 文件里已有的 `after()` 清理照旧，先删的先删，这里 `force: true` 不在乎目录已经没了。
 * - 被测试 `spawn` 出去的子进程不经过这里：它们的目录要建在父进程的临时目录里（见 dialog-race-child.mts 的
 *   `PI_BOT_RACE_SCRATCH`），跟着一起删。
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

function safeRealpath(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

const roots = [...new Set([path.resolve(os.tmpdir()), safeRealpath(os.tmpdir())])];
const created = new Set<string>();

function track(dir: string): void {
  const resolved = path.resolve(dir);
  if (roots.some((root) => resolved.startsWith(root + path.sep))) created.add(resolved);
}

const originalSync = fs.mkdtempSync;
const originalCallback = fs.mkdtemp;
const originalPromise = fs.promises.mkdtemp;

fs.mkdtempSync = function mkdtempSync(...args: Parameters<typeof originalSync>) {
  const dir = originalSync.apply(fs, args);
  if (typeof dir === 'string') track(dir);
  return dir;
} as typeof fs.mkdtempSync;

fs.mkdtemp = function mkdtemp(prefix: string, ...rest: unknown[]) {
  const callback = rest.pop() as (error: NodeJS.ErrnoException | null, dir: string) => void;
  (originalCallback as (...args: unknown[]) => void).call(fs, prefix, ...rest, (error: NodeJS.ErrnoException | null, dir: string) => {
    if (!error && typeof dir === 'string') track(dir);
    callback(error, dir);
  });
} as typeof fs.mkdtemp;

fs.promises.mkdtemp = async function mkdtemp(...args: Parameters<typeof originalPromise>) {
  const dir = await originalPromise.apply(fs.promises, args);
  if (typeof dir === 'string') track(dir);
  return dir;
} as typeof fs.promises.mkdtemp;

// `import { mkdtempSync } from 'node:fs'` 拿的是 ESM 具名导出，要同步一次才看得到上面换掉的函数。
syncBuiltinESMExports();

process.on('exit', () => {
  for (const dir of created) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响测试结果
    }
  }
});

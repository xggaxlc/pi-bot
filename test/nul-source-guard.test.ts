/**
 * 源码里一个真实 NUL 字节（0x00）就会让 git 把整个文件当二进制：
 * `git diff --stat` 变成 `Bin 5141 -> 8797 bytes`（0 insertions / 0 deletions），ripgrep 默认跳过整个文件
 * （`binary file matches`），任何 code review 都看不见它 —— 改动就这么静默地进了仓库。
 *
 * 这不是假设：#611 把 `inflightKey` 里的 `\u0000`（6 个可读字符）写成了两个真实 0x00，整个
 * `web/src/lib/subagentsFetch.ts` 在 diff 里消失，直到有人专门去查才被发现。
 *
 * 语义上两者完全等价（模板字符串里都产生一个 NUL），所以唯一的区别就是**能不能被 review 到**：
 * 一律写转义。这条守卫扫描 `.ts` / `.tsx`，命中即失败并指出文件。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..');

/** Source roots we own. `node_modules`, build output and fixtures are not source. */
const ROOTS = ['src', 'web/src', 'test', 'scripts'];
const EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'public', '.git', 'coverage']);

function* sourceFiles(dir: string): Generator<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // A root that does not exist in this checkout is not a failure.
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* sourceFiles(full);
      continue;
    }
    if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name))) yield full;
  }
}

test('no source file carries a raw NUL byte (git would call the whole file binary)', () => {
  const offenders: string[] = [];
  for (const root of ROOTS) {
    for (const file of sourceFiles(path.join(repoRoot, root))) {
      const bytes = fs.readFileSync(file);
      const at = bytes.indexOf(0);
      if (at === -1) continue;
      offenders.push(`${path.relative(repoRoot, file)} (first NUL at byte ${at})`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    'write `\\u0000` instead of a literal 0x00: the string is identical but the file stays reviewable',
  );
});

test('the scan really looks at source files (a guard that scans nothing proves nothing)', () => {
  // The exact file #611 broke must be inside the scan, or this guard would have missed the real incident.
  const scanned = [...sourceFiles(path.join(repoRoot, 'web/src'))].map((file) => path.relative(repoRoot, file));
  assert.ok(scanned.includes(path.join('web/src', 'lib', 'subagentsFetch.ts')), 'the file #611 turned binary is scanned');
  assert.ok(scanned.length > 100, `expected a real source tree, scanned ${scanned.length} files`);
});

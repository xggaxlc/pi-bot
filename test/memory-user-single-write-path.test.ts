/**
 * `USER.md`（user 作用域）只有一个写入口：`PUT /api/memory/user` → `MemoryStore.replaceAll`。
 *
 * 事故（issue #655）：`GET/PUT /api/user-profile` 走 `DomainStore.writeUserProfile` →
 * `writeTextAtomic(PATHS.user)` + `notify('settings')`，把整条记忆流水线绕开了 —— 不进 `memory_docs`
 * 的 FTS 索引、不写 `memory_events` 审计、不能 `undo`、不扫密钥、不查长度上限。而前端一次都没调过它，
 * 所以它只是个「写完谁都不知道」的后门。修法是删掉这条 API，而不是给它补索引。
 *
 * 剥注释后扫源码（注释里提到这些名字不算调用），写法与 `test/memory-write-notices.test.ts` 的源码级守卫
 * 同一套；文件遍历抄 `test/nul-source-guard.test.ts` 的 `sourceFiles`。四条断言：
 *
 * 1. 路由层（`src/routes/**`）不出现 `PATHS.user` —— 路由不许自己摸 `USER.md` 的路径；
 * 2. `src/**` 里 `PATHS.user` 只出现在已知的三个文件（正文写盘只有 `MemoryStore`，外加一次性 seed 与只读导出）；
 * 3. 对它一个写调用都没有，`ensureFile` 只在 `ensureSeeded` 里出现一次；
 * 4. 路由表里没有 `/api/user-profile`，而唯一写入口 `PUT /api/memory/:scope` 还在（正向对照）。
 *
 * 负对照（实测过）：在 `src/routes/settings.ts` 里加回
 * `app.put('/api/user-profile', (c) => { writeTextAtomic(PATHS.user, ''); return c.json({ ok: true }); });`
 * 第 1、2、3、4 条同时变红；把那几行删掉立刻恢复全绿。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'public', '.git', 'coverage']);

/** `src/**` 下的全部源码文件（与 `test/nul-source-guard.test.ts` 同一个 walker）。 */
function* sourceFiles(dir: string): Generator<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* sourceFiles(full);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.ts')) yield full;
  }
}

/** 注释整块挖掉：注释里提到 `PATHS.user` 不是调用（与 `test/memory-write-notices.test.ts` 同一套）。 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const sources = [...sourceFiles(path.join(repoRoot, 'src'))].map((file) => ({
  file: path.relative(repoRoot, file).split(path.sep).join('/'),
  code: stripComments(fs.readFileSync(file, 'utf8')),
}));

/** 允许出现 `PATHS.user` 的文件：谁、为什么。新增一个都要在这里显形。 */
const USER_PATH_OWNERS: ReadonlyMap<string, string> = new Map([
  ['src/memory/store.ts', 'fileFor() / snapshot() / reindex()：记忆正文唯一的读写入口'],
  ['src/domain/store/domain-store.ts', 'ensureSeeded()：首次运行建一个空 USER.md，不是写入路径'],
  ['src/runtime/bot-export.ts', '导出 Bot 时读 USER.md 的内容，只读'],
]);

/** 会改文件的调用：作用在 `PATHS.user` 上就等于又开了一条绕过 `MemoryStore` 的写路径。 */
const WRITE_CALL = /\b(?:writeTextAtomic|writeJson|writeFileSync|writeFile|appendFileSync|appendFile|outputFile|copyFileSync|rmSync|unlinkSync)\(\s*PATHS\.user\b/;
const SEED_CALL = /\bensureFile\(\s*PATHS\.user\b/;
const API_ROUTE = /['"`]\/api\/user-profile['"`]/;

test('扫描确实在扫源码（扫不到东西的守卫什么都没证明）', () => {
  const files = sources.map((entry) => entry.file);
  assert.ok(files.length > 100, `expected a real source tree, scanned ${files.length} files`);
  assert.ok(files.includes('src/memory/store.ts'), 'MemoryStore 必须在扫描范围内');
  assert.ok(files.includes('src/routes/memory.ts'), '记忆路由必须在扫描范围内');
  assert.ok(files.includes('src/routes/settings.ts'), '设置路由必须在扫描范围内');
});

test('路由层不碰 PATHS.user：UI 改 USER.md 只能经 MemoryStore', () => {
  const offenders = sources
    .filter((entry) => entry.file.startsWith('src/routes/'))
    .filter((entry) => entry.code.includes('PATHS.user'))
    .map((entry) => entry.file);
  assert.deepEqual(
    offenders,
    [],
    '路由里写 USER.md 会绕过 FTS 索引 / 审计 / undo / 密钥扫描 / 容量上限（issue #655）',
  );
});

test('PATHS.user 只出现在三个已知文件里', () => {
  const found = sources
    .filter((entry) => entry.code.includes('PATHS.user'))
    .map((entry) => entry.file)
    .sort();
  assert.deepEqual(found, [...USER_PATH_OWNERS.keys()].sort(), '新出现的文件要么改成走 MemoryStore，要么在 USER_PATH_OWNERS 里写明理由');
});

test('对 PATHS.user 一个写调用都没有；seed 只在 ensureSeeded 里', () => {
  const writes = sources.filter((entry) => WRITE_CALL.test(entry.code)).map((entry) => entry.file);
  assert.deepEqual(writes, [], '写 USER.md 必须经 MemoryStore（它自己写索引、写审计并发布通知）');

  const seeds = sources.filter((entry) => SEED_CALL.test(entry.code)).map((entry) => entry.file);
  assert.deepEqual(seeds, ['src/domain/store/domain-store.ts'], 'seed 只在 ensureSeeded 里跑一次，不在任何写路径上');
});

test('路由表里没有 /api/user-profile，唯一写入口 PUT /api/memory/:scope 还在', () => {
  const offenders = sources.filter((entry) => API_ROUTE.test(entry.code)).map((entry) => entry.file);
  assert.deepEqual(offenders, [], '`/api/user-profile` 是 #655 的根因：它绕开了整条记忆流水线');

  const memoryRoutes = sources.find((entry) => entry.file === 'src/routes/memory.ts');
  assert.ok(memoryRoutes, 'src/routes/memory.ts 必须在扫描范围内');
  assert.ok(
    (memoryRoutes as { code: string }).code.includes("app.put('/api/memory/:scope'"),
    '唯一写入口 `PUT /api/memory/:scope` 不见了（正向对照：删掉老路由不等于把写路径一起删掉）',
  );
});

import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * `web/scripts/build-public.mjs`（Y-3）：**构建到临时目录，成功了再原子替换 `public/`**。
 *
 * 为什么这件事非做不可：`public/` 是按请求从磁盘读的（`src/server.ts` 的 `serveStatic({ root: './public' })`），
 * 而 vite 的 `emptyOutDir` 是**先清空再写**。编译一旦被打断（断电、被杀、OOM、Ctrl-C），正在跑旧代码的服务就
 * 已经没有前端了——用户打开界面是白屏。`public/` 在 `.gitignore` 里，脏树闸门也抓不到。
 *
 * 这里的测试跑**真脚本**：造一个假的仓库（`<tmp>/web/scripts/build-public.mjs` + 三个桩
 * `node_modules/.bin/{tsc,vite}` + 桩 `precompress.mjs`），让桩 `vite` 按剧本写产物或中途死掉，然后看
 * `public/` 变成了什么。这样「进程被杀」这件事是被真的模拟出来的（桩进程自己 `process.exit` / 自己 kill 自己），
 * 而不是在测试里假设一个分支。
 */

const REAL_SCRIPT = fileURLToPath(new URL('../web/scripts/build-public.mjs', import.meta.url));
const REAL_BIN_HELPER = fileURLToPath(new URL('../web/scripts/run-web-bin.mjs', import.meta.url));

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface FakeRepo {
  root: string;
  web: string;
  publicDir: string;
}

/** 桩 `vite` 的剧本。`mode` 决定它写出什么、以及最后怎么退出。 */
type ViteMode =
  /** 正常：写出一份完整产物（assets/app.js + index.html）。 */
  | 'ok'
  /** 写一半就失败退出（模拟编译报错）。 */
  | 'fail-after-partial'
  /** 写一半就把自己 kill -9（模拟断电 / 被强杀）。 */
  | 'killed-after-partial'
  /** 什么都不写就成功退出（模拟产物不完整）。 */
  | 'empty';

function viteStub(mode: ViteMode): string {
  // 桩必须是 ESM：`web/package.json` 是 `"type": "module"`，而桩要落在 `web/` 下（真脚本用相对路径找
  // `node_modules/.bin/`）。用 `require` 会直接 `ReferenceError`，那种失败与被测行为无关。
  return `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const outIndex = args.indexOf('--outDir');
const outDir = outIndex === -1 ? null : args[outIndex + 1];
if (!outDir) { console.error('stub vite: 没有 --outDir'); process.exit(2); }
const mode = ${JSON.stringify(mode)};
const write = (name, body) => {
  fs.mkdirSync(path.join(outDir, path.dirname(name)), { recursive: true });
  fs.writeFileSync(path.join(outDir, name), body);
};
if (mode === 'ok') {
  write('assets/app.js', 'console.log("new app");\\n');
  write('assets/app.css', '.new{color:#000}\\n');
  write('index.html', '<html>new</html>\\n');
  process.exit(0);
}
if (mode === 'empty') { process.exit(0); }
// 两个 partial 模式：先写一半（真实 vite 就是这样把 public/ 弄坏的）
write('assets/half.js', 'console.log("half");\\n');
write('index.html', '<html>half</html>\\n');
if (mode === 'fail-after-partial') { console.error('error during build: 编译失败'); process.exit(1); }
process.kill(process.pid, 'SIGKILL');
`;
}

/** 桩 `precompress.mjs`：给每个 assets/*.js|css 与 index.html 写一个空的 .gz/.br（真的脚本会校验）。 */
function precompressStub(): string {
  return `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const outDir = process.argv[2];
if (!outDir) { console.error('stub precompress: 没有 outDir'); process.exit(2); }
const targets = [];
const assets = path.join(outDir, 'assets');
if (fs.existsSync(assets)) {
  for (const name of fs.readdirSync(assets)) {
    if (/\\.(?:js|css)$/.test(name)) targets.push(path.join(assets, name));
  }
}
const index = path.join(outDir, 'index.html');
if (fs.existsSync(index)) targets.push(index);
for (const file of targets) {
  for (const suffix of ['.gz', '.br']) fs.writeFileSync(file + suffix, 'stub');
}
process.exit(0);
`;
}

function makeFakeRepo(options: { mode?: ViteMode; existingPublic?: Record<string, string>; publicSymlink?: boolean } = {}): FakeRepo {
  const root = tempDir('pi-bot-public-');
  const web = path.join(root, 'web');
  fs.mkdirSync(path.join(web, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(web, 'node_modules', '.bin'), { recursive: true });
  // 真脚本与共用工具解析器原样拷进去：测的就是它们。
  fs.copyFileSync(REAL_SCRIPT, path.join(web, 'scripts', 'build-public.mjs'));
  fs.copyFileSync(REAL_BIN_HELPER, path.join(web, 'scripts', 'run-web-bin.mjs'));
  fs.writeFileSync(path.join(web, 'scripts', 'precompress.mjs'), precompressStub(), { mode: 0o755 });
  fs.writeFileSync(path.join(web, 'node_modules', '.bin', 'vite'), viteStub(options.mode ?? 'ok'), { mode: 0o755 });
  fs.writeFileSync(
    path.join(web, 'node_modules', '.bin', 'tsc'),
    '#!/usr/bin/env node\nprocess.exit(0);\n',
    { mode: 0o755 },
  );

  const publicDir = path.join(root, 'public');
  const entries = options.existingPublic ?? { 'index.html': '<html>old</html>\n', 'assets/old.js': 'old\n' };
  if (options.publicSymlink) {
    const realTarget = path.join(root, 'built-elsewhere');
    fs.mkdirSync(realTarget, { recursive: true });
    for (const [name, body] of Object.entries(entries)) {
      fs.mkdirSync(path.dirname(path.join(realTarget, name)), { recursive: true });
      fs.writeFileSync(path.join(realTarget, name), body, 'utf8');
    }
    fs.symlinkSync(realTarget, publicDir);
    return { root, web: path.join(web, 'scripts', 'build-public.mjs'), publicDir };
  }
  for (const [name, body] of Object.entries(entries)) {
    fs.mkdirSync(path.dirname(path.join(publicDir, name)), { recursive: true });
    fs.writeFileSync(path.join(publicDir, name), body, 'utf8');
  }
  return { root, web: path.join(web, 'scripts', 'build-public.mjs'), publicDir };
}

function runBuild(script: string, ...flags: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = child_process.spawnSync(process.execPath, [script, ...flags], { encoding: 'utf8' });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/** 整个目录的内容快照（路径 → 内容），用来断言「一个字节都没动」。 */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full);
      if (entry.isDirectory()) walk(full);
      else out[rel] = fs.readFileSync(full, 'utf8');
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

function leftovers(root: string): string[] {
  return fs.readdirSync(root).filter((name) => name.startsWith('.tmp-pibot-public-'));
}

// ---------------------------------------------------------------- 成功路径

test('Y-3: 构建成功后 public/ 换成新产物，旧 assets 整体消失（不是叠在一起）', () => {
  const repo = makeFakeRepo();
  const res = runBuild(repo.web);
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
  const after_ = snapshot(repo.publicDir);
  assert.equal(after_['index.html'], '<html>new</html>\n');
  assert.equal(after_['assets/app.js'], 'console.log("new app");\n');
  assert.equal(after_['assets/app.js.gz'], 'stub', '预压缩件要一起进 public');
  assert.equal(after_['assets/old.js'], undefined, '上一版的 chunk 必须整体换掉，否则 index.html 与目录内容会不一致');
  assert.deepEqual(leftovers(repo.root), [], '临时目录与回收目录都不该留下（`.tmp-*` 虽然被 gitignore，也没必要留垃圾）');
});

test('Y-3: public/ 里不属于构建产物的文件会被保留（不整体覆盖）', () => {
  const repo = makeFakeRepo({
    existingPublic: {
      'index.html': '<html>old</html>\n',
      'assets/old.js': 'old\n',
      // 运维手工放的：不是构建产物，不能因为一次构建就消失。
      'ops-note.txt': '这是运维放的文件\n',
      'uploads/mine.txt': '手工放的上传件\n',
    },
  });
  const res = runBuild(repo.web);
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
  const after_ = snapshot(repo.publicDir);
  assert.equal(after_['ops-note.txt'], '这是运维放的文件\n', '非构建产物必须原样保留');
  assert.equal(after_['uploads/mine.txt'], '手工放的上传件\n');
  assert.equal(after_['index.html'], '<html>new</html>\n');
  assert.equal(after_['assets/old.js'], undefined);
});

test('Y-3: public/ 是符号链接时替换链接的目标，链接本身还在（不破坏手工搭的部署）', () => {
  const repo = makeFakeRepo({ publicSymlink: true });
  const link = path.join(repo.root, 'public');
  assert.ok(fs.lstatSync(link).isSymbolicLink(), '夹具自检：public 要是符号链接');
  const target = fs.realpathSync(link);
  const res = runBuild(repo.web);
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), '构建之后 public 仍然要是指向同一处的符号链接');
  assert.equal(fs.realpathSync(link), target, '链接目标不能被换掉');
  assert.equal(fs.readFileSync(path.join(target, 'index.html'), 'utf8'), '<html>new</html>\n');
});

// ---------------------------------------------------------------- 断电 / 失败：public/ 一个字节都不能动

test('Y-3: 编译失败时 public/ 保持上一份完整产物（旧服务还能正常出界面）', () => {
  const repo = makeFakeRepo({ mode: 'fail-after-partial' });
  const before = snapshot(repo.publicDir);
  const res = runBuild(repo.web);
  assert.notEqual(res.status, 0, '构建失败必须非零退出');
  assert.deepEqual(snapshot(repo.publicDir), before, '失败时 public/ 必须与构建前逐字节一致（这是这条修复的全部意义）');
  assert.deepEqual(leftovers(repo.root), [], '失败时临时目录要清掉，重试时不会堆垃圾');
});

test('Y-3: 构建进程被 SIGKILL（模拟断电）时 public/ 仍是上一份完整产物', () => {
  const repo = makeFakeRepo({ mode: 'killed-after-partial' });
  const before = snapshot(repo.publicDir);
  const res = runBuild(repo.web);
  assert.notEqual(res.status, 0, '被 kill 的构建不能算成功');
  assert.deepEqual(
    snapshot(repo.publicDir),
    before,
    '进程在写产物的中途死掉时，public/ 必须还是上一份——否则正在跑的旧服务立刻白屏',
  );
  // 断电时临时目录会留下（脚本没机会清）：它必须被 .gitignore 忽略的 `.tmp-*` 前缀命名，
  // 否则下一次升级会被「工作树不干净」拒掉。
  for (const name of leftovers(repo.root)) {
    assert.match(name, /^\.tmp-/, `残留的临时目录必须叫 .tmp-*（已被 .gitignore 忽略）：${name}`);
  }
});

test('Y-3: 构建“成功”但产物不完整（没有 index.html）时拒绝替换', () => {
  const repo = makeFakeRepo({ mode: 'empty' });
  const before = snapshot(repo.publicDir);
  const res = runBuild(repo.web);
  assert.notEqual(res.status, 0, '产物不完整必须失败');
  assert.match(`${res.stdout}${res.stderr}`, /index\.html/);
  assert.deepEqual(snapshot(repo.publicDir), before, '不完整的产物绝不能替换上去');
});

// ---------------------------------------------------------------- 接线

test('Y-3: npm run build:web 走 build-public.mjs（不再让 vite 直接清空 public/）', () => {
  const pkg = JSON.parse(
    fs.readFileSync(fileURLToPath(new URL('../web/package.json', import.meta.url)), 'utf8'),
  ) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts.build, 'node scripts/build-public.mjs');
  const source = fs.readFileSync(REAL_SCRIPT, 'utf8');
  // 关键顺序：先构建到临时目录，最后才碰 public/。
  const staging = source.indexOf('mkdtempSync');
  const vite = source.indexOf("'--outDir'");
  const swap = source.indexOf('function swap(');
  assert.ok(staging >= 0 && vite > staging && swap > vite, '顺序必须是：建临时目录 → vite --outDir 临时目录 → 替换 public');
  assert.match(source, /renameSync/, '替换必须是 rename（原子），不能是 rm + 拷贝');
  assert.doesNotMatch(source, /rmSync\(publicDir/, '不许先删 public/ 再写：那正是断电白屏的成因');
});

test('Windows 跨平台解析：优先直接用 Node 跑 typescript/vite JS 入口，绕开 .bin POSIX shell 脚本', async () => {
  const { resolveWebBin } = (await import(REAL_BIN_HELPER)) as {
    resolveWebBin: (
      webDir: string,
      command: string,
      args: string[],
      platform?: NodeJS.Platform,
    ) => { executable: string; args: string[]; shell: boolean } | null;
  };
  const root = tempDir('pi-bot-win-bin-');
  const web = path.join(root, 'web');
  fs.mkdirSync(path.join(web, 'node_modules', '.bin'), { recursive: true });
  fs.mkdirSync(path.join(web, 'node_modules', 'typescript', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(web, 'node_modules', 'vite', 'bin'), { recursive: true });
  const tscEntry = path.join(web, 'node_modules', 'typescript', 'bin', 'tsc');
  const viteEntry = path.join(web, 'node_modules', 'vite', 'bin', 'vite.js');
  fs.writeFileSync(tscEntry, '#!/usr/bin/env node\n', 'utf8');
  fs.writeFileSync(viteEntry, '#!/usr/bin/env node\n', 'utf8');
  // 模拟 Windows npm ci 生成的同目录 POSIX sh 包装与 .cmd 包装
  fs.writeFileSync(path.join(web, 'node_modules', '.bin', 'tsc'), '#!/bin/sh\nexit 1\n', 'utf8');
  fs.writeFileSync(path.join(web, 'node_modules', '.bin', 'tsc.cmd'), '@ECHO off\r\n"%~dp0\\..\\typescript\\bin\\tsc" %*\r\n', 'utf8');

  const tscWin = resolveWebBin(web, 'tsc', ['--noEmit'], 'win32');
  assert.deepEqual(tscWin, { executable: process.execPath, args: [tscEntry, '--noEmit'], shell: false });

  const viteWin = resolveWebBin(web, 'vite', ['build', '--outDir', 'out'], 'win32');
  assert.deepEqual(viteWin, { executable: process.execPath, args: [viteEntry, 'build', '--outDir', 'out'], shell: false });

  // 没有 package JS 入口但有 .bin/<cmd>.cmd 指向另一个 JS 时也能抽出路径，绕开 cmd.exe
  const customRoot = tempDir('pi-bot-win-cmd-');
  const customWeb = path.join(customRoot, 'web');
  fs.mkdirSync(path.join(customWeb, 'node_modules', '.bin'), { recursive: true });
  fs.mkdirSync(path.join(customWeb, 'node_modules', 'custom-pkg', 'bin'), { recursive: true });
  const customEntry = path.join(customWeb, 'node_modules', 'custom-pkg', 'bin', 'tool.mjs');
  fs.writeFileSync(customEntry, 'console.log("ok");\n', 'utf8');
  fs.writeFileSync(
    path.join(customWeb, 'node_modules', '.bin', 'custom-tool.cmd'),
    '@ECHO off\r\n"%dp0%\\node_modules\\custom-pkg\\bin\\tool.mjs" %*\r\n',
    'utf8',
  );
  // %dp0% 场景验证 %~dp0 常见写法
  fs.writeFileSync(
    path.join(customWeb, 'node_modules', '.bin', 'rel-tool.cmd'),
    '@ECHO off\r\n"%~dp0\\..\\custom-pkg\\bin\\tool.mjs" %*\r\n',
    'utf8',
  );
  assert.deepEqual(resolveWebBin(customWeb, 'rel-tool', ['--flag'], 'win32'), {
    executable: process.execPath,
    args: [customEntry, '--flag'],
    shell: false,
  });
});

test('缺构建工具失败时也要清掉临时 staging 目录，成功替换的 public/ 权限非 0700', () => {
  const repo = makeFakeRepo();
  fs.rmSync(path.join(path.dirname(path.dirname(repo.web)), 'node_modules', '.bin', 'vite'));
  const failRes = runBuild(repo.web);
  assert.notEqual(failRes.status, 0);
  assert.deepEqual(leftovers(repo.root), [], '找不到工具退出时不能留下 .tmp-pibot-public-*');

  const okRepo = makeFakeRepo();
  const okRes = runBuild(okRepo.web);
  assert.equal(okRes.status, 0, `${okRes.stdout}${okRes.stderr}`);
  if (process.platform !== 'win32') {
    const mode = fs.statSync(okRepo.publicDir).mode & 0o777;
    assert.equal(mode & 0o055, 0o055, `public/ 目录不应停在 0700：实际 ${mode.toString(8)}`);
  }
});

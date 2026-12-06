#!/usr/bin/env node
/**
 * `npm run build:web` 的实现：**先把前端构建到一个临时目录，成功了再原子替换 `public/`**。
 *
 * 为什么必须这样：`public/` 是按请求从磁盘读的（`src/server.ts` 的 `serveStatic({ root: './public' })`），
 * 而 vite 的 `emptyOutDir: true` 是**先清空再写**。所以编译一旦被打断（断电、进程被杀、OOM、Ctrl-C），
 * 正在跑旧代码的服务就已经没有前端了 —— 用户打开界面是白屏，而 `public/` 在 `.gitignore` 里，脏树闸门
 * 也抓不到。下次升级会重编译（build 步骤不会跳过），但白屏要持续到那时候。
 *
 * 换成「构建到临时目录 → 原子替换」之后，中断只会留下一个临时目录（下次构建顺手清掉），`public/` 一直是
 * 上一份完整产物，旧服务从头到尾有界面可用。
 *
 * 替换是两步 rename（POSIX 不允许 rename 覆盖非空目录）：`public` → 回收目录，临时目录 → `public`。
 * 两个 syscall 之间有一个极短的窗口（微秒级）目录不存在，这是这条路能给出的最小窗口；想彻底消除需要让
 * 服务读符号链接，改动面远大于收益。
 *
 * **不整体覆盖**：`public/` 里可能有构建产物之外的东西（运维手工放的、旧流程留下的）。替换后会把回收目录
 * 里「不属于构建产物命名空间、新产物里又没有」的顶层条目搬回来。构建产物命名空间 = `assets/`、`index.html`
 * 及其预压缩件、`.vite/` —— 这几个必须整体换掉，留着旧文件就会出现「index.html 指向的 chunk 与目录里的
 * 内容不一致」。
 *
 * 用法：
 *   node scripts/build-public.mjs            # 类型检查 → vite build（临时目录）→ 预压缩 → 原子替换
 *   node scripts/build-public.mjs --keep     # 替换后保留回收目录（排查用；默认删掉）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWebBin } from './run-web-bin.mjs';

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.dirname(WEB_DIR);

/** 构建产物命名空间：这些条目必须整体换掉，不做「保留旧文件」。 */
const BUILD_ENTRIES = new Set(['assets', 'index.html', 'index.html.gz', 'index.html.br', '.vite']);

const keepOld = process.argv.includes('--keep');

function log(message) {
  console.log(`build:web: ${message}`);
}

function fail(message) {
  console.error(`build:web: ✗ ${message}`);
  process.exit(1);
}

/**
 * 这次要替换的目录。
 *
 * `public` 可能是符号链接（`scripts/release.sh` 处理过这种手工搭的部署：live worktree 的 `public` 指向主仓的
 * 构建产物）。那就替换链接的**目标目录**，让链接继续有效，而不是把链接本身换成一个真实目录——否则下一次
 * 发版脚本会以为这是普通目录，去 copy 一份副本。
 */
function resolveTarget() {
  const candidate = path.join(REPO_ROOT, 'public');
  let stat;
  try {
    stat = fs.lstatSync(candidate);
  } catch {
    return { dir: candidate, isLink: false };
  }
  if (stat.isSymbolicLink()) {
    try {
      return { dir: fs.realpathSync(candidate), isLink: true };
    } catch {
      fail(`${candidate} 是指向不存在位置的符号链接，先修好它再构建`);
    }
  }
  return { dir: candidate, isLink: false };
}

const { dir: publicDir, isLink } = resolveTarget();
// 临时目录建在 public 的**同级**：rename 不能跨文件系统，同级一定在同一块盘上。
const parent = path.dirname(publicDir);
if (!fs.existsSync(parent)) fail(`父目录不存在：${parent}`);

const staging = fs.mkdtempSync(path.join(parent, '.tmp-pibot-public-'));
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const retired = path.join(parent, `.tmp-pibot-public-old-${stamp}`);

/** 构建失败 / 中途出错时把临时目录清掉：public 一个字节都没动，重试即可。 */
function cleanupStaging() {
  try {
    fs.rmSync(staging, { recursive: true, force: true });
  } catch {
    // best effort：删不掉只是留个 `.tmp-*`（已被 .gitignore 忽略），不影响下一次构建。
  }
}

// 产物自检或构建失败时：public/ 一个字节都没动，**必须走 failAndCleanup()** 清掉临时目录再退出。
function failAndCleanup(message) {
  cleanupStaging();
  fail(message);
}

/** 跑一步，失败即退出。`command` 是 `web/node_modules` 里的 CLI（如 `tsc` / `vite`）或 `'node'`。 */
function runStep(step, command, args, cwd = WEB_DIR) {
  log(`▶ ${step}`);
  const result = runWebBin(WEB_DIR, command, args, { cwd });
  if (!result) {
    failAndCleanup(`${step}：找不到 ${command}，先在 web/ 里跑 npm ci`);
  }
  if (result.error) failAndCleanup(`${step}：无法启动（${result.error.message}）`);
  if (result.status !== 0) failAndCleanup(`${step} 失败（退出码 ${result.status}）`);
}

process.on('SIGINT', () => {
  cleanupStaging();
  process.exit(130);
});
process.on('SIGTERM', () => {
  cleanupStaging();
  process.exit(143);
});

log(`临时输出目录：${staging}${isLink ? `（public 是符号链接 → ${publicDir}）` : ''}`);

// 1. 类型检查（`tsc` 只做检查：web/tsconfig.json 是 noEmit）
runStep('web 类型检查（tsc）', 'tsc', []);
// 2. 构建到临时目录。显式给 --emptyOutDir：outDir 在项目根之外时，vite 不认配置文件里的默认值。
runStep('构建（vite build → 临时目录）', 'vite', ['build', '--outDir', staging, '--emptyOutDir']);
// 3. 预压缩 + 校验（缺一个 .gz/.br 就让构建失败：serveStatic 找不到压缩件是**静默回退**的）
runStep('预压缩 + 校验（precompress.mjs）', 'node', [path.join('scripts', 'precompress.mjs'), staging]);

if (!fs.existsSync(path.join(staging, 'index.html'))) failAndCleanup('构建完成后临时目录里没有 index.html');
const assetsDir = path.join(staging, 'assets');
if (!fs.existsSync(assetsDir)) failAndCleanup('构建完成后临时目录里没有 assets/');
if (!fs.readdirSync(assetsDir).some((name) => /\.(?:js|css)$/.test(name))) {
  failAndCleanup('构建完成后 assets/ 里没有 js/css —— 不像一份完整的 vite 产物');
}

/**
 * 把替换时没被新产物覆盖、又不在构建产物命名空间里的顶层条目搬回来。
 *
 * 回滚失败也只会少搬几个文件（它们是「额外文件」，不是产物），所以每一步都 best-effort。
 */
function carryOverExtraEntries() {
  if (!fs.existsSync(retired)) return;
  let entries;
  try {
    entries = fs.readdirSync(retired, { withFileTypes: true });
  } catch {
    return;
  }
  const carried = [];
  for (const entry of entries) {
    if (BUILD_ENTRIES.has(entry.name)) continue;
    const from = path.join(retired, entry.name);
    const to = path.join(publicDir, entry.name);
    if (fs.existsSync(to)) continue;
    try {
      fs.renameSync(from, to);
      carried.push(entry.name);
    } catch {
      // 搬不动就留在回收目录里（`--keep` 之外会被删掉）；报告里不放大这事，它只影响额外文件。
    }
  }
  if (carried.length > 0) log(`保留了 public/ 里原有的 ${carried.length} 个非构建产物条目：${carried.join('、')}`);
}

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_WAIT = new Int32Array(new SharedArrayBuffer(4));

function renameWithRetry(from, to) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : undefined;
      if (attempt === 7 || !RETRYABLE_RENAME_CODES.has(code)) throw error;
      Atomics.wait(SLEEP_WAIT, 0, 0, 50);
    }
  }
}

/** 原子替换：public → 回收目录，临时目录 → public。第二步失败就把第一步退回去。 */
function swap() {
  // mkdtempSync 建出的目录是 0700；换作 public/ 前放开成常规 0755，避免同机独立反代用户读不到静态资源。
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(staging, 0o755);
    } catch {
      // best effort
    }
  }
  const hadPublic = fs.existsSync(publicDir);
  if (hadPublic) {
    try {
      renameWithRetry(publicDir, retired);
    } catch (error) {
      failAndCleanup(`旧产物改名失败（${error instanceof Error ? error.message : String(error)}）：public/ 原样未动`);
    }
  }
  try {
    renameWithRetry(staging, publicDir);
  } catch (error) {
    if (hadPublic) {
      try {
        renameWithRetry(retired, publicDir);
      } catch {
        fail(
          `新产物改名失败，且旧产物没能换回来：旧的在 ${retired}，新的在 ${staging}。` +
            '手工把它改回 public/ 即可（服务此刻可能没有前端）',
        );
      }
    }
    failAndCleanup(`新产物改名失败（${error instanceof Error ? error.message : String(error)}）：public/ 已换回旧产物`);
  }
}

swap();
carryOverExtraEntries();

if (keepOld) {
  log(`回收目录保留在 ${retired}`);
} else {
  try {
    fs.rmSync(retired, { recursive: true, force: true });
  } catch {
    // 删不掉只是留一个 `.tmp-*` 目录（已被 .gitignore 忽略）：下次构建会建新的，不影响服务。
  }
}

log(`✅ 已原子替换 ${publicDir}（旧产物${keepOld ? `在 ${retired}` : '已清理'}）`);

#!/usr/bin/env node
/**
 * `npm run check:web` 的实现（W-b）：前端类型检查 + 构建验证 + 预压缩校验 + 体积预算，
 * **每次用唯一的临时 outDir**，跑完清理。
 *
 * 为什么不再把这一串写在 `package.json` 里：原来是一个 `rm -rf /tmp/pi-bot-web-check && … && …` 的单行，
 * 路径是**全局单例**——同一台机器上两个任务（两个 worktree / 两个 Bot）同时跑 `check:web` 时，后启动的那个
 * 会把前一个的产物删掉：轻则构建中途 ENOENT，重则前一个进程正拿着半截产物去跑 precompress 校验，或者
 * QA 一边验收一边被清空（实测发生过：QA 的实例静态资源在验收途中被别的 gate 清掉，响应半截）。
 *
 * 现在：`fs.mkdtempSync` 每次拿一个唯一目录（`/tmp/pi-bot-web-check-XXXXXX`），并发跑互不干扰；
 * **成功删掉，失败保留**并把路径打出来（排查要产物），`--keep` 可以强制保留成功的产物。
 *
 * 步骤与顺序（任一步失败立即以非零码退出）：
 *   1. `tsc --noEmit`：web 的类型检查（根目录 `npm run typecheck` 不覆盖 web/）
 *   2. `vite build --outDir <唯一临时目录>`：**绝不**写仓库的 `public/`
 *   3. `precompress.mjs <outDir>`：生成并校验 `.gz` / `.br`（缺一个就失败，见 W-a）
 *   4. `budget.mjs <outDir>`：体积预算（web/budget.json），超了就让 check:web 失败（W-b）
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const keep = process.argv.includes('--keep');

class StepFailure extends Error {
  constructor(step, code) {
    super(`${step} 失败（退出码 ${code}）`);
    this.step = step;
    this.code = code;
  }
}

/**
 * 跑一步。`command` 是 `node_modules/.bin` 里的可执行文件名，或 `'node'`（用当前 node 跑仓库脚本）。
 * 不用 `npx`：少一层解析，报错信息也直接指向本工作区的二进制。
 */
function runStep(step, command, args) {
  let executable;
  if (command === 'node') {
    executable = process.execPath;
  } else {
    executable = path.join(WEB_DIR, 'node_modules', '.bin', command);
    if (!fs.existsSync(executable)) throw new StepFailure(`${step}（找不到 ${executable}，先在 web/ 里跑 npm ci）`, 1);
  }
  console.log(`\ncheck:web: ▶ ${step}`);
  const result = spawnSync(executable, args, { cwd: WEB_DIR, stdio: 'inherit' });
  if (result.error) throw new StepFailure(`${step}（无法启动：${result.error.message}）`, 1);
  if (result.status !== 0) throw new StepFailure(step, result.status ?? 1);
}

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-web-check-'));
console.log(`check:web: 本次 outDir = ${outDir}（唯一临时目录，不写仓库的 public/）`);

let failure = null;
try {
  runStep('web 类型检查（tsc --noEmit）', 'tsc', ['--noEmit']);
  runStep('构建（vite build）', 'vite', ['build', '--outDir', outDir]);
  runStep('预压缩 + 校验（precompress.mjs）', 'node', ['scripts/precompress.mjs', outDir]);
  runStep('体积预算（budget.mjs）', 'node', ['scripts/budget.mjs', outDir]);
} catch (error) {
  failure = error instanceof StepFailure ? error : new StepFailure(String(error), 1);
}

if (failure === null && !keep) {
  fs.rmSync(outDir, { recursive: true, force: true });
  console.log('\ncheck:web: ✅ 全部通过，临时产物已清理');
  process.exit(0);
}

if (failure !== null) {
  console.error(`\ncheck:web: ✗ ${failure.message}`);
  console.error(`check:web: 失败产物保留在 ${outDir}（查完记得 rm -rf）`);
  process.exit(failure.code);
}

console.log(`\ncheck:web: ✅ 全部通过，产物保留在 ${outDir}（--keep）`);
process.exit(0);

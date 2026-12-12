#!/usr/bin/env node
/**
 * 扩展版本守卫（`npm run check:browser-ext-version`，挂进 `check:static` → `check:fast`）：
 * 改了 `tools/browser-extension` 下的**运行代码**却没 bump `manifest.json` 的 `version` → 退出码 1。
 *
 * 为什么需要它：`manifest.version` 是用户判断「要不要更新扩展」的唯一依据（设置 → 浏览器 里
 * 「当前版本 vs 最新版本」就是拿它比的）。改一堆代码但版本号不动，用户装着的旧扩展永远显示「已是最新」，
 * 平台上也不会有人察觉 —— 这种遗忘靠人盯不住，只能让门禁拦。
 *
 * 判断口径（与 README「版本」小节一致）：
 * - 触发：`sw/**`、`content/**`、`lib/**`、`sw.js`、`content.js`、`popup.js`、`popup.html`、`popup.css`、
 *   `manifest.json`（任何改动，含权限/命令）有任何变化，但 `manifest.version` 没变；
 * - 不触发：只改了 README / 图标 / 测试等非运行文件；或者版本已经 bump（minor/patch 都算）。
 *
 * base 怎么取：CI 用 `GITHUB_BASE_REF`（PR 的目标分支，先去 `origin/<base>` 找），本地用 `origin/master`。
 * **拿不到 base 时打印原因并退出 0**（浅克隆 / 没有 remote 的机器不该因此红）；这是「跳过」，不是「通过」，
 * 所以原因必须打出来，不许静默。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EXTENSION_DIR = 'tools/browser-extension';
export const MANIFEST_PATH = `${EXTENSION_DIR}/manifest.json`;

/** 改了就必须 bump 版本的文件（相对仓库根的 posix 路径）。 */
const CODE_FILE_PATTERNS = [
  /^tools\/browser-extension\/sw\/(?:[^/]+\/)*[^/]+\.js$/,
  /^tools\/browser-extension\/content\/(?:[^/]+\/)*[^/]+\.js$/,
  /^tools\/browser-extension\/lib\/(?:[^/]+\/)*[^/]+\.js$/,
  /^tools\/browser-extension\/(?:sw|content|popup)\.(?:js|html|css)$/,
  /^tools\/browser-extension\/manifest\.json$/,
];

/** `tools/browser-extension` 下的运行代码文件？README / 图标 / 测试不算。 */
export function isExtensionCodeFile(file) {
  const normalized = String(file ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
  return CODE_FILE_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * 核心判断（纯函数，单测直接测它）：
 * - `changedFiles`：相对仓库根的文件路径（`git diff --name-only` 的输出即可）；
 * - `oldVersion` / `newVersion`：base 与当前工作区的 `manifest.version`。
 *
 * 返回 `{ required, codeFiles, reason }`：`required` 为 true 就是要红。
 */
export function needsVersionBump({ changedFiles = [], oldVersion = '', newVersion = '' } = {}) {
  const codeFiles = [...new Set(changedFiles.map((file) => String(file ?? '').trim()).filter(isExtensionCodeFile))].sort();
  if (codeFiles.length === 0) {
    return { required: false, codeFiles, reason: 'no-code-change' };
  }
  const before = String(oldVersion ?? '').trim();
  const after = String(newVersion ?? '').trim();
  if (!before || !after) {
    // base 里没有 manifest（新目录）或当前读不到：判断不了「有没有 bump」，提示但不拦。
    return { required: false, codeFiles, reason: 'version-unreadable' };
  }
  if (before === after) {
    return { required: true, codeFiles, reason: 'version-unchanged' };
  }
  return { required: false, codeFiles, reason: 'version-bumped' };
}

function git(args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
  if (result.error) {
    if (allowFailure) return null;
    throw result.error;
  }
  if (result.status !== 0) {
    if (allowFailure) return null;
    throw new Error(`git ${args.join(' ')} 失败：${(result.stderr || '').trim()}`);
  }
  return result.stdout;
}

/** base 的候选引用：CI 的 `GITHUB_BASE_REF` 优先，其次 `origin/master` / `master`。 */
export function baseRefCandidates(env = process.env) {
  const ciBase = typeof env.GITHUB_BASE_REF === 'string' ? env.GITHUB_BASE_REF.trim() : '';
  const explicit = typeof env.PI_BOT_EXT_VERSION_BASE === 'string' ? env.PI_BOT_EXT_VERSION_BASE.trim() : '';
  if (explicit) return [explicit];
  if (ciBase) return [`origin/${ciBase}`, ciBase];
  return ['origin/master', 'master'];
}

/** 第一个能解析成 commit 的 base；全都解析不了返回 null。 */
export function resolveBase(env = process.env) {
  for (const candidate of baseRefCandidates(env)) {
    const resolved = git(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], { allowFailure: true });
    if (resolved && resolved.trim()) return { ref: candidate, commit: resolved.trim() };
  }
  return null;
}

/** `git diff base...工作区` 里改动的扩展文件（含未提交改动；untracked 新文件也算）。 */
function collectChangedFiles(base) {
  const diff = git(['diff', '--name-only', '--no-renames', base, '--', EXTENSION_DIR]) ?? '';
  const untracked = git(['ls-files', '--others', '--exclude-standard', '--', EXTENSION_DIR]) ?? '';
  const files = [...diff.split('\n'), ...untracked.split('\n')]
    .map((line) => line.trim())
    .filter(Boolean);
  return [...new Set(files)];
}

function readVersionFromDisk() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, MANIFEST_PATH), 'utf8'));
    return typeof manifest.version === 'string' ? manifest.version.trim() : '';
  } catch {
    return '';
  }
}

function readVersionAtRef(ref) {
  const raw = git(['show', `${ref}:${MANIFEST_PATH}`], { allowFailure: true });
  if (!raw) return '';
  try {
    const manifest = JSON.parse(raw);
    return typeof manifest.version === 'string' ? manifest.version.trim() : '';
  } catch {
    return '';
  }
}

/** `manifest.json` 里 `"version"` 的行号（1 起）；报告里直接指到那一行。 */
function manifestVersionLine() {
  try {
    const lines = fs.readFileSync(path.join(REPO_ROOT, MANIFEST_PATH), 'utf8').split('\n');
    const index = lines.findIndex((line) => /"version"\s*:/.test(line));
    return index >= 0 ? index + 1 : 0;
  } catch {
    return 0;
  }
}

function main() {
  const log = (message) => console.error(message);
  let base;
  try {
    base = resolveBase();
  } catch (error) {
    log(`check:browser-ext-version: 跳过 —— 读不了 git 基线（${error instanceof Error ? error.message : String(error)}）`);
    process.exit(0);
  }
  if (!base) {
    const tried = baseRefCandidates().join(' / ');
    log(
      `check:browser-ext-version: 跳过 —— 取不到 base 引用（试过 ${tried}；浅克隆或缺 remote 时正常），` +
        '本次无法判断扩展版本有没有 bump。这是跳过，不是通过。',
    );
    process.exit(0);
  }

  const changedFiles = collectChangedFiles(base.ref);
  const oldVersion = readVersionAtRef(base.ref);
  const newVersion = readVersionFromDisk();
  const verdict = needsVersionBump({ changedFiles, oldVersion, newVersion });

  if (!verdict.required) {
    if (verdict.reason === 'version-bumped') {
      log(
        `check:browser-ext-version: ok（base ${base.ref}；改了 ${verdict.codeFiles.length} 个扩展运行文件，` +
          `版本 ${oldVersion} → ${newVersion}）`,
      );
    } else if (verdict.reason === 'version-unreadable') {
      log(
        `check:browser-ext-version: 跳过判断 —— base ${base.ref} 或当前工作区读不到 manifest.version ` +
          `（${oldVersion || '?'} → ${newVersion || '?'}），改动 ${verdict.codeFiles.length} 个扩展运行文件。`,
      );
    } else {
      log(`check:browser-ext-version: ok（base ${base.ref}；本次未改扩展运行代码）`);
    }
    process.exit(0);
  }

  const line = manifestVersionLine();
  log('check:browser-ext-version: ✗ 改了扩展代码但没 bump 版本');
  log(`  base：${base.ref}`);
  log('  改动的扩展运行文件：');
  for (const file of verdict.codeFiles) log(`    · ${file}`);
  log(
    `  需要改：${MANIFEST_PATH}${line ? `:${line}` : ''} 的 "version"` +
      `（当前 ${newVersion || oldVersion}）→ 改成更高版本：新能力用 minor（0.2.0），只修 bug 用 patch（0.2.1）`,
  );
  log(`  规则：${EXTENSION_DIR} 下的 sw/ content/ lib/ sw.js content.js popup.* 与 manifest.json 都是运行代码，改了就要 bump；纯文档不用。`);
  log('  为什么：用户只认 manifest.version 判断要不要更新扩展；版本不动，旧扩展永远显示「已是最新」。');
  process.exit(1);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main();
}

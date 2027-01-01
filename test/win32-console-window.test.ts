/**
 * Windows 上 `child_process` 每 spawn 一个控制台程序都会分配一个新的控制台窗口：`git`、`hostname`、`ssh`、
 * ACP 子进程都是黑窗。用户 2026-12-04 报的就是这个——关掉一个马上又弹一个。
 *
 * 修法只有一条：调用 `spawn` / `spawnSync` / `execFile` / `execFileSync` 时传 `windowsHide: true`。这个测试钉住
 * 每个会跑起来的调用点，防止以后新增子进程调用时漏掉（Linux / macOS 上该选项无副作用，所以不需要按平台分支）。
 *
 * 不在清单里的调用点都是平台专属、Windows 上不会执行的：`kernel-plugins/desktop/server/**` 的 `sh` / `sudo` / `ps` / Xvnc、
 * `src/ops/upgrade/runner.ts` 的 `systemd-run` 探测。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/** 仓库根：本文件是 `<repo>/test/win32-console-window.test.ts`，往上两级。从文件位置算，不依赖 cwd。 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** [文件, 调用点起点]。块取起点之后 400 个字符，足够覆盖多行 options。 */
const SITES: ReadonlyArray<readonly [string, string]> = [
  // 命令名由 `resolveGitExecutable()` 决定（D277：Windows 上进程 PATH 是启动快照，要兜底注册表 PATH），
  // 这里钉住调用点本身，`windowsHide: true` 仍必须在 options 里。
  ['src/ops/update-git/core.ts', 'child_process.spawnSync(resolveGitExecutable(), args, {'],
  ['src/ops/update-git/async-git.ts', 'child_process.spawn(executable, args, {'],
  [
    'src/server/routes.ts',
    "child_process.spawnSync(resolveGitExecutable(), ['rev-parse', '--short', 'HEAD'], {",
  ],
  ['src/ops/service-control/service.ts', "child_process.spawnSync(cmd, args, { encoding: 'utf8'"],
  ['src/routes/host-guard.ts', "execFileSync('hostname', [flag], {"],
  ['src/runtime/acp-auth.ts', 'spawn(spec.command, spec.args, {'],
  ['src/runtime/acp/process-pool.ts', 'spawn(spec.command, spec.args, {'],
  ['src/runtime/acp/usage-cli.ts', 'spawn(config.command, usageArgs, {'],
  ['src/ops/upgrade/runner.ts', 'child_process.spawn(cmd, args, {'],
];

test('Windows 上每个会跑的子进程都带 windowsHide', () => {
  for (const [file, start] of SITES) {
    const text = readFileSync(path.join(ROOT, file), 'utf8');
    const at = text.indexOf(start);
    assert.notEqual(at, -1, `${file} 里找不到调用点：${start}`);
    const block = text.slice(at, at + 400);
    assert.ok(block.includes('windowsHide: true'), `${file} 的 ${start} 缺少 windowsHide: true`);
  }
});

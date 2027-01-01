import child_process from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { UpgradeReport } from '../upgrade-guard.js';
import type { execGit } from '../update-git/index.js';

/**
 * 升级流水线**被断电 / 强杀之后的自愈**：git 侧的残留状态。
 *
 * 现场（2026-12 实测，基线就能复现）：`git merge --ff-only` 跑到一半 `kill -9`，HEAD 仍停在旧 commit，
 * 但工作树里已经写进了新版本的几百个文件，`.git/index.lock` 留在盘上。后果是三条命令一起坏掉：
 *
 *   1. 下一次升级在「工作树不干净」闸门被拒 —— 网页升级按钮从此永远失败；
 *   2. `git merge` 报 `Unable to create index.lock: File exists`；
 *   3. 连回滚要用的 `git reset --hard` 也报同一个错。
 *
 * 用户唯一的出路是手工 `rm .git/index.lock && git reset --hard <旧 commit>`，而报错里一个字都没提。
 *
 * ## 两道独立的闸，都过才动工作树
 *
 * **① 因果证据**（`interruptionEvidence`）：`upgrade-status.json` 在**开始合并之前**就写了
 * `current: 'pull'` 与 `fromCommit`。而 `pull` 这一步的第一个动作就是「工作树不干净就拒绝」——盘上的报告
 * 说这次升级已经走到 merge，就证明**它动手时工作树是干净的**，此刻的多余改动只可能来自那次中断的合并。
 * 再加一条 `HEAD` 仍等于 `fromCommit`（fast-forward 只在最后一步动 HEAD，HEAD 没动 = 合并没跑完）。
 *
 * **② 结构核对**（`verifyHalfMerge`）：光凭报告还是不够——万一用户在中断之后、重试之前自己改了代码呢？
 * 所以每个脏文件都必须通过内容比对：它的 blob 必须**正好等于目标提交里的那一份**（新增的文件只能来自目标
 * 提交新增的路径，删除的文件只能在目标提交里被删掉）。用户的改动几乎不可能逐字节撞上新版本的内容；
 * 一旦对不上就整段放弃恢复，走原来的拒绝路径。
 *
 * ## 为什么不暴力删 index.lock
 *
 * 一个 `index.lock` 可能是**另一个活着的 git 进程**正在持有的（人工在终端里跑 `git rebase`）。盲删会破坏
 * 那次操作。所以清之前先问「有没有进程正开着这个文件」：POSIX 上用 `lsof -F p`（精确）；问不出来的机器
 * （Windows、没有 lsof、lsof 报权限不足）退回「锁存在超过 {@link STALE_GIT_LOCK_AGE_MS}」——一次 git 操作
 * 在这个仓库上是秒级的事，一分钟还没放手的锁不可能是活的操作。判断不了就按「在用中」处理，宁可不恢复。
 *
 * 恢复前会把工作树现存的改动做一条 stash（`git stash store`）：合并写出来的半成品不值得留，但万一那几秒里
 * 真有用户动过的文件，`git stash list` 还能找回来。
 */

/** 没有 lsof 时，锁存在多久才算残留。一次 merge / reset 在这个仓库上是秒级的事。 */
export const STALE_GIT_LOCK_AGE_MS = 60_000;

/** 收集时最多认这么多把锁：正常仓库最多一两把，多了说明不是我们认识的现场。 */
const MAX_COLLECTED_LOCKS = 50;

/** `refs/` 下往下找几层（`refs/heads/feature/x` 是三层）。 */
const REFS_LOCK_DEPTH = 5;

/** git 在「改工作树 / 改引用」时会在这些位置建锁文件。 */
const GIT_LOCK_NAMES = ['index.lock', 'HEAD.lock', 'packed-refs.lock'] as const;



function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface GitLockInfo {
  /** 锁文件的绝对路径。 */
  file: string;
  /** 仓库根相对路径，用来给用户看。 */
  relative: string;
  /** 创建（最后一次写入）至今多久。 */
  ageMs: number;
  /** 正开着它的进程 pid；`null` = 这台机器上问不出来（没有 lsof / 权限不足 / Windows）。 */
  holders: number[] | null;
  /** 判定为残留（可以清掉）——没有任何活进程持有它。 */
  stale: boolean;
}

export type PorcelainKind = 'untracked' | 'tracked';

export interface PorcelainEntry {
  /** `git status --porcelain` 的前两列（`??`、` M`、`A `…）。 */
  code: string;
  /** 仓库根相对路径（重命名取新名字）。 */
  path: string;
  kind: PorcelainKind;
}

/** `git status --porcelain` 里的状态字符（含空格：` M` 的一半是「未暂存修改」）。 */
const STATUS_CHARS = new Set([' ', 'M', 'A', 'D', 'R', 'C', 'U', '?', '!', 'T']);

/**
 * `git status --porcelain -z` 的输出拆成 `{code, path}`。
 *
 * 三个坑，都在这里处理掉：
 *
 * 1. **前导空格会被吃掉**。`execGit` 会 `trim()` 一次（它给所有调用方的统一口径），而 porcelain 的第一列
 *    本来就可能是空格（` M f1.txt` = 工作树改了、没暂存）。所以第一行要认「少了一列」的形状，否则路径会
 *    被切掉第一个字符（实测把 `f1.txt` 解析成了 `1.txt`）。
 * 2. **必须 `-z`**：不加的话 `core.quotePath` 会给非 ASCII / 带空格的文件名加引号，而路径要拿去和
 *    `git rev-parse <ref>:<path>` 比对，必须逐字节一致。`-z` 用 NUL 分隔且从不加引号。
 * 3. **必须 `-uall`**（调用方传）：默认的 `--untracked-files=normal` 会把一整个新目录折叠成 `newdir/`，
 *    那样就没法核对里面每个文件的内容了。
 *
 * 改名记录（`-z` 下是 `XY 新名\0旧名\0`）需要 `--no-renames` 才不出现；调用方传了它，这里只多一层防御。
 */
export function porcelainEntries(stdout: string): PorcelainEntry[] {
  const raw = stdout.includes('\0') ? stdout.split('\0') : stdout.split('\n');
  const entries: PorcelainEntry[] = [];
  for (const record of raw) {
    const line = record.replace(/\r$/, '');
    if (!line) continue;
    let code: string;
    let name: string;
    if (line.length >= 3 && STATUS_CHARS.has(line[0]!) && STATUS_CHARS.has(line[1]!) && line[2] === ' ') {
      code = line.slice(0, 2);
      name = line.slice(3);
    } else if (line.length >= 2 && STATUS_CHARS.has(line[0]!) && line[1] === ' ') {
      // 被 trim 掉前导空格的形状：`M f1.txt` 其实是 ` M f1.txt`。
      code = ` ${line[0]!}`;
      name = line.slice(2);
    } else {
      continue;
    }
    // 老格式（没有 `-z` 时的 `R  a -> b`）与 `-z` 下改名记录的第二段：都只取新名字。
    const arrow = name.indexOf(' -> ');
    if (arrow !== -1) name = name.slice(arrow + 4);
    if (!name || name.endsWith('/')) {
      // `newdir/` 是 `-uall` 没传时的折叠形状：认不出具体文件，交给调用方拒绝（这里不猜）。
      entries.push({ code, path: name, kind: code === '??' ? 'untracked' : 'tracked' });
      continue;
    }
    entries.push({ code, path: name, kind: code === '??' ? 'untracked' : 'tracked' });
  }
  return entries;
}

/**
 * 升级中断的证据：这次升级确实走到了 merge，且没写完。
 *
 * 两个来源，先看断点标记：`upgrade-status.json` 是给用户看进度的，**任何一次后续升级都会整份覆盖它**
 * （包括一次在 preflight 就被拒的尝试），现场往往要试两三次才继续得下去，那两次就够把证据抹掉。断点标记
 * （`upgrade-checkpoint.ts`）只由对应的步骤自己清，所以它更耐得住重试。
 */
export function interruptionEvidence(
  report: UpgradeReport | null,
  checkpoint?: { phase: string; fromCommit?: string },
): { fromCommit: string } | undefined {
  if (checkpoint && checkpoint.phase === 'pull') {
    const from = checkpoint.fromCommit;
    if (typeof from === 'string' && from.length >= 7) return { fromCommit: from };
  }
  if (!report) return undefined;
  if (report.finished === true) return undefined;
  if (report.current !== 'pull') return undefined;
  const from = report.fromCommit;
  if (typeof from !== 'string' || from.length < 7) return undefined;
  return { fromCommit: from };
}

/**
 * 谁正开着这个文件。`null` = 问不出来（这台机器上没有任何能用的手段）。
 *
 * 两条路，都不依赖调用方的 PATH：
 *
 * 1. **Linux**：扫 `/proc/<pid>/fd/*`，把软链目标与文件真身比对。不需要任何外部命令，几毫秒的事，而且是
 *    精确的（不是「名字像」，是同一个 inode）。服务是被 systemd 拉起来的，PATH 里常常没有 lsof。
 * 2. **macOS / BSD**：`lsof -F p`。先按几个绝对路径找（`which lsof` 依赖调用方 PATH，而升级是脱钩子进程
 *    跑起来的，PATH 只保证 `node` 在），找不到再看 PATH。
 *
 * lsof 在没有匹配时退出码是 1、stdout 为空——那是「没人持有」，不是「问不出来」。
 */
export function lockHolderPids(file: string, options: { lsof?: string } = {}): number[] | null {
  if (process.platform === 'win32') return null;
  const real = ((): string | null => {
    try {
      return fs.realpathSync(file);
    } catch {
      return null;
    }
  })();

  if (process.platform === 'linux' && real) {
    const holders: number[] = [];
    let pidDirs: string[];
    try {
      pidDirs = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name));
    } catch {
      pidDirs = [];
    }
    if (pidDirs.length > 0) {
      for (const pid of pidDirs) {
        let fds: string[];
        try {
          fds = fs.readdirSync(`/proc/${pid}/fd`);
        } catch {
          // 别的用户的进程：读不到它的 fd。跳过——它要是开着这个文件，说明它是 root 的 git，
          // 那时候我们本来也删不掉这个锁。
          continue;
        }
        for (const fd of fds) {
          try {
            if (fs.readlinkSync(`/proc/${pid}/fd/${fd}`) === real) {
              holders.push(Number(pid));
              break;
            }
          } catch {
            // fd 在我们读它的这一瞬间被关掉了：跳过即可。
          }
        }
      }
      return holders;
    }
  }

  const candidates = options.lsof
    ? [options.lsof]
    : ['/usr/sbin/lsof', '/usr/bin/lsof', '/bin/lsof', '/sbin/lsof', 'lsof'];
  for (const candidate of candidates) {
    if (candidate.includes('/') && !fs.existsSync(candidate)) continue;
    const res = child_process.spawnSync(candidate, ['-F', 'p', '--', file], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    if (res.error) continue;
    const stderr = res.stderr ?? '';
    // 权限不足 / 参数被老版本 lsof 拒绝：这时候「没输出」不代表「没人持有」。
    if (stderr && /permission|not permitted|usage:/i.test(stderr)) return null;
    const pids: number[] = [];
    for (const line of (res.stdout ?? '').split('\n')) {
      const match = /^p(\d+)$/.exec(line.trim());
      if (match) pids.push(Number(match[1]));
    }
    return pids;
  }
  return null;
}

/**
 * 一把锁算不算残留。有 lsof 就以它为准（谁也没开着 = 残留，与年龄无关）；问不出来才退回时限。
 *
 * 单独拿出来是因为它是这条修复的**判据本体**：policy 错了，前面后面全都白做。
 */
export function isStaleLock(
  lock: { ageMs: number; holders: number[] | null },
  staleLockAgeMs: number = STALE_GIT_LOCK_AGE_MS,
): boolean {
  if (lock.holders === null) return lock.ageMs >= staleLockAgeMs;
  return lock.holders.length === 0;
}

/**
 * git 的两棵目录：本 worktree 的 `.git`（放 index.lock）与公共目录（放 refs 下的锁）。
 *
 * 一律归一成**真身路径**：macOS 的 `/var` 是指向 `/private/var` 的软链，`--absolute-git-dir` 给真身、
 * `--git-common-dir` 给调用方路径，不归一就会把同一个 `index.lock` 数两遍（用户会看到两条一模一样的报错）。
 */
export function gitLockDirs(git: typeof execGit, targetDir: string): string[] {
  const normalize = (value: string): string => {
    const absolute = path.resolve(targetDir, value);
    try {
      return fs.realpathSync(absolute);
    } catch {
      return absolute;
    }
  };
  const dirs = new Set<string>();
  const absolute = git(['rev-parse', '--absolute-git-dir'], { cwd: targetDir });
  if (absolute.code === 0 && absolute.stdout) dirs.add(normalize(absolute.stdout.split('\n')[0]!));
  const common = git(['rev-parse', '--git-common-dir'], { cwd: targetDir });
  if (common.code === 0 && common.stdout) dirs.add(normalize(common.stdout.split('\n')[0]!));
  // 探测失败（不是 git 仓库 / 老版本 git）：退回最常见的 `.git` 目录，宁可多查一个不存在的位置。
  if (dirs.size === 0) dirs.add(normalize('.git'));
  return [...dirs];
}

function collectRefLocks(dir: string, depth: number, found: string[]): void {
  if (depth <= 0 || found.length >= MAX_COLLECTED_LOCKS) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (found.length >= MAX_COLLECTED_LOCKS) return;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectRefLocks(full, depth - 1, found);
    else if (entry.name.endsWith('.lock')) found.push(full);
  }
}

/** 盘上现存的 git 锁文件（index / HEAD / packed-refs / refs 下任意 `*.lock`）。 */
export function collectGitLockFiles(dirs: readonly string[]): string[] {
  const found = new Set<string>();
  for (const dir of dirs) {
    for (const name of GIT_LOCK_NAMES) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) found.add(file);
    }
    const refs: string[] = [];
    collectRefLocks(path.join(dir, 'refs'), REFS_LOCK_DEPTH, refs);
    for (const file of refs) found.add(file);
  }
  return [...found].slice(0, MAX_COLLECTED_LOCKS);
}

/** 给人看的路径：在仓库里就给相对路径，在外面就给绝对路径（别出现一串 `../../..`）。 */
function relativeDisplay(targetDir: string, file: string): string {
  const rel = path.relative(targetDir, file);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
  return file;
}

export interface GitLockScanInput {
  targetDir: string;
  git: typeof execGit;
  now?: () => number;
  /** 测试用：改「多久算残留」。 */
  staleLockAgeMs?: number;
  /** 测试用：lsof 路径（指向不存在的文件即可模拟「没有 lsof」）。 */
  lsof?: string;
}

export type GitLockScan =
  | { kind: 'none' }
  /** 全是残留：已经删掉了。`message` 直接进升级报告。 */
  | { kind: 'cleared'; locks: GitLockInfo[]; message: string }
  /** 有锁可能还在用：不许删，也不许继续（后面每条 git 写操作都会失败）。 */
  | { kind: 'busy'; locks: GitLockInfo[]; message: string };

/**
 * 清掉「上一次升级被打断时留下的」git 锁。
 *
 * **只删残留**：有人正开着的锁一律不碰，返回 `busy` 让调用方拒绝升级并说清是哪个进程。这一步是安全的，
 * 不需要任何因果证据——一把没人持有的锁只会让所有 git 写操作都失败，删它不会破坏任何正在进行的操作。
 */
export function clearStaleGitLocks(input: GitLockScanInput): GitLockScan {
  const now = input.now ?? Date.now;
  const staleLockAgeMs = input.staleLockAgeMs ?? STALE_GIT_LOCK_AGE_MS;
  const dirs = gitLockDirs(input.git, input.targetDir);
  const files = collectGitLockFiles(dirs);
  if (files.length === 0) return { kind: 'none' };

  const locks: GitLockInfo[] = files.map((file) => {
    let ageMs = 0;
    try {
      ageMs = Math.max(0, now() - fs.statSync(file).mtimeMs);
    } catch {
      ageMs = 0;
    }
    const holders = lockHolderPids(file, input.lsof === undefined ? {} : { lsof: input.lsof });
    return {
      file,
      relative: relativeDisplay(input.targetDir, file),
      ageMs,
      holders,
      stale: isStaleLock({ ageMs, holders }, staleLockAgeMs),
    };
  });

  const live = locks.filter((lock) => !lock.stale);
  if (live.length > 0) {
    const detail = live
      .map((lock) =>
        lock.holders && lock.holders.length > 0
          ? `${lock.relative}（被 PID ${lock.holders.join(', ')} 持有）`
          : `${lock.relative}（问不出谁持有，且存在不足 ${Math.round(staleLockAgeMs / 1000)} 秒）`,
      )
      .join('、');
    return {
      kind: 'busy',
      locks,
      message:
        `发现可能仍在使用的 git 锁文件：${detail}。` +
        '另一个 git 进程正在改这个仓库时，删掉它的锁会破坏那次操作，所以本次不升级、也不动这个文件。' +
        '等那个 git 命令结束（或确认它已经卡死并被结束）后重试。',
    };
  }

  const removed: string[] = [];
  const failed: string[] = [];
  for (const lock of locks) {
    try {
      fs.rmSync(lock.file, { force: true });
      removed.push(lock.relative);
    } catch (error) {
      failed.push(`${lock.relative}（${messageOf(error)}）`);
    }
  }
  if (failed.length > 0) {
    return {
      kind: 'busy',
      locks,
      message:
        `发现残留的 git 锁文件，但删不掉：${failed.join('、')}（权限不足或正被占用）。` +
        '它们会让合并和回滚都失败，请手工删掉后重试。',
    };
  }
  return {
    kind: 'cleared',
    locks,
    message:
      `已清掉 ${removed.length} 个上一次升级中断留下的 git 锁（${removed.join('、')}）：` +
      '确认当时没有活着的 git 进程在持有它们。',
  };
}


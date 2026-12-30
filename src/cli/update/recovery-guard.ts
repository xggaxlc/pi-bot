import path from 'node:path';

import type { UpgradeReport } from '../upgrade-guard.js';
import { UPGRADE_LOG_FILENAME_RE } from './step-log.js';
import {
  describeDirtyTree,
  describeFetchFailure,
  execGit,
  resolveUpgradePullTarget,
} from '../update-git.js';
import {
  clearStaleGitLocks,
  interruptionEvidence,
  manualGitRecoverySteps,
  planHalfMerge,
  porcelainEntries,
  restoreHalfMergedWorktree,
  verifyHalfMerge,
} from '../upgrade-interrupt.js';
import type { UpgradeCheckpoint } from '../upgrade-checkpoint.js';

/**
 * pull 步骤的「断电自愈」闸门（Y-1）。
 *
 * 上一次升级在 `git merge --ff-only` 中途被断电/强杀，会留下两样东西，而且两样都不会自己好：
 *
 * 1. **半更新的工作树 + 残留的 `.git/index.lock`**。脏树闸门从此永远拒绝（网页升级按钮从此失败），
 *    `git merge` 报 `Unable to create index.lock`，连回滚用的 `git reset --hard` 也撞同一个 lock。
 *    用户唯一出路是手工 `rm` + `reset`，而当时的报错里一个字都没提。
 * 2. **合并写出来的新文件**（未跟踪）。即使工作树能 reset 回旧 commit，它们也会挡住下一次 ff-only 合并。
 *
 * 这个模块负责的只有一件事：**判断「现在这棵脏树是不是上一次升级自己写了一半」，是就把它恢复干净。**
 * 恢复完再由这里的调用方照旧走脏树闸门——所以「用户真的改了代码」这条路一点没变宽。
 *
 * 判据是两条确定的、可核对的事实，缺一不可（见 `upgrade-interrupt.ts` 的 `interruptionEvidence` 与
 * `verifyHalfMerge`）：断点标记说上次在合并中途被打断、且 HEAD 仍是那个起点；并且**每个脏文件的内容都
 * 正好等于那次要合并的提交里的那一份**。用户中断之后自己改的代码、或者写成了第三种内容，一律不恢复。
 */

/** 恢复被拒时给用户看的完整一句话（含可照做的手工步骤）。 */
function refuse(message: string): { kind: 'refused'; message: string } {
  return { kind: 'refused', message };
}

/**
 * 核对基准必须是**那次真正被打断的合并目标**，不是本次的目标：断电发生在 v1 合并中途、隔天重试时最新稳定
 * tag 可能已经前进到 v2，用 v2 核对「v1 写了一半的文件」会全部对不上，白卡一次（用户还得再手工收拾）。
 *
 * 断点标记里写死了那个 sha（`targetCommit`），直接用它。只有旧报告作证据时（本版本之前的升级留下的现场）
 * 没有 sha 可用，就 fetch 一次再按候选逐个核对——fetch 只写 refs / FETCH_HEAD，不碰工作树，放在这里安全。
 */
function verifyTargetCandidates(
  resolved: ReturnType<typeof resolveUpgradePullTarget>,
  targetDir: string,
  git: typeof execGit,
): string[] {
  if ('error' in resolved) return [];
  const candidates: string[] = [];
  if (resolved.kind === 'tag' || resolved.kind === 'branch' || resolved.kind === 'master') {
    // 显式指定了 tag / 分支：mergeRef 就是确定的那个 ref。分支取 FETCH_HEAD（同一次 fetch 写的）。
    candidates.push(resolved.mergeRef || 'FETCH_HEAD');
  }
  // 稳定通道：候选是本地已有的稳定 tag，最新在前（那次合并的目标通常就是当时的最新版）。
  const tags = git(['tag', '--list', 'v[0-9]*', '--sort=-v:refname'], { cwd: targetDir, timeout: 10000 });
  if (tags.code === 0 && tags.stdout) {
    for (const tag of tags.stdout.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 5)) {
      if (!candidates.includes(tag)) candidates.push(tag);
    }
  }
  if (!candidates.includes('FETCH_HEAD')) candidates.push('FETCH_HEAD');
  return candidates;
}

export interface InterruptRecoveryInput {
  targetDir: string;
  /** 上一次升级留下的报告（本次写下任何东西之前读到的）。 */
  priorReport: UpgradeReport | null | undefined;
  /** 上一次升级留下的断点标记（同上）。 */
  priorCheckpoint: UpgradeCheckpoint | undefined;
  resolved: ReturnType<typeof resolveUpgradePullTarget>;
  git: typeof execGit;
  now: () => number;
}

export type InterruptRecoveryOutcome =
  /** 工作树干净，可以继续升级。`notes` 是要记进报告步骤里的说明（清掉的残留锁、做过的恢复）。 */
  | { kind: 'ok'; notes: string[] }
  /** 拒绝升级；`message` 是给用户看的完整原因（含手工步骤）。 */
  | { kind: 'refused'; message: string };

/**
 * 清残留锁 + （必要时）把上次写了一半的合并恢复掉，再把工作树交给脏树闸门。
 *
 * 顺序是有讲究的：**锁先清**，因为这个动作不需要任何证据——一把没人持有的 `index.lock` 只会让所有
 * git 写操作失败，删它不会破坏任何正在进行的操作；有人持有时一律不碰，直接拒绝并点名 PID。
 */
/**
 * 过滤掉升级流程自身写在 `scratch/upgrade-*.log` 的未跟踪日志（部分部署或测试仓库没有把 `/scratch/`
 * 写进 `.gitignore`）。只忽略 `?? `（未跟踪）且严格匹配 `upgrade-*.log` 的条目，已跟踪文件的改动或其它
 * 任何文件仍照旧拦下。
 */
function stripOwnUpgradeLogs(stdout: string): string {
  if (!stdout) return stdout;
  const kept = stdout.split('\0').filter((entry) => {
    if (!entry) return false;
    if (!entry.startsWith('?? scratch/')) return true;
    const rel = entry.slice(3);
    const base = rel.slice('scratch/'.length);
    return base.includes('/') || base.includes('\\') || base.includes('..') || !UPGRADE_LOG_FILENAME_RE.test(base);
  });
  return kept.length > 0 ? `${kept.join('\0')}\0` : '';
}

function dirtyStatusExcludingUpgradeLogs(targetDir: string, git: typeof execGit): ReturnType<typeof execGit> {
  const res = git(['status', '--porcelain', '-z', '-uall', '--no-renames'], { cwd: targetDir });
  if (res.code !== 0) return res;
  return { ...res, stdout: stripOwnUpgradeLogs(res.stdout) };
}

export function recoverInterruptedUpgrade(input: InterruptRecoveryInput): InterruptRecoveryOutcome {
  const { targetDir, priorReport, priorCheckpoint, resolved, git, now } = input;
  const notes: string[] = [];

  const lockScan = clearStaleGitLocks({ targetDir, git, now });
  if (lockScan.kind === 'busy') {
    return refuse(`步骤 pull 拒绝升级：${lockScan.message} 代码未合并、服务未重启。`);
  }
  if (lockScan.kind === 'cleared') notes.push(lockScan.message);

  // `-z -uall --no-renames`：见 `porcelainEntries()` 的注释。少了 `-uall`，新建的一整个目录会被折叠成
  // `newdir/`，里面每个文件的内容就没法核对；`-z` 让路径在非 ASCII / 含空格时也不被加引号。
  const dirtyNow = (): ReturnType<typeof git> => dirtyStatusExcludingUpgradeLogs(targetDir, git);
  let dirty = dirtyNow();
  if (dirty.code !== 0) {
    return refuse(
      `步骤 pull 拒绝升级：${describeDirtyTree(dirty)}；请先由维护者检查仓库状态，代码未合并、服务未重启。`,
    );
  }
  if (!dirty.stdout) return { kind: 'ok', notes };

  // 脏树闸门对「用户真的改了代码」必须照旧拒绝。先问一句：这是不是上一次升级自己写了一半？
  const evidence = interruptionEvidence(priorReport ?? null, priorCheckpoint);
  const plan = planHalfMerge({ targetDir, fromCommit: evidence?.fromCommit, git });
  if (plan.kind === 'none') {
    // 只报前几条脏文件：维护者要知道「去看什么」，不是要读整份 git status。
    return refuse(`拒绝升级：${describeDirtyTree(dirty)}；请先由维护者检查并保存改动，代码未合并、服务未重启。`);
  }
  if (plan.kind === 'refused') {
    return refuse(`拒绝升级：${describeDirtyTree(dirty)}；${plan.message}`);
  }

  const objectExists = (ref: string): boolean =>
    git(['cat-file', '-e', `${ref}^{commit}`], { cwd: targetDir, timeout: 10000 }).code === 0;
  let verifyTargets = priorCheckpoint?.targetCommit ? [priorCheckpoint.targetCommit] : [];
  // 断点标记里记的是 sha，而断电可能发生在对象还没落全的时候（remote 上先有新提交、本地 fetch 没跑完）。
  // 那种情况下 sha 在本地查不到，`git diff` 会报 `bad object`——先 fetch 一次把它补齐再核对。
  if (verifyTargets.length === 0 || !verifyTargets.every(objectExists)) {
    // `resolved` 是 `ResolvedUpgradeTarget | { error: string }` 的联合；调用方已经把带 `error` 的那支挡在
    // 门外了，这里再收窄一次（否则拿不到 fetchArgs）。
    if ('error' in resolved) return refuse(`步骤 pull 拒绝升级：${resolved.error}`);
    const prefetch = git(['fetch', ...resolved.fetchArgs], { cwd: targetDir, timeout: 30000 });
    if (prefetch.code !== 0) {
      const failure = describeFetchFailure(
        prefetch.stderr || prefetch.stdout,
        resolved.remote,
        resolved.branch ?? 'tags',
      );
      return refuse(
        `步骤 pull 代码拉取失败: git fetch ${resolved.fetchArgs.join(' ')} 未能成功\n${failure.message}`,
      );
    }
    if (verifyTargets.length === 0) verifyTargets = verifyTargetCandidates(resolved, targetDir, git);
    verifyTargets = verifyTargets.filter(objectExists);
  }

  const dirtyEntries = porcelainEntries(dirty.stdout);
  let verify: ReturnType<typeof verifyHalfMerge> | undefined;
  let verifyReason = '';
  let verifyTarget = '';
  for (const candidate of verifyTargets) {
    const attempt = verifyHalfMerge({ targetDir, base: plan.base, target: candidate, dirty: dirtyEntries, git });
    if (attempt.ok) {
      verify = attempt;
      verifyTarget = candidate;
      break;
    }
    verifyReason = attempt.reason ?? '';
  }
  if (!verify) {
    return refuse(
      `拒绝升级：${describeDirtyTree(dirty)}（${verifyReason || '核对不出工作树里的改动来自哪里'}）。` +
        `如果确认这是升级自己写了一半，${manualGitRecoverySteps(targetDir, plan.fromCommit)}` +
        '；如果是你自己改的代码，保存后重试即可。',
    );
  }

  const restored = restoreHalfMergedWorktree({ targetDir, base: plan.base, residue: verify.added, git, now });
  if (!restored.ok) {
    return refuse(`步骤 pull 自动恢复失败：${restored.message} 代码未合并、服务未重启。`);
  }
  notes.push(`${plan.message}（对照 ${verifyTarget.slice(0, 7)} 逐个核对过内容）；${restored.message}`);

  dirty = dirtyNow();
  if (dirty.code !== 0 || dirty.stdout) {
    // 恢复后仍脏：那是恢复带来的残留（例如挪不走的未跟踪文件）。不再猜，直接拒绝并说明。
    return refuse(
      `拒绝升级：自动恢复后工作树仍不干净：${describeDirtyTree(dirty)}；代码未合并、服务未重启。` +
        `请检查后再试，${manualGitRecoverySteps(targetDir, plan.fromCommit)}`,
    );
  }
  return { kind: 'ok', notes };
}

/**
 * `git status` 的清白检查（不含自愈逻辑）。恢复完、以及 `skipPull` 之类不该自愈的路径上用它。
 *
 * 单独导出而不是内联：`run.ts` 本身有一行数上限（`check:arch` 的 800 行棘轮），而且这条判断在报告里
 * 出现的措辞要和 `describeDirtyTree` 保持一致，不宜散在调用点。
 */
export function isWorktreeClean(targetDir: string, git: typeof execGit): boolean {
  const dirty = dirtyStatusExcludingUpgradeLogs(targetDir, git);
  return dirty.code === 0 && !dirty.stdout;
}

/** 把 `targetDir` 里的相对路径转成绝对路径（报告里给用户看的路径统一用绝对路径）。 */
export function absoluteIn(targetDir: string, relative: string): string {
  return path.resolve(targetDir, relative);
}

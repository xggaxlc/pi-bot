import fs from 'node:fs';
import path from 'node:path';
import { LOCKFILES, changedLockfiles, lockfileFingerprints, resolveDataDir } from '../upgrade-guard.js';
import type { LockfileFingerprints } from '../upgrade-guard.js';
import type { execGit } from '../update-git/index.js';
import { createLogger } from '../../log.js';

/**
 * 升级流水线的**断点标记**：把「我正要做一件会改盘的事」写在盘上，做完再划掉。
 *
 * 为什么不能只看 `upgrade-status.json`：那份报告是给用户看进度的，**任何一次后续升级**都会把它整份覆盖
 * （包括一次在 preflight 就被拒的尝试，`finish()` 会写 `finished:true` 并把 `current` 删掉）。被中断的现场
 * 往往要试两三次才能继续（先被在途工作拒一次、被脏树拒一次），那两次就足够把证据抹掉。所以中断证据必须
 * 放在一份**只由对应的修复来清**的小文件里。
 *
 * 两个阶段各一条，且合并成功到依赖装完之间**不留真空窗**：
 *
 * - `pull`：即将执行 `git merge --ff-only`。这是唯一会让**工作树变脏**的步骤，断电在它中间会留下半合并的
 *   树 + 残留的 `index.lock`（见 `upgrade-interrupt.ts`）。若 merge 已推进 HEAD 但进程在切换断点前被杀，
 *   下次重试通过 `fromCommit..HEAD` 的 lockfile diff 自动补转为 `deps` 断点。
 * - `deps`：合并已落地且需要重装依赖（`stage: 'post-merge'`），或即将在某个目录跑 `npm ci`（`stage: 'install'`）。
 *   `npm ci` 的第一件事是清空 `node_modules`，断电会留下半残依赖；而在「合并完成 → 写下 deps 断点」之间
 *   断电时，重试时 lockfile 已经「没有变化」（两次取样都在合并后的树上），不提前在 merge 成功后原子切换成
 *   `deps` 断点就会跳过重装：旧依赖（或半残 `node_modules`）一直留在盘上（旧服务靠内存里已加载的模块还能跑，
 *   甚至 typecheck 恰好通过，下次重启才炸），回滚里的兜底重装（`update-runner.ts` 看 `report.dependencies.reinstalled`）
 *   也整段跳过。
 *
 *   为什么判据是「标记还在」而不是「`node_modules` 长得像不像 lockfile」：后者实测不管用——正常装好的
 *   树上按 lockfile 逐条核对也会报「缺 278 个」（optional 依赖、平台专属包、`--omit=dev` 都会让比对失准），
 *   而 hidden lockfile 在刚被杀的时候根本还不存在。「我正打算装、但没写下完成」是流水线自己记的账，
 *   没有歧义。
 *
 * 标记文件放在数据目录（不进 git、不参与脏树判断），名字固定，写入用临时文件 + rename 原子替换。
 */

const log = createLogger('upgrade-checkpoint');

export const UPGRADE_CHECKPOINT_FILE = 'upgrade-checkpoint.json';

/** 会被中断的步骤。`null` 表示没有进行中的任务（标记已划掉）。 */
export type CheckpointPhase = 'pull' | 'deps';

/** `deps` 断点细分阶段：合并后待装（还没起 npm ci） vs 已开始 npm ci。 */
export type DepsCheckpointStage = 'post-merge' | 'install';

export interface UpgradeCheckpoint {
  phase: CheckpointPhase;
  /** 写标记的进程。只清自己写的标记，别把另一台/另一次升级的现场删掉。 */
  pid: number;
  startedAt: number;
  /** `phase: 'pull'`：合并开始前的 HEAD（完整 sha），恢复时退回到它。 */
  fromCommit?: string;
  /**
   * `phase: 'pull'`：那次**真正**要合并进来的 commit（写标记时用 `rev-parse` 解析成 sha）。
   *
   * 恢复时拿它当核对基准，而不是本次升级的目标：断电发生在 v1 合并中途、用户隔天重试时最新稳定 tag 可能
   * 已经前进到 v2，用 v2 去核对「v1 写了一半的文件」会全部对不上，白卡一次。sha 一旦写下就不会变，
   * 而 `FETCH_HEAD`（`--branch` 路径的 mergeRef）会被下一次 fetch 覆盖。
   */
  targetCommit?: string;
  /** `phase: 'deps'`（或 `pull` 期间携带的待装目录）：还没装完的依赖目录（`''` = 仓库根，`'web'` = 前端）。 */
  dirs?: string[];
  /** `phase: 'deps'`：区分「合并完成尚未启动 npm ci」与「npm ci 中途中断」（旧版本缺省按 `'install'` 处理）。 */
  stage?: DepsCheckpointStage;
}

function checkpointPath(dataDir: string): string {
  return path.join(resolveDataDir(dataDir), UPGRADE_CHECKPOINT_FILE);
}

/** 读标记。文件不存在、读不动、内容不是我们认识的样子——一律当「没有标记」。 */
export function readUpgradeCheckpoint(dataDir: string): UpgradeCheckpoint | undefined {
  const file = checkpointPath(dataDir);
  try {
    if (!fs.existsSync(file)) return undefined;
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed === null || typeof parsed !== 'object') return undefined;
    const record = parsed as Partial<UpgradeCheckpoint>;
    if (record.phase !== 'pull' && record.phase !== 'deps') return undefined;
    if (typeof record.pid !== 'number' || typeof record.startedAt !== 'number') return undefined;
    return {
      phase: record.phase,
      pid: record.pid,
      startedAt: record.startedAt,
      ...(typeof record.fromCommit === 'string' ? { fromCommit: record.fromCommit } : {}),
      ...(typeof record.targetCommit === 'string' ? { targetCommit: record.targetCommit } : {}),
      ...(Array.isArray(record.dirs) ? { dirs: record.dirs.filter((d): d is string => typeof d === 'string') } : {}),
      ...(record.stage === 'post-merge' || record.stage === 'install' ? { stage: record.stage } : {}),
    };
  } catch (error) {
    // 读不动标记只是失去一次自愈机会，绝不能因此让升级失败。
    log.warn(`reading ${file} failed`, error);
    return undefined;
  }
}

/** 写标记（临时文件 + rename）。写不下去也不中断升级：这是一条保险，不是前置条件。 */
export function writeUpgradeCheckpoint(dataDir: string, checkpoint: UpgradeCheckpoint): void {
  const file = checkpointPath(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(checkpoint, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    log.warn(`writing ${file} failed`, error);
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
  }
}

/**
 * 划掉标记。
 *
 * `pid` 给了就只删「自己写的」那条：另一台机器 / 另一次升级的现场不能被这次顺手删掉。没给则无条件删
 * （失败路径上我们自己也不确定 pid 时用）。
 */
export function clearUpgradeCheckpoint(dataDir: string, pid?: number): void {
  if (pid !== undefined) {
    const current = readUpgradeCheckpoint(dataDir);
    if (current && current.pid !== pid) return;
  }
  try {
    fs.rmSync(checkpointPath(dataDir), { force: true });
  } catch (error) {
    log.warn(`removing ${UPGRADE_CHECKPOINT_FILE} failed`, error);
  }
}

/**
 * 上一次升级在装依赖时被中断、还没装完的目录。
 *
 * 这是 Y-2 的判据本体：`npm ci` 期间（以及「合并已落地但还没来得及写 deps 断点」的窗口）lockfile 指纹不会再变
 * （两次取样都在同一棵已合并的树上），所以只看「lockfile 变了没」永远得出「不用装」——必须靠这条**写在盘上的意图**，
 * 而不是靠猜 node_modules 长得像不像。
 */
export function interruptedDependencyDirs(checkpoint: UpgradeCheckpoint | undefined): string[] {
  if (!checkpoint || checkpoint.phase !== 'deps') return [];
  return normalizeDependencyDirs(checkpoint.dirs ?? []);
}

function normalizeDependencyDirs(dirs: readonly string[]): string[] {
  // 只认流水线自己认识的两个目录：标记被手工改坏时不做任何想象。
  return ['', 'web'].filter((dir) => dirs.includes(dir));
}

/** 把变更的 lockfile 路径转成规范化的依赖目录列表，并保留既有待装目录。 */
export function pendingDependencyDirs(
  changed: readonly string[],
  extraDirs: readonly string[] = [],
): string[] {
  const dirs = new Set<string>(extraDirs);
  for (const lock of changed) {
    dirs.add(lock.startsWith('web/') ? 'web' : '');
  }
  return normalizeDependencyDirs([...dirs]);
}

function pullMergedLockfileDirs(
  targetDir: string,
  checkpoint: UpgradeCheckpoint,
  git: typeof execGit,
): string[] {
  const from = checkpoint.fromCommit;
  if (typeof from !== 'string' || from.length < 7) return [];

  const headRes = git(['rev-parse', 'HEAD'], { cwd: targetDir });
  if (headRes.code !== 0 || !headRes.stdout) return [];
  const head = headRes.stdout.split('\n')[0]!.trim();
  if (!head) return [];

  const fromRes = git(['rev-parse', '--verify', `${from}^{commit}`], { cwd: targetDir });
  if (fromRes.code !== 0 || !fromRes.stdout) return [];
  const fromSha = fromRes.stdout.split('\n')[0]!.trim();
  if (!fromSha || head === fromSha) return [];

  if (git(['merge-base', '--is-ancestor', fromSha, head], { cwd: targetDir }).code !== 0) return [];

  const diffRes = git(['diff', '--name-only', fromSha, head, '--', ...LOCKFILES], { cwd: targetDir });
  if (diffRes.code !== 0 || !diffRes.stdout) return [];
  const changed = diffRes.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => (LOCKFILES as readonly string[]).includes(line));
  return pendingDependencyDirs(changed);
}

/**
 * 守卫确认工作树干净后处理上一轮残留的 `pull` 断点：
 *
 * - 若 HEAD 仍停在 `fromCommit`（或无合法起点）：合并没有落地，清掉 `pull` 断点；若其还携带着更早轮次
 *   尚未完成的依赖目录，则恢复回 `deps` 断点以免丢账。
 * - 若 HEAD 已经快进过 `fromCommit`（说明上一次在 `git merge` 改完 HEAD 后、来不及切断点前就中断）：
 *   根据 `fromCommit..HEAD` 的 lockfile 变更决定是否原子转为 `deps`（`post-merge`）断点。
 */
export function reconcilePostPullCheckpoint(params: {
  dataDir: string;
  targetDir: string;
  priorCheckpoint: UpgradeCheckpoint | undefined;
  git: typeof execGit;
  now: () => number;
}): UpgradeCheckpoint | undefined {
  const { dataDir, targetDir, priorCheckpoint, git, now } = params;
  if (!priorCheckpoint || priorCheckpoint.phase !== 'pull') return priorCheckpoint;

  const carriedDirs = normalizeDependencyDirs(priorCheckpoint.dirs ?? []);
  const changedDirs = pullMergedLockfileDirs(targetDir, priorCheckpoint, git);
  const pendingDirs = normalizeDependencyDirs([...carriedDirs, ...changedDirs]);

  if (pendingDirs.length > 0) {
    const current = readUpgradeCheckpoint(dataDir);
    if (current && current.phase === 'pull' && current.pid === priorCheckpoint.pid) {
      const next: UpgradeCheckpoint = {
        phase: 'deps',
        pid: process.pid,
        startedAt: now(),
        dirs: pendingDirs,
        stage: changedDirs.length > 0 ? 'post-merge' : 'install',
      };
      writeUpgradeCheckpoint(dataDir, next);
      return next;
    }
    return current;
  }

  clearUpgradeCheckpoint(dataDir, priorCheckpoint.pid);
  return undefined;
}

/**
 * `git merge --ff-only` 刚落地之后立即调用：有需要装的依赖时把 `pull` 断点原子切换为 `deps`
 * （`stage: 'post-merge'`），覆盖「合并完成 → 启动 npm ci」的窗口；确认没有任何依赖需要装时才划掉断点。
 */
export function transitionCheckpointAfterMerge(params: {
  dataDir: string;
  targetDir: string;
  locksBefore: LockfileFingerprints;
  priorDirs?: readonly string[];
  priorStage?: DepsCheckpointStage;
  now: () => number;
}): void {
  const { dataDir, targetDir, locksBefore, priorDirs = [], priorStage, now } = params;
  const locksAfter = lockfileFingerprints(targetDir);
  const changed = changedLockfiles(locksBefore, locksAfter);
  const pendingDirs = pendingDependencyDirs(changed, priorDirs);
  if (pendingDirs.length > 0) {
    writeUpgradeCheckpoint(dataDir, {
      phase: 'deps',
      pid: process.pid,
      startedAt: now(),
      dirs: pendingDirs,
      stage: changed.length > 0 ? 'post-merge' : (priorStage ?? 'install'),
    });
    return;
  }
  clearUpgradeCheckpoint(dataDir, process.pid);
}

/** 干净 merge 失败后清理本次 `pull` 断点；若此前还挂着待装依赖目录则恢复为 `deps` 断点。 */
export function restoreOrClearPullCheckpoint(params: {
  dataDir: string;
  priorDirs: readonly string[];
  priorStage?: DepsCheckpointStage;
  now: () => number;
}): void {
  const { dataDir, priorDirs, priorStage, now } = params;
  const normalized = normalizeDependencyDirs(priorDirs);
  if (normalized.length > 0) {
    writeUpgradeCheckpoint(dataDir, {
      phase: 'deps',
      pid: process.pid,
      startedAt: now(),
      dirs: normalized,
      ...(priorStage ? { stage: priorStage } : {}),
    });
    return;
  }
  clearUpgradeCheckpoint(dataDir, process.pid);
}

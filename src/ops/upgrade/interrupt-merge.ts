import fs from 'node:fs';
import path from 'node:path';
import type { execGit } from '../update-git/index.js';
import { porcelainEntries, type PorcelainEntry } from './interrupt-locks.js';

/** 一次 `git rev-parse <ref>:<path>` 批量查多少个路径：命令行不能无限长。 */
const VERIFY_BATCH = 200;

/** 半合并核对：每个脏文件都要能对上目标提交里的那一份。 */
export interface HalfMergeVerification {
  ok: boolean;
  /** 目标提交新增、工作树里已经落盘的路径（恢复时要挪到一边，否则合并会被未跟踪文件挡住）。 */
  added: string[];
  /** 不 ok 时的原因（含第一个对不上的路径）。 */
  reason?: string;
}

/** `git diff --name-status --no-renames <base> <target>` 的解析。`--no-renames` 让改名统一成 A + D。 */
function parseNameStatus(stdout: string): Map<string, string> {
  const map = new Map<string, string>();
  const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    const status = parts[0]!;
    const file = parts[1]!;
    map.set(file, status.slice(0, 1));
  }
  return map;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

/**
 * 核对「现在的工作树是不是一次被打断的 fast-forward 合并」。
 *
 * 规则只有一条：**每个脏路径的内容都必须正好等于目标提交里的那一份**。
 *
 * - 目标提交新增（A）→ 工作树里有这个文件，且其 blob 必须等于 `target:path` 的 blob（防同路径用户未跟踪文件被误当成半合并残留）；
 * - 目标提交修改（M）→ 工作树的 blob 必须等于 `target:path` 的 blob（用 `git hash-object` 算，过滤器与
 *   `git status` 同一套口径，所以 CRLF / `.gitattributes` 不会误判）；
 * - 目标提交删除（D）→ 工作树里这个文件必须已经不在了；
 * - 目标提交根本没碰它 → **立刻判定失败**：那只能是用户自己的改动。
 *
 * fast-forward 合并写文件的顺序不保证，所以允许「只写了一半」（剩下的仍是旧内容——那些文件不会出现在
 * `git status` 里），不允许出现「既不是旧的、也不是新的」的内容。
 */
export function verifyHalfMerge(input: {
  targetDir: string;
  base: string;
  target: string;
  dirty: readonly PorcelainEntry[];
  git: typeof execGit;
}): HalfMergeVerification {
  const { targetDir, base, target, dirty, git } = input;
  if (dirty.length === 0) {
    return { ok: false, added: [], reason: '工作树脏状态为空，没有可核对的半合并改动' };
  }

  const diff = git(['diff', '--name-status', '--no-renames', base, target], { cwd: targetDir, timeout: 60000 });
  if (diff.code !== 0) {
    return {
      ok: false,
      added: [],
      reason: `算不出 ${base.slice(0, 7)}..${target} 的文件差异（git diff 失败：${diff.stderr || diff.stdout || '未知错误'}）`,
    };
  }
  const changes = parseNameStatus(diff.stdout);

  const unknown = dirty.filter((entry) => !changes.has(entry.path));
  if (unknown.length > 0) {
    const preview = unknown.slice(0, 5).map((entry) => entry.path).join('、');
    return {
      ok: false,
      added: [],
      reason:
        `工作树里的 ${preview}${unknown.length > 5 ? ` 等 ${unknown.length} 个文件` : ''} ` +
        '既不在这次要合并的改动里，也不是升级前的样子——那是你自己的改动，不能当成中断现场丢掉',
    };
  }

  const added: string[] = [];
  const needHash: PorcelainEntry[] = [];
  for (const entry of dirty) {
    const status = changes.get(entry.path);
    const file = path.join(targetDir, entry.path);
    if (status === 'A') {
      if (!fs.existsSync(file)) {
        return { ok: false, added: [], reason: `目标提交新增的 ${entry.path} 在 git status 里有记录，但盘上没有这个文件` };
      }
      added.push(entry.path);
      needHash.push(entry);
      continue;
    }
    if (status === 'D') {
      if (fs.existsSync(file)) {
        return {
          ok: false,
          added: [],
          reason: `目标提交删除了 ${entry.path}，但工作树里这个文件还在，而且内容不是升级前的样子`,
        };
      }
      continue;
    }
    // M（还有 T 类型变化）：必须逐字节等于目标提交里的内容。
    if (!fs.existsSync(file)) {
      return { ok: false, added: [], reason: `${entry.path} 在合并里是被修改的，但工作树里已经没有了` };
    }
    needHash.push(entry);
  }

  const expected = new Map<string, string>();
  for (const batch of chunk(needHash, VERIFY_BATCH)) {
    const res = git(['rev-parse', ...batch.map((entry) => `${target}:${entry.path}`)], {
      cwd: targetDir,
      timeout: 60000,
    });
    if (res.code !== 0) {
      const bad = res.stderr || res.stdout;
      return { ok: false, added: [], reason: `取目标提交里的文件内容失败：${bad || '未知错误'}` };
    }
    const lines = res.stdout.split('\n').map((line) => line.trim());
    for (let index = 0; index < batch.length; index += 1) {
      const sha = lines[index];
      if (!sha) return { ok: false, added: [], reason: `目标提交里查不到 ${batch[index]!.path} 的内容` };
      expected.set(batch[index]!.path, sha);
    }
  }

  for (const batch of chunk(needHash, VERIFY_BATCH)) {
    const res = git(['hash-object', '--', ...batch.map((entry) => entry.path)], {
      cwd: targetDir,
      timeout: 60000,
    });
    if (res.code !== 0) {
      return { ok: false, added: [], reason: `算工作树里文件的内容失败：${res.stderr || res.stdout || '未知错误'}` };
    }
    const lines = res.stdout.split('\n').map((line) => line.trim());
    for (let index = 0; index < batch.length; index += 1) {
      const entry = batch[index]!;
      if (lines[index] !== expected.get(entry.path)) {
        return {
          ok: false,
          added: [],
          reason:
            `${entry.path} 的内容既不是升级前的版本，也不是这次要合并进去的版本——` +
            '这说明工作树里有你自己的改动，不能当成中断现场丢掉',
        };
      }
    }
  }

  return { ok: true, added };
}

export interface MergeResidueOutcome {
  /** 已挪进回收目录的路径。 */
  moved: string[];
  /** 回收目录（有东西挪走时才有值）。 */
  dir?: string;
  /** 认不出是哪来的未跟踪文件：它们会挡住合并，交给调用方拒绝并说明。 */
  blocking: string[];
}

/**
 * 把「中断的合并写出来的新文件」挪到一边，合并才能继续。
 *
 * 为什么这些文件一定不是用户的：`verifyHalfMerge()` 已经逐个核对过内容，只有目标提交新增的路径才会进来。
 * 即便如此也不删——只**改名挪进** `.tmp-pibot-recovery-<stamp>/`（`.tmp-*` 已被 `.gitignore` 忽略），
 * 报告里告诉用户它在哪。用户在那几秒里手快新建的同名文件，也还在这个目录里能找回来。
 */
export function clearMergeResidue(input: {
  targetDir: string;
  residue: readonly string[];
  now?: () => number;
}): MergeResidueOutcome {
  const { targetDir, residue } = input;
  if (residue.length === 0) return { moved: [], blocking: [] };
  const stamp = new Date((input.now ?? Date.now)()).toISOString().replace(/[:.]/g, '-');
  const dir = path.join(targetDir, `.tmp-pibot-recovery-${stamp}`);
  const moved: string[] = [];
  const blocking: string[] = [];
  for (const name of residue) {
    const source = path.join(targetDir, name);
    const dest = path.join(dir, name);
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(source, dest);
      moved.push(name);
    } catch {
      blocking.push(name);
    }
  }
  return { moved, blocking, ...(moved.length > 0 ? { dir } : {}) };
}

/** 手工步骤：自动恢复做不下去时，这几句必须能让用户照做。 */
export function manualGitRecoverySteps(targetDir: string, fromCommit: string): string {
  return (
    `手动步骤：① 在 ${targetDir} 执行 git rev-parse --absolute-git-dir，进那个目录 rm -f index.lock；` +
    `② 回到 ${targetDir} 执行 git reset --hard ${fromCommit}；` +
    '③ 再点一次升级。'
  );
}

/**
 * 恢复「合并写了一半」的工作树：先做一条 stash 快照，再 `reset --hard` 回 `fromCommit`。
 *
 * 调用方必须已经用 `verifyHalfMerge()` 确认过内容全部对得上——这个函数只负责动手，不做判断。
 */
export function restoreHalfMergedWorktree(input: {
  targetDir: string;
  base: string;
  residue: readonly string[];
  git: typeof execGit;
  now?: () => number;
}): { ok: boolean; message: string; stashCommit?: string; residueDir?: string; leftover: string[] } {
  const { targetDir, base, git } = input;
  const notes: string[] = [];

  // 先把现场做一条 stash：合并写出来的半成品不值得留，但万一那几秒里真有用户动过的文件，这条还能找回来。
  // `git stash create` 只造 commit 不入栈；`stash store` 才让它出现在 `git stash list` 里，且不碰工作树。
  let stashCommit: string | undefined;
  const created = git(['stash', 'create'], { cwd: targetDir, timeout: 60000 });
  const createdSha = created.code === 0 ? created.stdout.split('\n')[0]!.trim() : '';
  if (createdSha) {
    const stored = git(
      ['stash', 'store', '-m', `pi-bot 升级中断自动恢复前的现场 (${base.slice(0, 7)})`, createdSha],
      { cwd: targetDir, timeout: 60000 },
    );
    if (stored.code === 0) stashCommit = createdSha;
  }

  const reset = git(['reset', '--hard', base], { cwd: targetDir, timeout: 120000 });
  if (reset.code !== 0) {
    return {
      ok: false,
      message:
        `把工作树退回 ${base.slice(0, 7)} 失败：${reset.stderr || reset.stdout || '未知错误'}。` +
        manualGitRecoverySteps(targetDir, base.slice(0, 7)),
      ...(stashCommit ? { stashCommit } : {}),
      leftover: [],
    };
  }
  notes.push(`工作树已退回升级前的 ${base.slice(0, 7)}（上一次升级的 git merge --ff-only 合并中途被打断，新版本的文件只写了一半）`);
  if (stashCommit) {
    notes.push(`恢复前的现场留在 stash（${stashCommit.slice(0, 7)}，git stash list 可见）`);
  }

  const residue = clearMergeResidue({ targetDir, residue: input.residue, now: input.now });
  if (residue.moved.length > 0) {
    notes.push(
      `${residue.moved.length} 个合并写出来的新文件已挪到 ${residue.dir}（不删：万一里面有你自己的东西，能从这里拿回来）`,
    );
  }
  if (residue.blocking.length > 0) {
    return {
      ok: false,
      message:
        `合并写出来的 ${residue.blocking.slice(0, 5).join('、')} 挪不开，它们会挡住这次合并。` +
        manualGitRecoverySteps(targetDir, base.slice(0, 7)),
      ...(stashCommit ? { stashCommit } : {}),
      ...(residue.dir ? { residueDir: residue.dir } : {}),
      leftover: residue.blocking,
    };
  }

  const status = git(['status', '--porcelain'], { cwd: targetDir });
  const leftover =
    status.code === 0
      ? porcelainEntries(status.stdout)
          .filter((entry) => entry.kind === 'untracked')
          .map((entry) => entry.path)
      : [];
  return {
    ok: true,
    message: notes.join('；'),
    ...(stashCommit ? { stashCommit } : {}),
    ...(residue.dir ? { residueDir: residue.dir } : {}),
    leftover,
  };
}

export interface HalfMergePlanInput {
  targetDir: string;
  /** `interruptionEvidence()` 给出的起点；`undefined` = 没有「上次升级合并中途被打断」的证据。 */
  fromCommit: string | undefined;
  git: typeof execGit;
}

export type HalfMergePlan =
  | { kind: 'none'; message: '' }
  /** 证据成立：等 fetch 之后拿到目标 ref，就能核对并恢复。 */
  | { kind: 'candidate'; base: string; fromCommit: string; message: string }
  /** 有残留迹象但证据不足：不动工作树。 */
  | { kind: 'refused'; message: string };

/**
 * 脏工作树时先问一句：这是「升级自己写了一半」，还是「用户真改了代码」？
 *
 * 只有证据成立才返回 `candidate`，而且它只是**候选**——真正的核对要等 fetch 拿到目标 ref 之后
 * （`verifyHalfMerge`）。这里不做任何写操作。
 */
export function planHalfMerge(input: HalfMergePlanInput): HalfMergePlan {
  const fromCommit = input.fromCommit;
  const head = input.git(['rev-parse', 'HEAD'], { cwd: input.targetDir });
  const headSha = head.code === 0 ? head.stdout.split('\n')[0]!.trim() : '';
  if (!fromCommit) {
    return { kind: 'none', message: '' };
  }
  if (!headSha) {
    return {
      kind: 'refused',
      message:
        `盘上的记录说上一次升级的合并中途被打断（记的起点 ${fromCommit}），但读不出当前 HEAD，` +
        `没法判断该退回哪里。${manualGitRecoverySteps(input.targetDir, fromCommit)}`,
    };
  }
  if (!headSha.toLowerCase().startsWith(fromCommit.toLowerCase())) {
    // HEAD 已经不是那次升级的起点了：要么合并最后成功了（只是报告没来得及写），要么这棵树后来又被
    // 动过。两种都不该 reset —— 工作树里的改动不一定是这次合并写的。
    return {
      kind: 'refused',
      message:
        `盘上的记录说上一次升级的合并中途被打断（起点 ${fromCommit}），但当前 HEAD 已经是 ` +
        `${headSha.slice(0, 7)}，两者对不上，所以不会自动退回。` +
        `如果工作树里确实有半截代码，${manualGitRecoverySteps(input.targetDir, fromCommit)}` +
        '；如果是你自己改的代码，保存后重试即可。',
    };
  }
  return {
    kind: 'candidate',
    base: headSha,
    fromCommit,
    message: `盘上的记录显示上一次升级的 git merge --ff-only 合并中途被打断（起点 ${fromCommit}）`,
  };
}

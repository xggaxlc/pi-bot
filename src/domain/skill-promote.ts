import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS, botSkillsDir } from '../config.js';
import { SKILL_FILES_MAX, SKILL_NAME_MAX, SKILL_NAME_PATTERN, SKILL_SAVE_MAX_BYTES, SKILL_TEMP_PREFIX } from './skill-save.js';
import { agentsSkillsDir, SKILL_FILE_MAX_BYTES, SKILL_FILE_MAX_SEGMENTS } from './skills.js';

/**
 * `skill_promote` (K-e / D219): copy one of this bot's private skills into the instance-shared root
 * `{data-dir}/skills`, which every bot on this instance reads (below its own private skills, above `~/.agents/skills`).
 *
 * Two steps:
 *   - `precheckPromote` — read-only, optionally runs before the approval card when `skill.promote` resolves to `ask`:
 *     an invalid name, a skill missing from the private root, a symlink, a limit, or a same-named shared skill without
 *     `overwrite` fails here, so the user is not asked to approve a call that would only be refused. It writes nothing.
 *   - `promotePrivateSkill` — runs when execution is authorized (policy `allow`, background `auto_allow`, or user
 *     approval). It repeats every check (the disk may have changed while the card was open), then backs up and writes.
 *
 * Rules, all from D219:
 *   - Copy, never move: the private directory stays exactly as it was. This bot keeps preferring its private copy.
 *   - Only a skill that already lives in this bot's private root, copied whole (`SKILL.md` + helpers).
 *   - The shared root or the target being a symlink is refused before any write.
 *   - A same-named shared skill needs `overwrite: true`; without it nothing on disk changes. With it, the old
 *     directory is first moved to `{data-dir}/skill-backups/promote/<name>-<timestamp>/` — outside every skill
 *     root, so a backup is never discovered as a skill — and only then replaced.
 *   - `~/.agents/skills` is never written: an instance-shared skill of the same name simply wins the name.
 */

/** Sub-directory of `PATHS.skillBackups` for directories `skill_promote --overwrite` replaced. */
export const PROMOTE_BACKUP_DIR = 'promote';
/** Staging lives next to the backups (same filesystem as the shared root, never scanned as a skill root). */
const STAGING_DIR = '.staging';
/** Never part of a skill, at any depth (same set the K-b listing skips). */
const SKIP = new Set(['.git', 'node_modules']);

export interface SkillPromoteInput {
  name: string;
  overwrite?: boolean;
}

export type SkillPromoteFailure =
  | 'invalid-name'
  | 'missing'
  | 'symlink'
  | 'outside'
  | 'too-many-files'
  | 'file-too-large'
  | 'too-large'
  | 'exists'
  | 'write-failed';

/** What a replace changed, by relative path. A log of names, never of content. */
export interface SkillPromoteChanges {
  added: string[];
  changed: string[];
  removed: string[];
  unchanged: number;
}

export type SkillPromoteResult =
  | {
      ok: true;
      name: string;
      /** The private directory that was copied (left untouched). */
      source: string;
      /** The instance-shared directory that now holds the copy. */
      dir: string;
      /** Relative paths copied, sorted. */
      files: string[];
      /** `true` when a same-named shared skill was replaced (`overwrite: true`). */
      replaced: boolean;
      /** Where the replaced shared directory was moved; only set when `replaced`. */
      backup?: string;
      /** Only set when `replaced`. */
      changes?: SkillPromoteChanges;
      /** `~/.agents/skills` has a skill of this name; the instance-shared copy now wins it (agents untouched). */
      shadowsAgents: boolean;
    }
  | { ok: false; reason: SkillPromoteFailure; message: string };

type Failure = Extract<SkillPromoteResult, { ok: false }>;
const fail = (reason: SkillPromoteFailure, message: string): Failure => ({ ok: false, reason, message });

/** One file of the private skill, read once so the copy and the diff use the same bytes. */
interface SourceFile {
  path: string;
  content: Buffer;
}

/** What the read-only checks found: everything the write needs, or why there is nothing to approve. */
type Checked =
  | { ok: true; name: string; source: string; files: SourceFile[]; sharedRoot: string; target: string; targetExists: boolean }
  | Failure;

/**
 * The read-only part of a promote, run before the approval card when `skill.promote` resolves to `ask`. Reads the private skill and `lstat`s the
 * shared root / target; never creates, moves or removes anything. `ok: true` means "worth asking the user".
 */
export function precheckPromote(input: SkillPromoteInput & { botId: string }): { ok: true } | Failure {
  const checked = check(input);
  return checked.ok ? { ok: true } : checked;
}

export function promotePrivateSkill(input: SkillPromoteInput & { botId: string; now?: Date }): SkillPromoteResult {
  const checked = check(input);
  if (checked.ok === false) return checked;
  const { name, source, files, sharedRoot, target, targetExists } = checked;

  const now = input.now ?? new Date();
  const backupsRoot = PATHS.skillBackups;
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const staging = path.join(backupsRoot, STAGING_DIR, `${name}-${stamp}-${crypto.randomBytes(3).toString('hex')}`);

  // ---- stage the copy outside every skill root, so a half-written copy is never discovered.
  try {
    for (const file of files) {
      const destination = path.join(staging, ...file.path.split('/'));
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, file.content);
    }
  } catch (error) {
    removeQuietly(staging);
    removeEmptyQuietly(path.join(backupsRoot, STAGING_DIR));
    removeEmptyQuietly(backupsRoot);
    return fail('write-failed', `写入暂存目录失败：${errorText(error)}。实例共享技能根未改动。`);
  }

  let backup: string | undefined;
  let changes: SkillPromoteChanges | undefined;
  try {
    fs.mkdirSync(sharedRoot, { recursive: true });
    if (targetExists) {
      changes = diff(readTree(target), files);
      backup = uniquePath(path.join(backupsRoot, PROMOTE_BACKUP_DIR, `${name}-${stamp}`));
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.renameSync(target, backup); // the backup: the old directory, moved whole, before anything replaces it
    }
    try {
      fs.renameSync(staging, target);
    } catch (error) {
      if (backup) fs.renameSync(backup, target); // put the old shared skill back exactly where it was
      throw error;
    }
  } catch (error) {
    removeQuietly(staging);
    return fail('write-failed', `写入实例共享技能根失败：${errorText(error)}。已有的共享技能未改动。`);
  }
  removeEmptyQuietly(path.join(backupsRoot, STAGING_DIR));
  removeEmptyQuietly(backupsRoot); // a first promote with nothing to back up leaves no empty directory behind

  const agentsDir = path.join(agentsSkillsDir(), name);
  const shadowsAgents = fs.existsSync(path.join(agentsDir, 'SKILL.md')) && realpathOrUndefined(agentsDir) !== realpathOrUndefined(target);

  return {
    ok: true,
    name,
    source,
    dir: target,
    files: files.map((file) => file.path),
    replaced: targetExists,
    ...(backup ? { backup } : {}),
    ...(changes ? { changes } : {}),
    shadowsAgents,
  };
}

/** Every check of a promote, read-only (`lstat` / `readdir` / `readFile`); shared by the precheck and the write. */
function check(input: SkillPromoteInput & { botId: string }): Checked {
  const name = (input.name ?? '').trim();
  if (name.length > SKILL_NAME_MAX || !SKILL_NAME_PATTERN.test(name)) {
    return fail(
      'invalid-name',
      `技能名「${name}」不合法：只允许小写字母、数字和单个连字符（^[a-z0-9]+(-[a-z0-9]+)*$），1–${SKILL_NAME_MAX} 个字符。`,
    );
  }

  // ---- source: a real directory in this bot's own private root.
  const privateRoot = botSkillsDir(input.botId);
  const privateRootLink = lstat(privateRoot);
  if (!privateRootLink) return fail('missing', `本 Bot 的私有技能里没有 ${name}，只能提升私有技能。`);
  if (privateRootLink.isSymbolicLink()) return fail('symlink', `私有技能根 ${privateRoot} 是符号链接，拒绝提升。`);
  const source = path.join(privateRoot, name);
  const sourceLink = lstat(source);
  if (!sourceLink || !sourceLink.isDirectory() && !sourceLink.isSymbolicLink()) {
    return fail('missing', `本 Bot 的私有技能里没有 ${name}，只能提升私有技能。`);
  }
  if (sourceLink.isSymbolicLink()) return fail('symlink', `私有技能目录 ${source} 是符号链接，拒绝提升。`);
  const skillFileLink = lstat(path.join(source, 'SKILL.md'));
  if (!skillFileLink || !skillFileLink.isFile()) {
    return fail('missing', `私有技能 ${name} 没有 SKILL.md（或它不是普通文件），不能提升。`);
  }

  const collected = collect(source);
  if (collected.ok === false) return collected;
  const files = collected.files;

  // ---- target: the instance-shared root, never a symlink, never ~/.agents/skills.
  const sharedRoot = PATHS.skills;
  const sharedRootLink = lstat(sharedRoot);
  if (sharedRootLink?.isSymbolicLink()) return fail('symlink', `实例共享技能根 ${sharedRoot} 是符号链接，拒绝写入。`);
  if (sharedRootLink && !sharedRootLink.isDirectory()) return fail('outside', `实例共享技能根 ${sharedRoot} 不是目录，拒绝写入。`);
  const target = path.join(sharedRoot, name);
  const targetLink = lstat(target);
  if (targetLink?.isSymbolicLink()) return fail('symlink', `目标目录 ${target} 是符号链接，拒绝写入。`);
  if (targetLink && !targetLink.isDirectory()) return fail('outside', `目标 ${target} 存在但不是目录，拒绝写入。`);
  if (targetLink && input.overwrite !== true) {
    return fail('exists', `实例共享技能里已有 ${name}；要覆盖请传 overwrite: true（旧版会先备份到技能目录以外）。磁盘未改动。`);
  }
  return { ok: true, name, source, files, sharedRoot, target, targetExists: Boolean(targetLink) };
}

/**
 * Every file of the private skill, with the same limits `skill_save` puts on what it writes (D159): helpers ≤ 20,
 * each ≤ 64KB, ≤ 8 segments deep, everything ≤ 256KB. A symlink anywhere inside is refused rather than skipped,
 * so the shared copy is never silently missing a file.
 */
function collect(source: string): { ok: true; files: SourceFile[] } | Failure {
  const files: SourceFile[] = [];
  let total = 0;
  const walk = (dir: string, prefix: string, depth: number): Failure | undefined => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (SKIP.has(entry.name) || entry.name.startsWith(SKILL_TEMP_PREFIX)) continue;
      const absolute = path.join(dir, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) return fail('symlink', `技能里的 ${relative} 是符号链接，拒绝提升（共享副本不能缺文件）。`);
      if (entry.isDirectory()) {
        if (depth >= SKILL_FILE_MAX_SEGMENTS) return fail('too-many-files', `${relative} 超过 ${SKILL_FILE_MAX_SEGMENTS} 层，拒绝提升。`);
        const nested = walk(absolute, relative, depth + 1);
        if (nested) return nested;
        continue;
      }
      if (!entry.isFile()) continue;
      const content = fs.readFileSync(absolute);
      if (relative !== 'SKILL.md' && content.length > SKILL_FILE_MAX_BYTES) {
        return fail('file-too-large', `文件「${relative}」${content.length} 字节，超过 ${SKILL_FILE_MAX_BYTES} 字节上限。`);
      }
      total += content.length;
      files.push({ path: relative, content });
    }
    return undefined;
  };
  try {
    const failed = walk(source, '', 1);
    if (failed) return failed;
  } catch (error) {
    return fail('missing', `读取私有技能失败：${errorText(error)}。`);
  }
  const helpers = files.filter((file) => file.path !== 'SKILL.md').length;
  if (helpers > SKILL_FILES_MAX) return fail('too-many-files', `同目录文件有 ${helpers} 个，超过 ${SKILL_FILES_MAX} 个上限。`);
  if (total > SKILL_SAVE_MAX_BYTES) return fail('too-large', `技能合计 ${total} 字节，超过 ${SKILL_SAVE_MAX_BYTES} 字节上限。`);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ok: true, files };
}

/** Relative path → sha256 of every regular file under `dir` (symlinks are not followed). For the change summary. */
function readTree(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (current: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(absolute, relative);
      else if (entry.isFile()) out.set(relative, sha(fs.readFileSync(absolute)));
    }
  };
  walk(dir, '');
  return out;
}

function diff(before: Map<string, string>, after: readonly SourceFile[]): SkillPromoteChanges {
  const changes: SkillPromoteChanges = { added: [], changed: [], removed: [], unchanged: 0 };
  const next = new Set(after.map((file) => file.path));
  for (const file of after) {
    const old = before.get(file.path);
    if (old === undefined) changes.added.push(file.path);
    else if (old !== sha(file.content)) changes.changed.push(file.path);
    else changes.unchanged += 1;
  }
  for (const old of [...before.keys()].sort()) if (!next.has(old)) changes.removed.push(old);
  return changes;
}

function sha(content: Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/** Two promotes of the same name in the same millisecond still get two backups. */
function uniquePath(base: string): string {
  if (!fs.existsSync(base)) return base;
  for (let i = 2; ; i += 1) {
    const candidate = `${base}-${i}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
}

function lstat(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target);
  } catch {
    return undefined;
  }
}

function realpathOrUndefined(target: string): string | undefined {
  try {
    return fs.realpathSync(target);
  } catch {
    return undefined;
  }
}

function removeQuietly(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // staging only: nothing outside it is ever removed here
  }
}

function removeEmptyQuietly(dir: string): void {
  try {
    fs.rmdirSync(dir);
  } catch {
    // not empty (a concurrent promote is staging) or already gone
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The `skill_events` summary for one successful promote (op `promote`): names, counts and the backup path only —
 * never the body (same rule as `skill_save`'s row, D159). The DB column keeps 200 characters.
 */
export function promoteAuditSummary(result: Extract<SkillPromoteResult, { ok: true }>): string {
  const parts = [`提升技能 ${result.name} 到实例共享：复制 ${result.files.length} 个文件，私有副本保留`];
  if (result.replaced && result.changes) {
    const { added, changed, removed, unchanged } = result.changes;
    parts.push(`覆盖同名共享技能（新增 ${added.length}、修改 ${changed.length}、删除 ${removed.length}、未变 ${unchanged}），旧版备份到 ${result.backup}`);
  }
  if (result.shadowsAgents) parts.push('~/.agents/skills 的同名技能被盖住（未改动）');
  return parts.join('；');
}

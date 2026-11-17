import fs from 'node:fs';
import path from 'node:path';
import { botSkillsDir } from '../config.js';
import { collapseWhitespace, isSkillRelativePath, skillRootPaths, SKILL_FILE_MAX_BYTES } from './skills.js';

/**
 * `skill_save` (K-d, `docs/archive/refactor/04-spec-skills.md` §4): the one write path into the bot's own skills
 * directory.
 *
 * The skill directory is the user's disk. Everything about a save is checked before the first byte is
 * written — name, limits, symlinks, realpath — and a save that fails halfway removes only the files it just
 * created, so a broken tool call cannot eat an existing skill. There is no `skill_delete` and no write to
 * either shared root (`{data-dir}/skills`, `~/.agents/skills`): a shared skill of the same name stays untouched, the
 * private copy just wins the name. Copying a private skill into the instance-shared root is `skill-promote.ts`.
 */

/** Skill directory names are slugs: lowercase a-z, digits, single dashes, 1–64 characters. */
export const SKILL_NAME_MAX = 64;
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** Body size in characters (the same unit the prompt budget uses), not bytes. */
export const SKILL_BODY_MAX_CHARS = 32_000;
/** The folded description; it becomes one clipped index line, so it stays short. */
export const SKILL_DESCRIPTION_MAX = 300;
/** Helper files per save. */
export const SKILL_FILES_MAX = 20;
/** Everything one save writes, in bytes (body + helpers). */
export const SKILL_SAVE_MAX_BYTES = 256 * 1024;

export interface SkillSaveFile {
  path: string;
  content: string;
}

export interface SkillSaveInput {
  name: string;
  description: string;
  body: string;
  files?: SkillSaveFile[];
  overwrite?: boolean;
}

export type SkillSaveFailure =
  | 'invalid-name'
  | 'description-too-long'
  | 'body-too-large'
  | 'too-many-files'
  | 'invalid-file'
  | 'file-too-large'
  | 'too-large'
  | 'symlink'
  | 'outside'
  | 'exists'
  | 'write-failed';

export type SkillSaveResult =
  | {
      ok: true;
      name: string;
      /** Absolute directory that now holds the skill. */
      dir: string;
      /** `false` when this save replaced an existing private `SKILL.md`. */
      created: boolean;
      /** Relative paths written, `SKILL.md` last — the order they hit the disk. */
      written: string[];
      /** A same-named shared skill exists; the private copy is what this bot's index will use. */
      overridesShared: boolean;
    }
  | { ok: false; reason: SkillSaveFailure; message: string };

type SkillSaveFailureResult = Extract<SkillSaveResult, { ok: false }>;

const fail = (reason: SkillSaveFailure, message: string): SkillSaveFailureResult => ({ ok: false, reason, message });

/**
 * Write one skill into `bots/<botId>/skills/<name>/`.
 *
 * Order matters: helpers first, `SKILL.md` last. A half-written skill is therefore invisible to discovery
 * (a directory without `SKILL.md` is skipped), and the rollback below removes what this call created.
 */
export function savePrivateSkill(input: SkillSaveInput & { botId: string }): SkillSaveResult {
  const validated = validate(input);
  if (validated.ok === false) return validated;
  const { name, description, body, files } = validated;

  const root = botSkillsDir(input.botId);
  // The root itself must be a real directory: a symlinked skills root would let a save land outside the bot.
  const rootLink = lstat(root);
  if (rootLink?.isSymbolicLink()) return fail('symlink', `私有技能根 ${root} 是符号链接，拒绝写入。`);

  const dir = path.join(root, name);
  const dirLink = lstat(dir);
  if (dirLink?.isSymbolicLink()) return fail('symlink', `目标目录 ${dir} 是符号链接，拒绝写入。`);
  const realRoot = rootLink ? fs.realpathSync(root) : path.resolve(root);
  if (dirLink) {
    const realDir = realpathOrUndefined(dir);
    const expected = path.join(realRoot, name);
    if (!realDir || realDir !== expected) {
      return fail('outside', `目标目录解析后是 ${realDir ?? '（无法解析）'}，不是 ${expected}，拒绝写入。`);
    }
  }

  const skillFile = path.join(dir, 'SKILL.md');
  const skillExisted = fs.existsSync(skillFile);
  if (skillExisted && input.overwrite !== true) {
    return fail('exists', `技能 ${name} 已有私有 SKILL.md；要覆盖请传 overwrite: true（没点名的旧文件不会被删）。`);
  }

  // Any shared source counts (D219 + builtin): `{data-dir}/skills`, `~/.agents/skills`, or repo `skills/`.
  const roots = skillRootPaths(input.botId);
  const overridesShared = [roots.shared, roots.agents, roots.builtin].some((sharedRoot) => {
    const sharedDir = path.join(sharedRoot, name);
    return fs.existsSync(path.join(sharedDir, 'SKILL.md')) && realpathOrUndefined(sharedDir) !== realpathOrUndefined(dir);
  });

  const content = renderSkillFile({ name, description, body, botId: input.botId });

  // ---- write: helpers first, SKILL.md last, remembering exactly what this call created.
  const created: string[] = [];
  const createdDirs: string[] = [];
  const written: string[] = [];
  try {
    ensureDir(dir, createdDirs);
    for (const file of files) {
      const target = path.join(dir, ...file.path.split('/'));
      ensureDir(path.dirname(target), createdDirs);
      if (!fs.existsSync(target)) created.push(target);
      writeAtomic(target, file.content);
      written.push(file.path);
    }
    if (!skillExisted) created.push(skillFile);
    writeAtomic(skillFile, content);
    written.push('SKILL.md');
  } catch (error) {
    for (const file of created.reverse()) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // ENOTDIR and friends: the path was never a file (its parent is a file), so there is nothing to remove.
      }
    }
    for (const dirPath of createdDirs.reverse()) {
      try {
        fs.rmdirSync(dirPath);
      } catch {
        // not empty (somebody else's file landed in it): leave it, it is still a valid directory
      }
    }
    return fail('write-failed', `写入失败：${errorText(error)}。本次新建的文件已删除，已有文件未改动。`);
  }

  return { ok: true, name, dir, created: !skillExisted, written, overridesShared };
}

/** All the size / shape rules, before anything touches the disk. */
function validate(
  input: SkillSaveInput,
): { ok: true; name: string; description: string; body: string; files: SkillSaveFile[] } | SkillSaveFailureResult {
  const name = (input.name ?? '').trim();
  if (name.length > SKILL_NAME_MAX || !SKILL_NAME_PATTERN.test(name)) {
    return fail(
      'invalid-name',
      `技能名「${name}」不合法：只允许小写字母、数字和单个连字符（^[a-z0-9]+(-[a-z0-9]+)*$），1–${SKILL_NAME_MAX} 个字符。`,
    );
  }

  const description = collapseWhitespace(input.description ?? '');
  if (description.length > SKILL_DESCRIPTION_MAX) {
    return fail('description-too-long', `描述折叠后 ${description.length} 字，超过 ${SKILL_DESCRIPTION_MAX} 字上限。`);
  }

  const body = input.body ?? '';
  if (body.length > SKILL_BODY_MAX_CHARS) {
    return fail('body-too-large', `正文 ${body.length} 字，超过 ${SKILL_BODY_MAX_CHARS} 字上限。`);
  }

  const files = input.files ?? [];
  if (files.length > SKILL_FILES_MAX) {
    return fail('too-many-files', `files 有 ${files.length} 个，超过 ${SKILL_FILES_MAX} 个上限。`);
  }

  let total = Buffer.byteLength(body, 'utf-8');
  const seen = new Set<string>();
  for (const file of files) {
    const filePath = (file.path ?? '').trim();
    if (!isSkillRelativePath(filePath)) {
      return fail(
        'invalid-file',
        `文件路径「${filePath}」不合法：必须是技能目录内的相对路径，不能含 .. / \\ 或空字节，最多 8 段。`,
      );
    }
    if (path.posix.basename(filePath).toLowerCase() === 'skill.md') {
      return fail('invalid-file', `文件「${filePath}」是 SKILL.md：技能正文只从 body 参数写。`);
    }
    if (seen.has(filePath)) return fail('invalid-file', `文件「${filePath}」重复出现。`);
    seen.add(filePath);
    const bytes = Buffer.byteLength(file.content ?? '', 'utf-8');
    if (bytes > SKILL_FILE_MAX_BYTES) {
      return fail('file-too-large', `文件「${filePath}」${bytes} 字节，超过 ${SKILL_FILE_MAX_BYTES} 字节上限。`);
    }
    total += bytes;
  }
  if (total > SKILL_SAVE_MAX_BYTES) {
    return fail('too-large', `本次写入合计 ${total} 字节，超过 ${SKILL_SAVE_MAX_BYTES} 字节上限。`);
  }

  return { ok: true, name, description, body, files };
}

/**
 * The file this tool writes. `name` / `description` / `origin` / `updated` only — never `hidden`: a skill
 * that can hide itself from the index is a skill the user cannot find. Values are JSON-quoted, which is a
 * valid YAML double-quoted scalar, so a `:`, `#` or quote in the description cannot break the frontmatter.
 */
export function renderSkillFile(input: { name: string; description: string; body: string; botId: string }): string {
  const updated = new Date().toISOString().slice(0, 10);
  const frontmatter = [
    '---',
    `name: ${input.name}`,
    `description: ${JSON.stringify(input.description)}`,
    `origin: ${JSON.stringify(`bot:${input.botId}`)}`,
    `updated: ${JSON.stringify(updated)}`,
    '---',
    '',
    input.body.replace(/\s+$/, ''),
    '',
  ].join('\n');
  return frontmatter;
}

/**
 * Temp name a save writes before renaming over the real file. The listing skips this prefix (`skills.ts`), so
 * a concurrent `skill_read` on another session cannot advertise half a script as a helper.
 */
export const SKILL_TEMP_PREFIX = '.kbd-save-';

/**
 * Write-then-`rename`: another session reading the same skill directory sees either the old file or the new
 * one, never a half-written one. Rename is atomic within a filesystem, and both paths are in the same dir.
 */
function writeAtomic(target: string, content: string): void {
  const temp = path.join(
    path.dirname(target),
    `${SKILL_TEMP_PREFIX}${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  try {
    fs.writeFileSync(temp, content, 'utf-8');
    fs.renameSync(temp, target);
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // the temp file was never created, or is already gone
    }
    throw error;
  }
}

/** `mkdirSync` that records which directories it actually created, so a rollback can remove just those. */
function ensureDir(dir: string, createdDirs: string[]): void {
  if (fs.existsSync(dir)) return;
  const parent = path.dirname(dir);
  if (parent !== dir) ensureDir(parent, createdDirs);
  try {
    fs.mkdirSync(dir);
    createdDirs.push(dir);
  } catch (error) {
    // Lost a race with another writer: the directory now exists, which is all we wanted.
    if (!fs.existsSync(dir)) throw error;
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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

import fs from 'node:fs';
import path from 'node:path';
import { PATHS, botHome, ensureDir } from '../config.js';
import { createLogger } from '../log.js';
import { readYaml, writeYaml } from '../util/files.js';
import type { BotConfig, WorkspaceConfig } from './types.js';

const log = createLogger('store');

/**
 * A request tried to mount a workspace that does not exist — neither an id nor the directory of one. Routes answer
 * 400 instead of storing it: an unknown value in `bot.yaml` is exactly the bug this refusal replaces.
 */
export class WorkspaceRefInvalidError extends Error {
  constructor(readonly workspaceRef: string) {
    super(`请选择已有工作目录：「${workspaceRef}」既不是工作目录 id，也不是任何工作目录的路径`);
    this.name = 'WorkspaceRefInvalidError';
  }
}

/** Minimal store surface needed to resolve workspace references and bot working directories. */
export interface WorkspaceLookup {
  getWorkspace(id: string): WorkspaceConfig | undefined;
  listWorkspaces(): WorkspaceConfig[];
}

/** Generate a URL/filename-safe lowercase slug, falling back to a short random fingerprint when empty. */
export function slug(value: string, prefix = 'bot'): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (cleaned) {
    return cleaned.slice(0, 40);
  }

  // 纯中文或过滤后为空：自动生成基于短指纹的纯英数规范 ID（如 bot-k8x2 或基于模板如 dev-7a3b）
  const safePrefix =
    prefix
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'bot';

  const fingerprint = Math.random().toString(36).slice(2, 6);
  return `${safePrefix}-${fingerprint}`;
}

/** Allocate a unique id derived from `base` that is not in `taken`. */
export function uniqueId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

function expandHomePath(value: string): string {
  return value.replace(/^~(?=$|\/)/, process.env.HOME ?? '');
}

/**
 * Absolute, symlink-free form of a path: `realpath` when it exists, a normalised absolute path otherwise. Both sides
 * of a workspace comparison go through here, so `~/repos/x/`, a symlink to it and its target compare equal.
 */
export function canonicalPath(value: string): string {
  const expanded = expandHomePath(value.trim());
  const resolved = path.resolve(expanded);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** The workspace whose directory is the one `value` names, if any. */
export function matchWorkspaceByPath(
  workspaces: readonly WorkspaceConfig[],
  value: string,
): WorkspaceConfig | undefined {
  const target = canonicalPath(value);
  return workspaces.find((workspace) => canonicalPath(workspace.path) === target);
}

/** Bot id + `workspace` value already complained about: one line per bad value, not one per turn. */
const warnedWorkspaceRefs = new Set<string>();

/** Test hook: forget the warnings, so a case can assert "warned exactly once" on a fresh bot. */
export function resetWorkspaceRefWarnings(): void {
  warnedWorkspaceRefs.clear();
}

/**
 * The workspace a bot mounted, tolerating a `bot.yaml` that stores a **path** where an id belongs.
 *
 * `bot.yaml`'s `workspace` is the id of a file in `<data>/workspaces/`. Nine production bots had a path written there
 * instead (hand-edited files; the API used to accept anything), so `getWorkspace` found nothing and they silently ran
 * in their own home — no `AGENTS.md` from their repo, approvals judged against the wrong root, `send_file` rooted in
 * the wrong directory. Resolution is now id → path → nothing:
 *
 *   1. `workspace` is an existing workspace id → that workspace (the normal case);
 *   2. otherwise it names the directory of an existing workspace (realpath compare, so symlinks and a trailing slash
 *      still match) → that workspace;
 *   3. otherwise `undefined`: the caller falls back to the bot's own home and we warn **once** per bot+value, so a
 *      broken `bot.yaml` does not spam a line per turn.
 *
 * `resolveCwd` is the only caller, and every consumer of a working directory goes through it (T-b), so the agent cwd,
 * the instructions line, the approval root and `send_file` cannot disagree.
 */
export function resolveBotWorkspace(
  store: WorkspaceLookup,
  bot: Pick<BotConfig, 'id' | 'workspace'>,
): WorkspaceConfig | undefined {
  const ref = typeof bot.workspace === 'string' ? bot.workspace.trim() : '';
  if (!ref) return undefined;
  const byId = store.getWorkspace(ref);
  if (byId) return byId;
  const byPath = matchWorkspaceByPath(store.listWorkspaces(), ref);
  if (byPath) return byPath;
  const key = `${bot.id}\u0000${ref}`;
  if (!warnedWorkspaceRefs.has(key)) {
    warnedWorkspaceRefs.add(key);
    log.warn(
      `bot ${bot.id}: workspace「${ref}」不是已有工作目录的 id，也不是它的路径，回退到 Bot 自己的 home` +
        '（bot.yaml 应存工作目录 id；迁移：npm run migrate:workspace-refs）',
    );
  }
  return undefined;
}

/** Read all workspace configs stored under `<data>/workspaces/*.yaml`. */
export function listStoredWorkspaces(): WorkspaceConfig[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(PATHS.workspaces).filter((name) => name.endsWith('.yaml'));
  } catch {
    files = [];
  }
  return files
    .map((name) => readYaml<WorkspaceConfig | undefined>(path.join(PATHS.workspaces, name), undefined))
    .filter((workspace): workspace is WorkspaceConfig => workspace !== undefined && !!workspace.id);
}

/** Read a single stored workspace config by id. */
export function getStoredWorkspace(id: string): WorkspaceConfig | undefined {
  return listStoredWorkspaces().find((workspace) => workspace.id === id);
}

/** Persist a workspace config to `<data>/workspaces/<id>.yaml`. */
export function saveStoredWorkspace(workspace: WorkspaceConfig): WorkspaceConfig {
  writeYaml(path.join(PATHS.workspaces, `${workspace.id}.yaml`), workspace);
  return workspace;
}

/** Validate input directory and construct a new `WorkspaceConfig` with a unique id. */
export function buildWorkspaceConfig(
  input: { name: string; path: string; description?: string },
  existing: readonly WorkspaceConfig[],
): WorkspaceConfig {
  const resolved = path.resolve(expandHomePath(input.path));
  if (!fs.existsSync(resolved)) throw new Error(`目录不存在: ${resolved}`);

  let real: string;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    real = resolved;
  }

  const rootDir = path.parse(real).root;
  if (real === rootDir) {
    throw new Error(`工作目录不能为系统根目录: ${resolved}`);
  }

  let realDataDir: string;
  try {
    realDataDir = fs.existsSync(PATHS.data) ? fs.realpathSync(PATHS.data) : path.resolve(PATHS.data);
  } catch {
    realDataDir = path.resolve(PATHS.data);
  }

  if (real === realDataDir) {
    throw new Error(`工作目录不能为数据目录: ${resolved}`);
  }

  const relToData = path.relative(real, realDataDir);
  if (!relToData.startsWith('..') && !path.isAbsolute(relToData) && relToData !== '') {
    throw new Error(`工作目录不能为数据目录的父级目录: ${resolved}`);
  }

  const relFromData = path.relative(realDataDir, real);
  if (!relFromData.startsWith('..') && !path.isAbsolute(relFromData) && relFromData !== '') {
    throw new Error(`工作目录不能位于数据目录内部: ${resolved}`);
  }

  const taken = new Set(existing.map((workspace) => workspace.id));
  return {
    id: uniqueId(slug(input.name), taken),
    name: input.name,
    path: resolved,
    description: input.description ?? '',
    createdAt: Date.now(),
  };
}

/**
 * Validate a `workspace` value that came from a request and return the canonical value to persist: the workspace
 * **id**, or `null` for "no workspace".
 */
export function resolveWorkspaceRef(
  store: WorkspaceLookup,
  value: string | null | undefined,
  options: { current?: string | null } = {},
): string | null {
  const ref = typeof value === 'string' ? value.trim() : '';
  if (!ref) return null;
  if (ref === (options.current ?? '').trim()) return ref;
  if (store.getWorkspace(ref)) return ref;
  const byPath = matchWorkspaceByPath(store.listWorkspaces(), ref);
  if (byPath) return byPath.id;
  throw new WorkspaceRefInvalidError(ref);
}

/**
 * A bot's working directory: the workspace it mounted, otherwise **its own** home directory.
 *
 * Never a workspace it did not mount (C8-7 / G-2). A mounted workspace whose directory is gone still falls back to
 * the bot's own home.
 */
export function resolveBotCwd(store: WorkspaceLookup, bot: BotConfig): string {
  const workspace = resolveBotWorkspace(store, bot);
  if (workspace && fs.existsSync(workspace.path)) return workspace.path;
  ensureDir(botHome(bot.id));
  return botHome(bot.id);
}

import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir, resolvePort } from './config-data-dir.js';

export { resolveDataDir, resolvePort, DEFAULT_PORT, productionDataDir } from './config-data-dir.js';

/**
 * Every path the platform touches. The whole runtime state lives in the data directory, except
 * the pi-durable session database (`runtime.db`) which pi-durable owns exclusively.
 *
 * 数据目录解析在 {@link resolveDataDir}（`config-data-dir.ts`，无模块级副作用）。本模块加载时调用一次，
 * 赋给 {@link DATA_DIR} / {@link PATHS}。只读升级路径不要 import 本文件。
 */
export const DATA_DIR = resolveDataDir();

export const PATHS = {
  data: DATA_DIR,
  user: path.join(DATA_DIR, 'USER.md'),
  plugins: path.join(DATA_DIR, 'plugins.json'),
  mcp: path.join(DATA_DIR, 'mcp.json'),
  security: path.join(DATA_DIR, 'security.yaml'),
  /** Global runtime settings. Compaction lives here; bots may override it in `bot.yaml`. */
  settings: path.join(DATA_DIR, 'settings.yaml'),
  /** Global remote environments pool. */
  environments: path.join(DATA_DIR, 'environments.yaml'),
  bots: path.join(DATA_DIR, 'bots'),
  /** Named bot-list folders: a sidebar grouping only. */
  groups: path.join(DATA_DIR, 'groups.yaml'),
  workspaces: path.join(DATA_DIR, 'workspaces'),
  templates: path.join(DATA_DIR, 'templates'),
  /**
   * Instance-shared skills (D219): every bot on this instance sees them, below its own private skills and above
   * `~/.agents/skills`. Only `skill_promote` (after an approval) or the user by hand writes here.
   */
  skills: path.join(DATA_DIR, 'skills'),
  /**
   * Where `skill_promote --overwrite` parks the shared directory it replaces (D219). Deliberately **outside** every
   * skill root, so a backup is never discovered as a skill.
   */
  skillBackups: path.join(DATA_DIR, 'skill-backups'),
  /** pi-durable conversations, tasks, inboxes. One process owns this file. */
  runtimeDb: path.join(DATA_DIR, 'runtime.db'),
  /** Our own tables: task board, approvals, audit log. */
  botDb: path.join(DATA_DIR, 'bot.db'),
  /** Memory files mirror, memory change log, and the L2 recall index. Rebuildable at any time. */
  memoryDb: path.join(DATA_DIR, 'memory.db'),
  /** Feature extensions registry, controlled state, card projections, tail reminders, and entry telemetry. */
  extensionsDb: path.join(DATA_DIR, 'extensions.db'),
  /** Active user feature extensions (`<ext-id>/manifest.json` + code). */
  extensions: path.join(DATA_DIR, 'extensions'),
  /** Staging area for bot-authored extension drafts before apply. */
  extensionDrafts: path.join(DATA_DIR, 'extension-drafts'),
  /** Historical extension snapshots kept before overwrite upgrades. */
  extensionBackups: path.join(DATA_DIR, 'extension-backups'),
  /** Extension uninstall trash (`trash/extensions/<date>/<ext-id>/`), separated from bot trash. */
  extensionsTrash: path.join(DATA_DIR, 'trash', 'extensions'),
  /** Isolated per-bot secret vaults (`0o700` dir, `0o600` files); never mirrored into DBs or exports. */
  secrets: path.join(DATA_DIR, 'secrets'),
} as const;

export const DEFAULTS = {
  port: resolvePort(),
  /**
   * Tool rounds one run may take before it is cut off. A circuit breaker against a looping run, not a
   * budget for the workflow: keep it high enough that a long but productive task is never cut.
   */
  maxTurns: 200,
  /** Parallel tasks one bot may run. */
  /** PM → Dev → Tester → … chains deeper than this are refused. */
  maxDepth: 3,
  /**
   * Wall clock budget of one assigned task, minutes. Generous on purpose: a slow model may take hours
   * on one task, and this timer aborts the run when it fires.
   */
  taskTimeoutMin: 180,
  /** Approval requests older than this are treated as denied. */
  askTimeoutSec: 600,
} as const;

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function ensureLayout(): void {
  for (const dir of [
    PATHS.data,
    PATHS.bots,
    PATHS.workspaces,
    PATHS.templates,
    path.join(PATHS.templates, 'bots'),
  ]) {
    ensureDir(dir);
  }
  fs.mkdirSync(PATHS.secrets, { recursive: true, mode: 0o700 });
  fs.chmodSync(PATHS.secrets, 0o700);
}

export function botDir(botId: string): string {
  return path.join(PATHS.bots, botId);
}

export function botHome(botId: string): string {
  return path.join(botDir(botId), 'home');
}

export function botMemoryDir(botId: string): string {
  return path.join(botDir(botId), 'memory');
}

export function botSkillsDir(botId: string): string {
  return path.join(botDir(botId), 'skills');
}

/** Files the user pasted or attached. Outside the workspace, so they do not land in the project tree. */
export function botUploadsDir(botId: string): string {
  return path.join(botDir(botId), 'uploads');
}

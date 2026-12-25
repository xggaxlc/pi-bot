import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathInside } from './domain/path-normalize.js';

/**
 * Every path the platform touches. The whole runtime state lives in the data directory, except
 * the pi-durable session database (`runtime.db`) which pi-durable owns exclusively.
 */
export function resolveDataDir(): string {
  const prodDataDir = path.resolve(path.join(os.homedir(), '.pi-bot'));
  const rawDataEnv = process.env.PI_BOT_DATA?.trim();

  if (process.env.PI_BOT_TEST === '1') {
    if (!rawDataEnv) {
      throw new Error('[FATAL] 测试运行严禁指向生产目录 ~/.pi-bot！必须配置独立 mktemp 目录。');
    }
    const resolved = path.resolve(rawDataEnv);
    // 路径包含判定统一走 `domain/path-normalize.ts`（Windows 上大小写、8.3 短名、分隔符都在那里归一）。
    if (isPathInside(prodDataDir, resolved)) {
      throw new Error('[FATAL] 测试运行严禁指向生产目录 ~/.pi-bot！必须配置独立 mktemp 目录。');
    }
    return resolved;
  }

  return rawDataEnv ? path.resolve(rawDataEnv) : prodDataDir;
}

export const DATA_DIR = resolveDataDir();

export const PATHS = {
  data: DATA_DIR,
  user: path.join(DATA_DIR, 'USER.md'),
  plugins: path.join(DATA_DIR, 'plugins.json'),
  mcp: path.join(DATA_DIR, 'mcp.json'),
  acp: path.join(DATA_DIR, 'acp.json'),
  security: path.join(DATA_DIR, 'security.yaml'),
  /** Global runtime settings. Compaction lives here; bots may override it in `bot.yaml`. */
  settings: path.join(DATA_DIR, 'settings.yaml'),
  /** Global remote environments pool. */
  environments: path.join(DATA_DIR, 'environments.yaml'),
  bots: path.join(DATA_DIR, 'bots'),
  /** Named bot-list folders: a sidebar grouping only. */
  groups: path.join(DATA_DIR, 'groups.yaml'),
  templates: path.join(DATA_DIR, 'templates'),
  /**
   * Instance-shared skills (D219): every bot on this instance sees them, below its own private skills and above
   * `~/.agents/skills`. Only `skill_promote` (gated by the `skill.promote` security policy) or the user by hand writes here.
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
  /** Cordis-powered in-process kernel plugins (`<plugin-id>/plugin.json` + entry module). */
  kernelPlugins: path.join(DATA_DIR, 'kernel-plugins'),
  /** Isolated persistent data directories for kernel plugins (`plugin-data/<plugin-id>/`). */
  kernelPluginData: path.join(DATA_DIR, 'plugin-data'),
  /** Registry & per-bot config store for Cordis kernel plugins. */
  kernelPluginsDb: path.join(DATA_DIR, 'kernel-plugins.db'),
  /** Staging area for bot-authored Cordis kernel plugin drafts before apply. */
  kernelPluginDrafts: path.join(DATA_DIR, 'kernel-plugin-drafts'),
  /** Historical Cordis kernel plugin snapshots kept before overwrite upgrades. */
  kernelPluginBackups: path.join(DATA_DIR, 'kernel-plugin-backups'),
  /** Kernel plugin uninstall trash (`trash/kernel-plugins/<date>/<plugin-id>-<stamp>/`). */
  kernelPluginsTrash: path.join(DATA_DIR, 'trash', 'kernel-plugins'),
  /** Isolated per-bot secret vaults (`0o700` dir, `0o600` files); never mirrored into DBs or exports. */
  secrets: path.join(DATA_DIR, 'secrets'),
  /** Redacted streaming logs of managed background shell jobs. */
  bgJobs: path.join(DATA_DIR, 'bg-jobs'),
  /** 浏览器扩展资产 token（只存哈希，明文只在签发时返回一次）。 */
  browserExtTokens: path.join(DATA_DIR, 'browser-ext-tokens.json'),
  /** 外部 MCP 接入 OAuth 2.1 客户端、授权记录与令牌持久化文件。 */
  externalMcpOAuth: path.join(DATA_DIR, 'external-mcp-oauth.json'),
} as const;

export const DEFAULTS = {
  port: Number(process.env.PI_BOT_PORT ?? 3210),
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
    PATHS.templates,
    path.join(PATHS.templates, 'bots'),
  ]) {
    ensureDir(dir);
  }
  for (const restrictedDir of [PATHS.secrets, PATHS.bgJobs]) {
    fs.mkdirSync(restrictedDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(restrictedDir, 0o700);
  }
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

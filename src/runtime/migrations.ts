import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, PATHS } from '../config.js';
import { loadPluginsFile, savePluginsFile } from '../domain/plugins.js';
import { canonicalPath, matchWorkspaceByPath, uniqueId, type DomainStore } from '../domain/store.js';import type { WorkspaceConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import { readYaml, writeYaml } from '../util/files.js';
import { recordMigration } from './migration-status.js';

const log = createLogger('platform');

/** One bot whose `bot.yaml` `workspace` value is a path and would be rewritten to a workspace id. */
export interface WorkspaceRefChange {
  botId: string;
  oldValue: string;
  newValue: string;
  /** The workspace did not exist and the migration creates it. */
  created: boolean;
}

/** A bot left alone, with the reason. */
export interface WorkspaceRefSkip {
  botId: string;
  value: string;
  reason: 'directory-missing';
}

export interface WorkspaceRefMigrationResult {
  dryRun: boolean;
  changes: WorkspaceRefChange[];
  skipped: WorkspaceRefSkip[];
  createdWorkspaces: WorkspaceConfig[];
  /** Where the rewritten `bot.yaml` files were copied. Absent on a dry run and when nothing changed. */
  backupDir?: string;
}

/**
 * A workspace id from a directory name.
 *
 * Deliberately not `slug()`: its fallback for a non-latin name is random, so the id printed by a `--dry-run` would
differ from the one an `--apply` then creates. Deterministic here, so the plan a human approves is the plan that runs.
 */
function workspaceIdFromPath(target: string): string {
  const cleaned = path
    .basename(target)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (cleaned) return cleaned;
  // Non-latin basename: a short stable hash of the full path, so two such directories still get distinct ids.
  let hash = 0;
  for (const char of target) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return `ws-${hash.toString(36).padStart(6, '0').slice(0, 6)}`;
}

export interface MigrationsDeps {
  store: DomainStore;
}

/**
 * One-time data cleanups, run once from `Platform.start()`. Every migration here must be idempotent and must
 * never keep the process from starting: a failure only warns. The bodies are moved verbatim from `Platform`.
 */
export function createMigrations(deps: MigrationsDeps) {
  const migrations = {
    store: deps.store,

  /**
   * One-time disk cleanup for data written during the `team` era (DECISIONS D22/D24). Every rewritten file
   * is copied into `backup/` first; nothing is merged and no old key is kept as a fallback:
   *
   *   - `groups.yaml`: the `teams:` section is gone (a group is only a sidebar folder now).
   *   - `bots/<id>/bot.yaml`: the `team:` key is gone.
   *   - `plugins.yaml`: the `team-comm` plugin is now `bot-comm`.
   *
   * Idempotent (a second start finds nothing to rewrite) and never fatal: a failure only warns.
   */
  migrateLegacyConfig(): void {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = path.join(PATHS.data, 'backup', `teams-config-${stamp}`);
    const backup = (file: string, name: string): void => {
      fs.mkdirSync(backupDir, { recursive: true });
      fs.copyFileSync(file, path.join(backupDir, name));
    };
    try {
      const groupsRaw = readYaml<unknown>(PATHS.groups, undefined);
      if (groupsRaw && typeof groupsRaw === 'object' && !Array.isArray(groupsRaw) && 'teams' in groupsRaw) {
        const raw = groupsRaw as Record<string, unknown>;
        if (raw.groups !== undefined && !Array.isArray(raw.groups)) {
          // `groups` in a shape we do not understand: leave the file alone rather than clear the user's list.
          log.warn('groups.yaml: groups is not a list, legacy teams section left in place');
        } else {
          backup(PATHS.groups, path.basename(PATHS.groups));
          // Only the legacy section goes; every other top-level key (`version`, …) is written back as is.
          delete raw.teams;
          writeYaml(PATHS.groups, raw);
          log.info('groups.yaml: legacy teams section backed up and removed');
        }
      }

      for (const id of this.store.listBots().map((bot) => bot.id)) {
        const file = path.join(PATHS.bots, id, 'bot.yaml');
        const raw = readYaml<Record<string, unknown> | undefined>(file, undefined);
        if (!raw || typeof raw !== 'object' || !('team' in raw)) continue;
        backup(file, `bot-${id}${path.extname(file)}`);
        delete raw.team;
        writeYaml(file, raw);
        log.info(`bots/${id}/bot.yaml: legacy team key backed up and removed`);
      }

      const plugins = loadPluginsFile();
      let pluginsChanged = false;
      const nextPlugins = { ...plugins };
      if ('team-comm' in nextPlugins) {
        nextPlugins['bot-comm'] = nextPlugins['team-comm'] as typeof nextPlugins[string];
        delete (nextPlugins as Record<string, unknown>)['team-comm'];
        pluginsChanged = true;
        log.info(`${path.basename(PATHS.plugins)}: team-comm renamed to bot-comm (backup kept)`);
      }
      // D64: upgrade untouched legacy default memory limits (`1500/2500`) baked into `plugins.json` so `MEMORY_LIMITS`
      // (`2500/4500`) takes effect; any user-customized value is left intact.
      const memConfig = nextPlugins.memory?.config as Record<string, unknown> | undefined;
      const memLimits = memConfig?.limits as Record<string, unknown> | undefined;
      if (memLimits && typeof memLimits === 'object' && memLimits.user === 1500 && memLimits.bot === 2500) {
        const nextLimits = { ...memLimits };
        delete nextLimits.user;
        delete nextLimits.bot;
        const nextMemConfig = { ...memConfig };
        if (Object.keys(nextLimits).length === 0) delete nextMemConfig.limits;
        else nextMemConfig.limits = nextLimits;
        nextPlugins.memory = {
          ...nextPlugins.memory!,
          ...(Object.keys(nextMemConfig).length === 0 ? { config: undefined } : { config: nextMemConfig }),
        };
        if (nextPlugins.memory.config === undefined) delete nextPlugins.memory.config;
        pluginsChanged = true;
        log.info(`${path.basename(PATHS.plugins)}: legacy default memory limits (1500/2500) upgraded to D64 defaults (backup kept)`);
      }
      if (pluginsChanged) {
        // The real file is `plugins.json`; the backup keeps that name so it can be read back as is.
        if (fs.existsSync(PATHS.plugins)) backup(PATHS.plugins, path.basename(PATHS.plugins));
        savePluginsFile(nextPlugins);
      }
    } catch (error) {
      recordMigration('legacy-config', error);
      log.warn('legacy team config migration failed', error);
      return;
    }
    recordMigration('legacy-config');
  },

  /**
   * The `teams/` tree is dead data (DECISIONS D22/D24). Copy it into `backup/teams-<timestamp>/` and delete
   * it; the contents are never read or merged. Idempotent (no directory, nothing to do) and never fatal.
   * The path is built here because `PATHS.teams` is gone: nothing else may point at it any more.
   */
  migrateLegacyTeamsDir(): void {
    const legacy = path.join(DATA_DIR, 'teams');
    try {
      if (!fs.existsSync(legacy)) {
        // Nothing to do is still a result: `/health` must not wait forever for a report that will never come.
        recordMigration('legacy-teams-dir');
        return;
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const target = path.join(PATHS.data, 'backup', `teams-${stamp}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(legacy, target, { recursive: true });
      fs.rmSync(legacy, { recursive: true, force: true });
      log.info(`legacy teams/ backed up to ${target} and removed`);
    } catch (error) {
      recordMigration('legacy-teams-dir', error);
      log.warn('legacy teams/ backup failed', error);
      return;
    }
    recordMigration('legacy-teams-dir');
  },

  /**
   * One-time rewrite of `bot.yaml`'s `workspace` from a **path** to the workspace **id** (D142).
   *
   * `workspace` holds the id of a file in `<data>/workspaces/`, but hand-edited files wrote a path there instead and
   * `getWorkspace()` found nothing: the bot silently ran in its own home, without the repo's `AGENTS.md`, with the
   * wrong approval root and the wrong `send_file` root. `resolveCwd` now also matches by path, so those bots work
   * again, but the file should still say what it means.
   *
   * Rules, in order, for every bot with a non-empty `workspace`:
   *   1. it is already an existing workspace id → untouched (idempotent by construction);
   *   2. it names the directory of an existing workspace (realpath compare, symlinks and trailing slashes
   *      included) → rewritten to that workspace's id;
   *   3. the directory exists but has no workspace → one is created (`id` = directory basename, suffix on
   *      collision; `path` = realpath; `name` = basename), then rewritten to its id;
   *   4. the directory is gone → skipped with `directory-missing`, file untouched (creating a workspace for a missing
   *      directory would only move the lie).
   *
   * Every `bot.yaml` it rewrites is copied to `<data>/backup/workspace-refs-<timestamp>/` first, and only the one key
   * is changed (raw file edit, not `saveBot`: no `updatedAt` bump, every other key and any unknown key kept).
   *
   * **Never runs at startup.** `dryRun: true` (the default of the CLI wrapper) returns the plan and writes nothing;
   * running it in production is the operator's explicit call: `npm run migrate:workspace-refs -- --apply`.
   */
  migrateWorkspaceRefs(options: { dryRun?: boolean } = {}): WorkspaceRefMigrationResult {
    const dryRun = options.dryRun === true;
    const changes: WorkspaceRefChange[] = [];
    const skipped: WorkspaceRefSkip[] = [];
    const createdWorkspaces: WorkspaceConfig[] = [];
    // Grows as the plan creates workspaces, so two bots pointing at the same new directory share one workspace.
    const workspaces = [...this.store.listWorkspaces()];
    const taken = new Set(workspaces.map((workspace) => workspace.id));

    for (const bot of this.store.listBots()) {
      const value = typeof bot.workspace === 'string' ? bot.workspace.trim() : '';
      if (!value) continue;
      if (workspaces.some((workspace) => workspace.id === value)) continue;
      let workspace = matchWorkspaceByPath(workspaces, value);
      let created = false;
      if (!workspace) {
        const target = canonicalPath(value);
        let isDirectory = false;
        try {
          isDirectory = fs.statSync(target).isDirectory();
        } catch {
          isDirectory = false;
        }
        if (!isDirectory) {
          skipped.push({ botId: bot.id, value, reason: 'directory-missing' });
          continue;
        }
        const id = uniqueId(workspaceIdFromPath(target), taken);
        taken.add(id);
        workspace = { id, name: path.basename(target), path: target, description: '', createdAt: Date.now() };
        workspaces.push(workspace);
        createdWorkspaces.push(workspace);
        created = true;
      }
      changes.push({ botId: bot.id, oldValue: value, newValue: workspace.id, created });
    }

    if (dryRun || changes.length === 0) {
      return { dryRun, changes, skipped, createdWorkspaces };
    }

    const botYaml = (botId: string): string => path.join(PATHS.bots, botId, 'bot.yaml');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = path.join(PATHS.data, 'backup', `workspace-refs-${stamp}`);
    try {
      fs.mkdirSync(backupDir, { recursive: true });
      for (const change of changes) {
        fs.copyFileSync(botYaml(change.botId), path.join(backupDir, `bot-${change.botId}.yaml`));
      }
      for (const workspace of createdWorkspaces) this.store.saveWorkspace(workspace);
      for (const change of changes) {
        const file = botYaml(change.botId);
        const raw = readYaml<Record<string, unknown>>(file, {});
        raw.workspace = change.newValue;
        writeYaml(file, raw);
        log.info(`bots/${change.botId}/bot.yaml: workspace ${change.oldValue} → ${change.newValue}（已备份）`);
      }
    } catch (error) {
      // Partial is better than silent: whatever was not rewritten still resolves by path, and the caller sees it.
      log.warn('workspace-refs migration failed', error);
      return { dryRun, changes, skipped, createdWorkspaces, backupDir };
    }
    log.info(`workspace-refs migration: ${changes.length} bot(s) rewritten, ${createdWorkspaces.length} workspace(s) created`);
    return { dryRun, changes, skipped, createdWorkspaces, backupDir };
  },
  };

  return migrations;
}

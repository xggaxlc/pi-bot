import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, PATHS } from '../config.js';
import { loadPluginsFile, savePluginsFile } from '../domain/plugins.js';
import type { DomainStore } from '../domain/store.js';
import { createLogger } from '../log.js';
import { readYaml, writeYaml } from '../util/files.js';
import { recordMigration } from './migration-status.js';

const log = createLogger('platform');

/** One bot whose `bot.yaml` still names an external workspace. */
export interface WorkspaceUnbindChange {
  botId: string;
  /** The `workspace` value as written: a registry id, a registry name, or a bare path. */
  oldValue: string;
  /** Where that value pointed, for the human reading the manifest. `null` = could not be resolved. */
  legacyPath: string | null;
  /** How `legacyPath` was found; `missing` means the manifest records the raw value only. */
  resolvedFrom: 'registry' | 'value' | 'missing';
}

export interface WorkspaceUnbindResult {
  dryRun: boolean;
  changes: WorkspaceUnbindChange[];
  /** Where the original `bot.yaml` files (and `manifest.json`) were copied. Absent on a dry run / no changes. */
  backupDir?: string;
}

/**
 * A registry value is used as a file name, so refuse the names that are not real entries: anything made only of
 * dots (`.`, `..`, `...`, …).
 *
 * This is **not** a traversal (the template appends `.yaml` and the charset forbids separators, so `..` yields
 * the plain name `...yaml` and `.` yields `..yaml`, both inside `<data>/workspaces/`). It is a name-shape guard:
 * a value an old `bot.yaml` controls must not select a file that only *looks* like the parent directory, and
 * `<data>/workspaces/..yaml` / `...yaml` / `....yaml` must not be read as registry entries (the manifest would claim a
 * `path:` that no registry ever held). The basename check in `resolveLegacyWorkspacePath()` is the belt: if this
 * pattern ever loosens enough to admit a separator, that value still gets `missing`.
 */
const WORKSPACE_REF_FILE_RE = /^(?!\.+$)[A-Za-z0-9._-]{1,64}$/;

/**
 * Where a legacy `workspace` value pointed, resolved **without touching the directory**.
 *
 *   1. `<data>/workspaces/<value>.yaml` exists and has a `path` → that path (the registry, D142);
 *   2. the value is itself an absolute / `~` path → the value (hand-edited files did this);
 *   3. otherwise `null`: the manifest records the raw value and says `missing`.
 */
function resolveLegacyWorkspacePath(value: string): { legacyPath: string | null; resolvedFrom: WorkspaceUnbindChange['resolvedFrom'] } {
  const ref = value.trim();
  if (WORKSPACE_REF_FILE_RE.test(ref)) {
    const registryDir = path.join(PATHS.data, 'workspaces');
    const registryFile = path.join(registryDir, `${ref}.yaml`);
    // Belt: even if the pattern ever loosens (a separator, a `..` segment), the joined path must still *be*
    // the plain file `<registry dir>/<ref>.yaml` — otherwise the value is reported as `missing`.
    if (path.dirname(registryFile) !== registryDir || path.basename(registryFile) !== `${ref}.yaml`) {
      return { legacyPath: null, resolvedFrom: 'missing' };
    }
    const raw = readYaml<{ path?: unknown } | undefined>(registryFile, undefined);
    if (raw && typeof raw.path === 'string' && raw.path.trim()) {
      return { legacyPath: raw.path.trim(), resolvedFrom: 'registry' };
    }
  }
  if (path.isAbsolute(ref) || ref.startsWith('~')) return { legacyPath: ref, resolvedFrom: 'value' };
  return { legacyPath: null, resolvedFrom: 'missing' };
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
        this.store.invalidateBotCache(id);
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
   * Unbind every bot from the retired workspace registry (D-own-dir): **detach only, never move files**.
   *
   * A bot's working directory is always its own `bots/<id>/home` now, so an old `workspace:` value is dead data —
   * but it is also the only record of which external repository the bot used to be mounted on. So for every
   * `bots/<id>/bot.yaml` whose `workspace` is a non-empty string:
   *
   *   1. copy the original file to `<data>/backup/workspace-unbind-<timestamp>/bot-<id>.yaml`;
   *   2. write the key as `null` — a raw YAML edit, so no `updatedAt` bump, every other key and every unknown key
   *      kept as is, and the value is no longer something a human can misread as active;
   *   3. write `manifest.json` in the same backup directory: botId, original value, the directory it pointed at
   *      (registry → value → `missing`), and when.
   *
   * Nothing under `~/Projects` (or anywhere else outside `<data>/`) is moved, copied or deleted, and the old
   * `<data>/workspaces/*.yaml` registry is left alone as a rollback aid. Idempotent (`null` is not a string, so a
   * second pass finds nothing) and never fatal: a failure only warns.
   *
   * `dryRun: true` (the CLI default) computes the plan and writes nothing at all. `Platform.start()` runs it with
   * `dryRun: false` once per boot; the CLI can also run it by hand: `npm run migrate:workspace-unbind -- --apply`.
   */
  migrateLegacyWorkspacesToHome(options: { dryRun?: boolean } = {}): WorkspaceUnbindResult {
    const dryRun = options.dryRun === true;
    const changes: WorkspaceUnbindChange[] = [];
    const files: string[] = [];

    try {
      for (const id of this.store.listBots().map((bot) => bot.id)) {
        const file = path.join(PATHS.bots, id, 'bot.yaml');
        const raw = readYaml<Record<string, unknown> | undefined>(file, undefined);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const value = raw.workspace;
        if (typeof value !== 'string' || !value.trim()) continue;
        changes.push({ botId: id, oldValue: value.trim(), ...resolveLegacyWorkspacePath(value) });
        files.push(file);
      }

      if (dryRun) return { dryRun, changes };
      if (changes.length === 0) {
        // Nothing to do is still a result: `/health` must not wait forever for a report that will never come.
        recordMigration('legacy-workspaces');
        return { dryRun, changes };
      }

      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupDir = path.join(PATHS.data, 'backup', `workspace-unbind-${stamp}`);
      fs.mkdirSync(backupDir, { recursive: true });
      for (const change of changes) {
        const file = path.join(PATHS.bots, change.botId, 'bot.yaml');
        fs.copyFileSync(file, path.join(backupDir, `bot-${change.botId}.yaml`));
      }
      for (const change of changes) {
        const file = path.join(PATHS.bots, change.botId, 'bot.yaml');
        const raw = readYaml<Record<string, unknown>>(file, {});
        raw.workspace = null;
        writeYaml(file, raw);
        this.store.invalidateBotCache(change.botId);
        log.info(
          `bots/${change.botId}/bot.yaml: workspace「${change.oldValue}」已解绑（工作区固定为 bots/${change.botId}/home，已备份）`,
        );
      }
      fs.writeFileSync(
        path.join(backupDir, 'manifest.json'),
        `${JSON.stringify(
          {
            reason: 'workspace-unbind：Bot 工作区固定为 bots/<id>/home，旧 workspace 只解绑、不搬文件',
            at: new Date().toISOString(),
            dataDir: PATHS.data,
            bots: changes.map((change) => ({
              botId: change.botId,
              oldValue: change.oldValue,
              legacyPath: change.legacyPath ?? 'missing',
              resolvedFrom: change.resolvedFrom,
            })),
          },
          null,
          2,
        )}\n`,
        'utf-8',
      );
      log.info(`workspace-unbind migration: ${changes.length} bot(s) unbound, manifest in ${backupDir}`);
      recordMigration('legacy-workspaces');
      return { dryRun, changes, backupDir };
    } catch (error) {
      recordMigration('legacy-workspaces', error);
      log.warn('workspace-unbind migration failed', error);
      return { dryRun, changes };
    }
  },
  };

  return migrations;
}

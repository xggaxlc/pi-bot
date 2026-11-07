import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, PATHS } from '../config.js';
import { loadPluginsFile, savePluginsFile } from '../domain/plugins.js';
import type { DomainStore } from '../domain/store.js';
import { createLogger } from '../log.js';
import { readYaml, writeYaml } from '../util/files.js';

const log = createLogger('platform');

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
      log.warn('legacy team config migration failed', error);
    }
  },

  /**
   * The `teams/` tree is dead data (DECISIONS D22/D24). Copy it into `backup/teams-<timestamp>/` and delete
   * it; the contents are never read or merged. Idempotent (no directory, nothing to do) and never fatal.
   * The path is built here because `PATHS.teams` is gone: nothing else may point at it any more.
   */
  migrateLegacyTeamsDir(): void {
    const legacy = path.join(DATA_DIR, 'teams');
    try {
      if (!fs.existsSync(legacy)) return;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const target = path.join(PATHS.data, 'backup', `teams-${stamp}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(legacy, target, { recursive: true });
      fs.rmSync(legacy, { recursive: true, force: true });
      log.info(`legacy teams/ backed up to ${target} and removed`);
    } catch (error) {
      log.warn('legacy teams/ backup failed', error);
    }
  },
  };

  return migrations;
}

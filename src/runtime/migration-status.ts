import { BOT_DB_SCHEMA_VERSION } from '../db.js';

/**
 * What `/health` says about migrations (G-6, D152).
 *
 * Two things are worth reporting and nothing else is: the **schema version** of `bot.db` (a number we control,
 * bumped whenever `BotDb.migrate()` has to add something) and the **startup data migrations** that have not
 * reported in yet. Both are set from code that already runs — no extra pass over the data directory.
 *
 * A registry in module scope, not a table: the answer only describes *this* process. A second `pi-bot` in the
 * same data directory has its own.
 */
export type StartupMigration = 'legacy-config' | 'legacy-teams-dir' | 'legacy-workspaces';

/** Every migration `Platform.start()` runs once. Listed here so a missing one can be reported. */
export const STARTUP_MIGRATIONS: readonly StartupMigration[] = [
  'legacy-config',
  'legacy-teams-dir',
  'legacy-workspaces',
];

const completed = new Set<StartupMigration>();
const failed = new Map<StartupMigration, string>();

/** Called by `createMigrations()` after a migration body has run. Idempotent. */
export function recordMigration(name: StartupMigration, error?: unknown): void {
  completed.add(name);
  if (error === undefined) {
    failed.delete(name);
    return;
  }
  failed.set(name, error instanceof Error ? error.message : String(error));
}

/** Forget every recorded result. Tests only: one process, one run. */
export function resetMigrationStatus(): void {
  completed.clear();
  failed.clear();
}

export interface MigrationStatusView {
  ok: boolean;
  /** `PRAGMA user_version` of `bot.db`; `0` when it could not be read. */
  version: number;
  /** Startup migrations that have not run yet. Empty once the platform is up. */
  pending: string[];
  /** Startup migrations that failed. Their failure is already in the log; here it is countable. */
  failed: string[];
}

/**
 * @param schemaVersion `bot.db`'s `user_version`, read by the same probe `/health` already pays for.
 * @param expected the version this build expects; defaults to `BOT_DB_SCHEMA_VERSION`.
 */
export function migrationStatus(schemaVersion: number, expected: number = BOT_DB_SCHEMA_VERSION): MigrationStatusView {
  const pending = STARTUP_MIGRATIONS.filter((name) => !completed.has(name));
  const failedNames = [...failed.keys()];
  // A schema *newer* than this build is fine (a downgrade of the code, not of the file): only "older" is a fault.
  const schemaOk = schemaVersion >= expected;
  return {
    ok: pending.length === 0 && failedNames.length === 0 && schemaOk,
    version: schemaVersion,
    pending: [...pending],
    failed: failedNames,
  };
}

/**
 * `npm run db:schema-snapshot`：新装 `bot.db` 的结构快照，与 `test/fixtures/bot-db-schema.json` 对比。
 *
 *   npm run db:schema-snapshot              # 只对比；不一致 exit 1
 *   npm run db:schema-snapshot -- --update  # 改了 schema 并 bump 了 BOT_DB_SCHEMA_VERSION 之后，写入新版本的哈希
 *
 * `--update` **不覆盖**已有版本的哈希：结构变了却没 bump，会被拒（这正是 `test/db-schema-version.test.ts` 守的规则）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-schema-snapshot-'));
process.env.PI_BOT_DATA = dataDir;

const { freshBotDbSchema } = await import('../test/helpers/db-schema.js');
const FIXTURE = path.join(import.meta.dirname, '..', 'test', 'fixtures', 'bot-db-schema.json');

interface Fixture {
  version: number;
  history: Record<string, string>;
  shape: unknown;
}

try {
  const current = await freshBotDbSchema(dataDir);
  const fixture: Fixture = fs.existsSync(FIXTURE)
    ? (JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as Fixture)
    : { version: 0, history: {}, shape: [] };
  const recorded = fixture.history[String(current.version)];
  console.log(`BOT_DB_SCHEMA_VERSION=${current.version} sha256=${current.sha256}`);
  if (recorded === current.sha256 && fixture.version === current.version) {
    console.log('快照一致');
  } else if (!process.argv.includes('--update')) {
    console.error(
      recorded == null
        ? `快照里还没有版本 ${current.version}：确认改动后跑 npm run db:schema-snapshot -- --update`
        : `结构与版本 ${current.version} 的快照不一致：改了 schema 就 bump BOT_DB_SCHEMA_VERSION（src/db.ts），再 --update`,
    );
    process.exitCode = 1;
  } else if (recorded != null && recorded !== current.sha256) {
    console.error(`拒绝覆盖版本 ${current.version} 的哈希：结构变了就 bump BOT_DB_SCHEMA_VERSION（src/db.ts）`);
    process.exitCode = 1;
  } else {
    const clash = Object.entries(fixture.history).find(([, hash]) => hash === current.sha256);
    if (clash != null && clash[0] !== String(current.version)) {
      console.error(`结构与版本 ${clash[0]} 相同：没有结构变化就不该 bump`);
      process.exitCode = 1;
    } else {
      const next: Fixture = {
        version: current.version,
        history: { ...fixture.history, [String(current.version)]: current.sha256 },
        shape: current.shape,
      };
      fs.writeFileSync(FIXTURE, `${JSON.stringify(next, null, 2)}\n`);
      console.log(`已写入 ${path.relative(process.cwd(), FIXTURE)}`);
    }
  }
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true });
}

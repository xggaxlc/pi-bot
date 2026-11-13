/**
 * `BOT_DB_SCHEMA_VERSION` 有意义的前提：结构变了它就必须变。
 *
 * 快照是新装 `bot.db`（`new BotDb()` + `bootWorkItems()`）的表 / 列 / 索引，见 `test/helpers/db-schema.ts`；
 * 存在 `test/fixtures/bot-db-schema.json`，每个版本一条 sha256。改了 schema 却没 bump，这里红；
 * 修法写在失败信息里：bump `src/db.ts` 的 `BOT_DB_SCHEMA_VERSION`，再跑 `npm run db:schema-snapshot -- --update`。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-db-schema-version-'));
process.env.PI_BOT_DATA = data;

const { freshBotDbSchema } = await import('./helpers/db-schema.js');
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'bot-db-schema.json');
const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as {
  version: number;
  history: Record<string, string>;
  shape: unknown;
};
const HOW = '改了 bot.db 的结构就 bump src/db.ts 的 BOT_DB_SCHEMA_VERSION，再跑 npm run db:schema-snapshot -- --update';

test('新装 bot.db 的结构与当前 BOT_DB_SCHEMA_VERSION 记录的快照一致', async () => {
  const current = await freshBotDbSchema(data);
  assert.equal(fixture.version, current.version, `快照停在版本 ${fixture.version}，代码是 ${current.version}。${HOW}`);
  const recorded = fixture.history[String(current.version)];
  assert.ok(recorded != null, `快照里没有版本 ${current.version}。${HOW}`);
  // 先比形状：失败时能直接看到哪张表 / 哪一列变了；再比哈希，守住 history 与 shape 是同一份。
  assert.deepEqual(current.shape, fixture.shape, `bot.db 的结构变了，但 BOT_DB_SCHEMA_VERSION 还是 ${current.version}。${HOW}`);
  assert.equal(current.sha256, recorded, `结构哈希与版本 ${current.version} 的记录不一致。${HOW}`);
});

test('版本号是从 1 起的连续整数，每个版本的结构互不相同', () => {
  const versions = Object.keys(fixture.history).map(Number).sort((a, b) => a - b);
  assert.deepEqual(versions, versions.map((_, index) => index + 1));
  assert.equal(versions.at(-1), fixture.version);
  const hashes = Object.values(fixture.history);
  assert.equal(new Set(hashes).size, hashes.length, '两个版本结构相同：没有结构变化就不该 bump');
});

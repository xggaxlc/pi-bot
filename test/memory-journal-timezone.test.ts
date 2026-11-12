/**
 * 日志（M-d journal）按天切分走实例时区：`locale.timezone`，留空 = 系统时区。
 *
 * 以前文件名是 UTC 日期，东八区的用户要到本地早上 8 点才换天。现在：
 * - 文件名 = `at` 在实例时区下的日历日；行首 `HH:MM` 也是同一时区的墙钟时间；
 * - 行尾 `<!-- m:… -->` 仍是 UTC ISO 时刻（精确时刻不随文件名漂移）；
 * - 时区每次写入时现读，改设置不用重启；坏时区退回系统时区，不抛。
 * 只用 IANA 标准时区名（`Etc/GMT-8` = UTC+8、`UTC`、`America/New_York`）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-journal-tz-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { appendJournalLine, journalDay, journalFile, utcDay } = await import('../src/memory/journal.js');
const { writeGlobalSettings } = await import('../src/domain/settings.js');
const { resolveDefaultTimezone } = await import('../src/domain/cron.js');
const { botMemoryDir } = await import('../src/config.js');

after(async () => {
  writeGlobalSettings({ 'locale.timezone': null });
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const UTC8 = 'Etc/GMT-8'; // POSIX 符号相反：Etc/GMT-8 = UTC+8

// 本地（UTC+8）2026-01-05 00:00 = UTC 2026-01-04 16:00。
const LOCAL_MIDNIGHT = Date.UTC(2026, 0, 4, 16, 0, 0);

test('UTC+8：本地 00:00 换天，而不是 UTC 00:00', () => {
  assert.equal(journalDay(LOCAL_MIDNIGHT - 60_000, UTC8), '2026-01-04', '本地 23:59 仍是前一天');
  assert.equal(journalDay(LOCAL_MIDNIGHT, UTC8), '2026-01-05', '本地 00:00 已是新的一天');
  assert.equal(utcDay(LOCAL_MIDNIGHT), '2026-01-04', '同一时刻按 UTC 还是前一天 —— 旧行为');

  // UTC 00:00 = 本地 08:00：早已在 01-05，不在这里换天。
  const utcMidnight = Date.UTC(2026, 0, 5, 0, 0, 0);
  assert.equal(journalDay(utcMidnight - 60_000, UTC8), '2026-01-05');
  assert.equal(journalDay(utcMidnight, UTC8), '2026-01-05');
});

test('UTC 与西半球时区：各自在本地午夜换天', () => {
  const utcMidnight = Date.UTC(2026, 0, 5, 0, 0, 0);
  assert.equal(journalDay(utcMidnight - 1, 'UTC'), '2026-01-04');
  assert.equal(journalDay(utcMidnight, 'UTC'), '2026-01-05');
  // 纽约 1 月是 UTC-5：本地 00:00 = UTC 05:00。
  const nyMidnight = Date.UTC(2026, 0, 5, 5, 0, 0);
  assert.equal(journalDay(nyMidnight - 1, 'America/New_York'), '2026-01-04');
  assert.equal(journalDay(nyMidnight, 'America/New_York'), '2026-01-05');
});

test('坏时区退回系统时区，不抛', () => {
  assert.equal(journalDay(LOCAL_MIDNIGHT, 'Not/AZone'), journalDay(LOCAL_MIDNIGHT, resolveDefaultTimezone()));
});

test('appendJournalLine：跨本地午夜的两行落进两个文件，行首是本地 HH:MM，m: 仍是 UTC ISO', () => {
  const bot = platform.store.createBot({ name: 'JournalTzBot' });
  const before = LOCAL_MIDNIGHT - 60_000;
  assert.equal(appendJournalLine({ botId: bot.id, text: '午夜前', src: 'tool', at: before, timeZone: UTC8 }), true);
  assert.equal(appendJournalLine({ botId: bot.id, text: '午夜后', src: 'tool', at: LOCAL_MIDNIGHT, timeZone: UTC8 }), true);

  const dir = path.join(botMemoryDir(bot.id), 'journal');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['2026-01-04.md', '2026-01-05.md']);
  assert.equal(
    fs.readFileSync(path.join(dir, '2026-01-04.md'), 'utf-8'),
    '23:59 午夜前 <!-- m:2026-01-04T15:59:00.000Z src:tool -->\n',
  );
  assert.equal(
    fs.readFileSync(path.join(dir, '2026-01-05.md'), 'utf-8'),
    '00:00 午夜后 <!-- m:2026-01-04T16:00:00.000Z src:tool -->\n',
  );
});

test('不传时区时读设置 locale.timezone（每次现读），清空后跟随系统时区', () => {
  const bot = platform.store.createBot({ name: 'JournalSettingBot' });
  const dir = path.join(botMemoryDir(bot.id), 'journal');

  writeGlobalSettings({ 'locale.timezone': UTC8 });
  assert.equal(journalDay(LOCAL_MIDNIGHT), '2026-01-05');
  assert.ok(journalFile(bot.id, LOCAL_MIDNIGHT).endsWith(`${path.sep}2026-01-05.md`));
  assert.equal(appendJournalLine({ botId: bot.id, text: '东八区', src: 'tool', at: LOCAL_MIDNIGHT }), true);
  assert.ok(fs.existsSync(path.join(dir, '2026-01-05.md')));

  writeGlobalSettings({ 'locale.timezone': 'UTC' });
  assert.equal(journalDay(LOCAL_MIDNIGHT), '2026-01-04', '改设置后下一次写入就生效，不用重启');
  assert.equal(appendJournalLine({ botId: bot.id, text: 'UTC', src: 'tool', at: LOCAL_MIDNIGHT }), true);
  assert.match(fs.readFileSync(path.join(dir, '2026-01-04.md'), 'utf-8'), /^16:00 UTC <!-- m:2026-01-04T16:00:00\.000Z/);

  writeGlobalSettings({ 'locale.timezone': null });
  assert.equal(journalDay(LOCAL_MIDNIGHT), journalDay(LOCAL_MIDNIGHT, resolveDefaultTimezone()));
});

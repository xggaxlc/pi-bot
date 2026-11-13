/**
 * 私聊用户消息开头的「当前时间」（`prompts/events/user-prefix.md`）。
 *
 * - 格式：`now` 与 `prompts/events/routine.md` 同源（`toLocaleString('zh-CN', { hour12: false })`），加星期与 IANA 时区名；
 * - 时区来源：设置项 `locale.timezone`，留空跟随系统时区；写入坏时区 400，手改坏了退回系统时区；
 * - 时间只在 user 消息里，system 前缀不变（缓存不因时间失效）—— 由提示词黄金快照（`npm run prompt:snapshot`）兜住。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-user-message-time-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { getSpec, readGlobalSettings, resolveInstanceTimezone } = await import('../src/domain/settings.js');
const { formatPromptClock, resolveDefaultTimezone } = await import('../src/domain/cron.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const putSettings = (values: Record<string, unknown>) =>
  app.request('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ values }),
  });

// 2026-01-05T01:30:00Z = 周一。
const AT = Date.UTC(2026, 0, 5, 1, 30, 0);

test('formatPromptClock：与 routine.md 同一种写法，带星期与时区名', () => {
  assert.deepEqual(formatPromptClock(AT, 'UTC'), { now: '2026/1/5 01:30:00', weekday: '周一', timezone: 'UTC' });
  // UTC+8：同一时刻，日期与钟点都跟着时区走。
  assert.deepEqual(formatPromptClock(AT, 'Etc/GMT-8'), { now: '2026/1/5 09:30:00', weekday: '周一', timezone: 'Etc/GMT-8' });
  // UTC-5：跨到前一天，星期也要跟着变。
  assert.deepEqual(formatPromptClock(AT, 'America/New_York'), {
    now: '2026/1/4 20:30:00',
    weekday: '周日',
    timezone: 'America/New_York',
  });
});

test('formatPromptClock：坏时区退回系统时区，不抛', () => {
  const clock = formatPromptClock(AT, 'Not/AZone');
  assert.equal(clock.timezone, resolveDefaultTimezone());
  assert.match(clock.weekday, /^周[日一二三四五六]$/);
});

test('locale.timezone：通用页的字符串设置，默认空 = 跟随系统时区', () => {
  const spec = getSpec('locale.timezone');
  assert.ok(spec);
  assert.equal(spec.group, 'general');
  assert.equal(spec.type, 'string');
  assert.equal(spec.default, '');
  assert.equal(spec.overridable, false);
  assert.equal(readGlobalSettings()['locale.timezone'], '');
  assert.equal(resolveInstanceTimezone(), resolveDefaultTimezone());
});

test('locale.timezone：写有效时区生效、坏时区 400、清空回到系统时区', async () => {
  const ok = await putSettings({ 'locale.timezone': ' America/New_York ' });
  assert.equal(ok.status, 200);
  assert.equal(readGlobalSettings()['locale.timezone'], 'America/New_York');
  assert.equal(resolveInstanceTimezone(), 'America/New_York');

  const bad = await putSettings({ 'locale.timezone': 'Mars/Olympus' });
  assert.equal(bad.status, 400);
  assert.equal(resolveInstanceTimezone(), 'America/New_York', '400 不得改掉已保存的值');

  const cleared = await putSettings({ 'locale.timezone': '' });
  assert.equal(cleared.status, 200);
  assert.equal(resolveInstanceTimezone(), resolveDefaultTimezone());
});

test('locale.timezone：手改 settings.yaml 写坏了，退回系统时区而不是报错', () => {
  fs.writeFileSync(PATHS.settings, "keys:\n  locale.timezone: 'Not/AZone'\n");
  assert.equal(resolveInstanceTimezone(), resolveDefaultTimezone());
  fs.rmSync(PATHS.settings, { force: true });
});

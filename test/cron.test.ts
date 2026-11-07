import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MIN_EVERY_MS,
  computeNextRunAt,
  describeSchedule,
  isValidTimezone,
  nextCronTimestamp,
  normalizeScheduleSpec,
  parseAtTimestamp,
  parseCronExpression,
  parseDurationMs,
} from '../src/domain/cron.js';

test('parseCronExpression parses standard 5-field cron, names, Sunday=7, and macros', () => {
  const weekdays = parseCronExpression('@weekdays');
  assert.equal(weekdays.normalized, '0 9 * * 1-5');
  assert.deepEqual([...weekdays.minutes], [0]);
  assert.deepEqual([...weekdays.hours], [9]);
  assert.deepEqual([...weekdays.daysOfWeek].sort((a, b) => a - b), [1, 2, 3, 4, 5]);

  const sundaySeven = parseCronExpression('15 8 * * 7');
  assert.deepEqual([...sundaySeven.daysOfWeek], [0]);

  const fullWeekRange = parseCronExpression('0 10 * * 1-7');
  assert.deepEqual([...fullWeekRange.daysOfWeek].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6]);

  const named = parseCronExpression('30 9,18 * JAN,JUN MON-WED');
  assert.deepEqual([...named.hours].sort((a, b) => a - b), [9, 18]);
  assert.deepEqual([...named.months].sort((a, b) => a - b), [1, 6]);
  assert.deepEqual([...named.daysOfWeek].sort((a, b) => a - b), [1, 2, 3]);
});

test('parseCronExpression rejects malformed expressions and impossible calendar dates', () => {
  assert.throws(() => parseCronExpression(''), /不能为空/);
  assert.throws(() => parseCronExpression('0 9 * *'), /需要 5 段/);
  assert.throws(() => parseCronExpression('0 0 9 * * *'), /需要 5 段/);
  assert.throws(() => parseCronExpression('60 9 * * *'), /超出允许范围/);
  assert.throws(() => parseCronExpression('0 24 * * *'), /超出允许范围/);
  assert.throws(() => parseCronExpression('*/0 * * * *'), /步长超出范围/);
  assert.throws(() => parseCronExpression('0 18-9 * * *'), /起点大于终点/);
  assert.throws(() => parseCronExpression('0 0 31 2 *'), /永远不存在/);
  assert.throws(() => parseCronExpression('0 0 31 4 *'), /永远不存在/);
  // Feb 29 exists on leap years and must be accepted.
  assert.doesNotThrow(() => parseCronExpression('0 0 29 2 *'));
});

test('nextCronTimestamp evaluates in the target IANA timezone and advances strictly past afterMs', () => {
  const base = Date.parse('2026-11-07T01:00:00Z'); // 09:00 Asia/Shanghai
  // Even though `base` is exactly 09:00 in Asia/Shanghai, nextCronTimestamp must return the NEXT day's 09:00.
  const nextShanghai = nextCronTimestamp('0 9 * * *', 'Asia/Shanghai', base);
  assert.equal(nextShanghai, Date.parse('2026-11-08T01:00:00Z'));

  // Same cron in UTC from 01:00Z hits 09:00Z on the same day.
  const nextUtc = nextCronTimestamp('0 9 * * *', 'UTC', base);
  assert.equal(nextUtc, Date.parse('2026-11-07T09:00:00Z'));

  // DST spring-forward in America/New_York: 2026-03-08 jumps 02:00 -> 03:00 EDT (UTC-4).
  const beforeDst = Date.parse('2026-03-08T06:30:00Z'); // 01:30 EST
  const postDstNineAm = nextCronTimestamp('0 9 * * *', 'America/New_York', beforeDst);
  assert.equal(postDstNineAm, Date.parse('2026-03-08T13:00:00Z')); // 09:00 EDT = 13:00 UTC

  // Leap year Feb 29 search within 5 years.
  const leap = nextCronTimestamp('0 0 29 2 *', 'UTC', base);
  assert.equal(leap, Date.parse('2028-02-29T00:00:00Z'));
});

test('nextCronTimestamp follows POSIX OR semantics when both day-of-month and day-of-week are restricted', () => {
  // 2026-11-07 is Saturday; Monday is 2026-11-09, and the 15th is Sunday 2026-11-15.
  const start = Date.parse('2026-11-07T12:00:00Z');
  const firstMonday = nextCronTimestamp('0 9 15 * 1', 'UTC', start);
  assert.equal(firstMonday, Date.parse('2026-11-09T09:00:00Z'));

  const fromSaturday14 = Date.parse('2026-11-14T12:00:00Z');
  const sunday15th = nextCronTimestamp('0 9 15 * 1', 'UTC', fromSaturday14);
  assert.equal(sunday15th, Date.parse('2026-11-15T09:00:00Z'));
});

test('parseDurationMs and parseAtTimestamp support English, Chinese, ISO, and relative expressions', () => {
  assert.equal(parseDurationMs('30m'), 30 * 60_000);
  assert.equal(parseDurationMs('1h 30m'), 90 * 60_000);
  assert.equal(parseDurationMs('2小时'), 2 * 3_600_000);
  assert.equal(parseDurationMs('1天'), 86_400_000);
  assert.throws(() => parseDurationMs('abc'), /无法解析间隔时间/);

  const now = Date.parse('2026-11-07T10:00:00Z');
  assert.equal(parseAtTimestamp('in 45m', now), now + 45 * 60_000);
  assert.equal(parseAtTimestamp('+2h', now), now + 2 * 3_600_000);
  assert.equal(parseAtTimestamp('20分钟后', now), now + 20 * 60_000);
  assert.equal(parseAtTimestamp('2026-11-08T09:00:00+08:00', now), Date.parse('2026-11-08T01:00:00Z'));
  // Unix seconds auto-normalized to milliseconds.
  assert.equal(parseAtTimestamp(1_800_000_000, now), 1_800_000_000_000);
});

test('normalizeScheduleSpec validates minimums, timezones, and future one-shot timestamps', () => {
  assert.equal(isValidTimezone('Asia/Shanghai'), true);
  assert.equal(isValidTimezone('Mars/Olympus'), false);

  const now = Date.parse('2026-11-07T10:00:00Z');
  assert.throws(
    () => normalizeScheduleSpec({ kind: 'every', every: '10s', timezone: 'UTC' }, { nowMs: now }),
    new RegExp(`${MIN_EVERY_MS / 1000}`),
  );
  assert.throws(
    () => normalizeScheduleSpec({ kind: 'at', at: '2026-11-07T09:00:00Z', timezone: 'UTC' }, { nowMs: now }),
    /当前时间之后/,
  );

  const inferredCron = normalizeScheduleSpec({ cronExpr: '0 9 * * 1-5', timezone: 'Asia/Shanghai' }, { nowMs: now });
  assert.equal(inferredCron.kind, 'cron');
  assert.equal(describeSchedule(inferredCron), '工作日 09:00');

  const inferredEvery = normalizeScheduleSpec({ every: '2h', timezone: 'UTC' }, { nowMs: now });
  assert.equal(inferredEvery.kind, 'every');
  assert.equal(inferredEvery.everyMs, 7_200_000);
  assert.equal(describeSchedule(inferredEvery), '每 2 小时');
});

test('computeNextRunAt coalesces missed intervals instead of creating catch-up storms', () => {
  const start = Date.parse('2026-11-07T00:00:00Z');
  const spec = normalizeScheduleSpec({ kind: 'every', every: '30m', timezone: 'UTC' }, { nowMs: start });

  // Machine slept 3 hours and 10 minutes past `lastRunAt`; next run jumps straight to +3h30m.
  const wokeAt = start + 3 * 3_600_000 + 10 * 60_000;
  const next = computeNextRunAt(spec, wokeAt, { lastRunAt: start });
  assert.equal(next, start + 3 * 3_600_000 + 30 * 60_000);

  // One-shot `at` returns null after it has run.
  const atSpec = normalizeScheduleSpec({ kind: 'at', at: start + 60_000, timezone: 'UTC' }, { nowMs: start });
  assert.equal(computeNextRunAt(atSpec, start), start + 60_000);
  assert.equal(computeNextRunAt(atSpec, start + 120_000, { lastRunAt: start + 60_000 }), null);
});

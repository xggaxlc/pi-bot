/**
 * Zero-dependency schedule parser, validator, human-readable formatter, and next-tick calculator.
 *
 * Supports three schedule kinds (modeled after OpenClaw & Hermes Agent):
 *   - `cron`: standard 5-field POSIX cron (`minute hour dayOfMonth month dayOfWeek`) + `@daily` etc.,
 *             evaluated in an explicit IANA time zone via `Intl.DateTimeFormat`.
 *   - `every`: fixed interval in milliseconds (`everyMs >= MIN_EVERY_MS`).
 *   - `at`: one-shot wall-clock timestamp (`atMs` epoch milliseconds).
 */

/**
 * `watch`（S-f / D182）：时钟与 `every` 同形（`everyMs` = 每 N 分钟一次），语义不同——到点先跑一次**检查**，
 * 检查没内容就把这一档吞掉、不创建主运行。N 就存在这一行上，不进全局 `settings.yaml`。
 */
export type ScheduleKind = 'cron' | 'every' | 'at' | 'watch';

/** Minimum interval for recurring `every` schedules (1 minute) to prevent runaway tight loops. */
export const MIN_EVERY_MS = 60_000;
/** Maximum interval (365 days). */
export const MAX_EVERY_MS = 365 * 24 * 60 * 60 * 1000;

export interface ScheduleSpec {
  kind: ScheduleKind;
  cronExpr: string;
  everyMs: number | null;
  atMs: number | null;
  timezone: string;
}

export interface ScheduleDraft {
  kind?: string;
  cronExpr?: string;
  /** Optional shorthand such as `"30m"`, `"2h"`, `"1d"`, or raw milliseconds. */
  every?: string | number;
  everyMs?: number | null;
  /** Optional ISO-8601 timestamp, relative `"in 30m"`, or epoch milliseconds. */
  at?: string | number;
  atMs?: number | null;
  timezone?: string;
}

interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
  normalized: string;
}

const CRON_MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
  '@weekdays': '0 9 * * 1-5',
};

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const DOW_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

const MAX_DAYS_IN_MONTH: Record<number, number> = {
  1: 31, 2: 29, 3: 31, 4: 30, 5: 31, 6: 30,
  7: 31, 8: 31, 9: 30, 10: 31, 11: 30, 12: 31,
};

const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** Cache `Intl.DateTimeFormat` instances per IANA timezone so cron search stays fast. */
const formatterCache = new Map<string, Intl.DateTimeFormat>();

export function resolveDefaultTimezone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved && isValidTimezone(resolved)) return resolved;
  } catch {
    // ignore
  }
  return 'UTC';
}

/**
 * 给模型看的「当前时间」三件套：`now` 与定时任务 `prompts/events/routine.md` 的写法逐字同源
 * （`toLocaleString('zh-CN', { hour12: false })`，如 `2026/1/5 09:30:00`），另加星期与 IANA 时区名。
 * 时区坏了退回 `resolveDefaultTimezone()`，不让一条消息因此发不出去。
 */
export function formatPromptClock(epochMs: number, timeZone: string): { now: string; weekday: string; timezone: string } {
  const tz = isValidTimezone(timeZone) ? timeZone.trim() : resolveDefaultTimezone();
  const date = new Date(epochMs);
  const now = date.toLocaleString('zh-CN', { timeZone: tz, hour12: false });
  const weekdayIndex = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(date),
  );
  return { now, weekday: WEEKDAY_CN[weekdayIndex] ?? '', timezone: tz };
}

export function isValidTimezone(tz: string): boolean {
  const trimmed = tz.trim();
  if (!trimmed) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

function getZonedParts(epochMs: number, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
} {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(new Date(epochMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let weekday = 0;
  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour':
        hour = Number(part.value);
        if (hour === 24) hour = 0;
        break;
      case 'minute':
        minute = Number(part.value);
        break;
      case 'weekday': {
        const mapped = DOW_NAMES[part.value.slice(0, 3).toLowerCase()];
        weekday = mapped ?? 0;
        break;
      }
      default:
        break;
    }
  }
  return { year, month, day, hour, minute, weekday };
}

function parseFieldAtom(
  raw: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  allowSevenSunday = false,
): number {
  const lower = raw.trim().toLowerCase();
  if (names && Object.prototype.hasOwnProperty.call(names, lower)) {
    return names[lower];
  }
  if (!/^\d+$/.test(lower)) {
    throw new Error(`无效字段值「${raw}」`);
  }
  const num = Number(lower);
  if (allowSevenSunday && num === 7) return 7;
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`字段值「${raw}」超出允许范围 ${min}-${max}`);
  }
  return num;
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  label: string,
  options?: { names?: Record<string, number>; allowSevenSunday?: boolean },
): { values: Set<number>; wildcard: boolean } {
  const trimmed = field.trim();
  if (!trimmed) throw new Error(`Cron ${label}字段为空`);
  const wildcard = trimmed === '*';
  const values = new Set<number>();

  for (const segment of trimmed.split(',')) {
    const part = segment.trim();
    if (!part) throw new Error(`Cron ${label}字段包含空列表项「${field}」`);

    const slashParts = part.split('/');
    if (slashParts.length > 2) {
      throw new Error(`Cron ${label}字段步长语法错误「${part}」`);
    }
    const rangeExpr = slashParts[0];
    const stepStr = slashParts[1];
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr.trim())) {
        throw new Error(`Cron ${label}字段步长必须是正整数「${part}」`);
      }
      step = Number(stepStr.trim());
      if (step <= 0 || step > max - min + 1) {
        throw new Error(`Cron ${label}字段步长超出范围「${part}」`);
      }
    }

    let start = min;
    let end = max;
    if (rangeExpr !== '*') {
      const dashParts = rangeExpr.split('-');
      if (dashParts.length === 1) {
        const single = parseFieldAtom(dashParts[0], min, max, options?.names, options?.allowSevenSunday);
        if (stepStr !== undefined) {
          start = single === 7 && options?.allowSevenSunday ? 0 : single;
          end = max;
        } else {
          values.add(single === 7 && options?.allowSevenSunday ? 0 : single);
          continue;
        }
      } else if (dashParts.length === 2) {
        const rawStart = parseFieldAtom(dashParts[0], min, max, options?.names, options?.allowSevenSunday);
        const rawEnd = parseFieldAtom(dashParts[1], min, max, options?.names, options?.allowSevenSunday);
        if (options?.allowSevenSunday) {
          // e.g. `1-7` means Monday..Sunday (1..6 plus 0), while `0-6` is Sunday..Saturday.
          if (rawEnd === 7 && rawStart >= 1 && rawStart <= 7) {
            for (let v = rawStart; v <= 7; v += step) {
              values.add(v === 7 ? 0 : v);
            }
            continue;
          }
        }
        start = rawStart === 7 && options?.allowSevenSunday ? 0 : rawStart;
        end = rawEnd === 7 && options?.allowSevenSunday ? 0 : rawEnd;
        if (start > end) {
          throw new Error(`Cron ${label}字段范围起点大于终点「${part}」`);
        }
      } else {
        throw new Error(`Cron ${label}字段范围语法错误「${part}」`);
      }
    }

    for (let v = start; v <= end; v += step) {
      values.add(v === 7 && options?.allowSevenSunday ? 0 : v);
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron ${label}字段未匹配任何有效值`);
  }
  return { values, wildcard };
}

export function parseCronExpression(expr: string): ParsedCron {
  const raw = expr.trim();
  if (!raw) throw new Error('Cron 表达式不能为空');
  const macro = CRON_MACROS[raw.toLowerCase()];
  const normalized = (macro ?? raw).replace(/\s+/g, ' ').trim();
  const fields = normalized.split(' ');
  if (fields.length !== 5) {
    throw new Error(`Cron 表达式需要 5 段（分 时 日 月 周），当前为 ${fields.length} 段：「${expr}」`);
  }

  const minutes = parseCronField(fields[0], 0, 59, '分钟');
  const hours = parseCronField(fields[1], 0, 23, '小时');
  const daysOfMonth = parseCronField(fields[2], 1, 31, '日期');
  const months = parseCronField(fields[3], 1, 12, '月份', { names: MONTH_NAMES });
  const daysOfWeek = parseCronField(fields[4], 0, 6, '星期', { names: DOW_NAMES, allowSevenSunday: true });

  // Reject impossible calendar combinations when day-of-week is wildcard (e.g. `0 0 31 2 *` = Feb 31).
  if (daysOfWeek.wildcard && !daysOfMonth.wildcard) {
    const possible = [...months.values].some((m) =>
      [...daysOfMonth.values].some((d) => d <= (MAX_DAYS_IN_MONTH[m] ?? 31)),
    );
    if (!possible) {
      throw new Error(`Cron 表达式指定的日期在所选月份中永远不存在：「${expr}」`);
    }
  }

  return {
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: daysOfMonth.values,
    months: months.values,
    daysOfWeek: daysOfWeek.values,
    domWildcard: daysOfMonth.wildcard,
    dowWildcard: daysOfWeek.wildcard,
    normalized,
  };
}

function matchesDay(parsed: ParsedCron, day: number, weekday: number): boolean {
  const domMatch = parsed.daysOfMonth.has(day);
  const dowMatch = parsed.daysOfWeek.has(weekday);
  // POSIX cron rule: when both DOM and DOW are restricted (non-*), match if EITHER matches.
  if (!parsed.domWildcard && !parsed.dowWildcard) {
    return domMatch || dowMatch;
  }
  if (!parsed.domWildcard) return domMatch;
  if (!parsed.dowWildcard) return dowMatch;
  return true;
}

/**
 * Find the next epoch timestamp strictly greater than `afterMs` matching a 5-field cron expression
 * in `timeZone`. Searches up to 5 years ahead (covers Feb 29 leap years).
 */
export function nextCronTimestamp(cronExpr: string, timeZone: string, afterMs: number): number | null {
  const parsed = parseCronExpression(cronExpr);
  const tz = isValidTimezone(timeZone) ? timeZone.trim() : resolveDefaultTimezone();

  // Start at the next whole minute strictly after `afterMs`.
  const startMinuteMs = (Math.floor(afterMs / 60_000) + 1) * 60_000;
  // 5 years in minutes (~2.63M minutes), jumping by hours/days when fields miss so typical search takes < 200 steps.
  const limitMs = startMinuteMs + 5 * 366 * 24 * 60 * 60 * 1000;

  let cursor = startMinuteMs;
  while (cursor <= limitMs) {
    const parts = getZonedParts(cursor, tz);

    if (!parsed.months.has(parts.month)) {
      // Advance safely toward the next month without ever overshooting 00:00 on a 23-hour DST transition day.
      const minDaysInMonth = parts.month === 2 ? 28 : (MAX_DAYS_IN_MONTH[parts.month] ?? 30);
      const daysLeft = minDaysInMonth - parts.day;
      const jumpMinutes =
        daysLeft > 1
          ? (daysLeft - 1) * 24 * 60
          : Math.max(1, (23 - parts.hour) * 60 + (60 - parts.minute) - 60);
      cursor += jumpMinutes * 60_000;
      continue;
    }

    if (!matchesDay(parsed, parts.day, parts.weekday)) {
      // Jump to near midnight of the next day in this zone (at least 1 minute forward, conservative for 23h DST spring-forward days).
      const minutesToNextDay = Math.max(1, (23 - parts.hour) * 60 + (60 - parts.minute) - 60);
      cursor += minutesToNextDay * 60_000;
      continue;
    }

    if (!parsed.hours.has(parts.hour)) {
      const minutesToNextHour = Math.max(1, 60 - parts.minute);
      cursor += minutesToNextHour * 60_000;
      continue;
    }

    if (!parsed.minutes.has(parts.minute)) {
      cursor += 60_000;
      continue;
    }

    return cursor;
  }

  return null;
}

/**
 * Parse human duration strings such as `"30m"`, `"2h"`, `"1d"`, `"90s"`, `"1h30m"`, or numeric ms.
 */
export function parseDurationMs(raw: string | number): number {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) throw new Error('间隔时间必须是正数（毫秒）');
    return Math.round(raw);
  }
  const text = raw.trim().toLowerCase();
  if (!text) throw new Error('间隔时间不能为空');
  if (/^\d+$/.test(text)) {
    const ms = Number(text);
    if (!Number.isFinite(ms) || ms <= 0) throw new Error('间隔时间必须是正数');
    return Math.round(ms);
  }

  const tokenRegex = /(\d+(?:\.\d+)?)\s*(ms|毫秒|s|sec|secs|秒|m|min|mins|分钟|分|h|hr|hrs|小时|时|d|day|days|天|w|周)/g;
  let total = 0;
  let matchedLength = 0;
  for (const match of text.matchAll(tokenRegex)) {
    const amount = Number(match[1]);
    const unit = match[2];
    matchedLength += match[0].length;
    switch (unit) {
      case 'ms':
      case '毫秒':
        total += amount;
        break;
      case 's':
      case 'sec':
      case 'secs':
      case '秒':
        total += amount * 1000;
        break;
      case 'm':
      case 'min':
      case 'mins':
      case '分钟':
      case '分':
        total += amount * 60_000;
        break;
      case 'h':
      case 'hr':
      case 'hrs':
      case '小时':
      case '时':
        total += amount * 3_600_000;
        break;
      case 'd':
      case 'day':
      case 'days':
      case '天':
        total += amount * 86_400_000;
        break;
      case 'w':
      case '周':
        total += amount * 7 * 86_400_000;
        break;
      default:
        break;
    }
  }
  const stripped = text.replace(/\s+/g, '');
  const matchedStripped = [...text.matchAll(tokenRegex)].map((m) => m[0].replace(/\s+/g, '')).join('');
  if (matchedLength === 0 || matchedStripped.length !== stripped.length || !Number.isFinite(total) || total <= 0) {
    throw new Error(`无法解析间隔时间「${raw}」，示例：30m、2h、1d`);
  }
  return Math.round(total);
}

/**
 * Parse a one-shot target time: epoch ms, ISO-8601 string, `"YYYY-MM-DD HH:mm"`, or relative `"in 30m"` / `"+2h"` / `"30m后"`.
 */
export function parseAtTimestamp(raw: string | number, nowMs = Date.now()): number {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) throw new Error('单次执行时间无效');
    // Guard against passing Unix seconds instead of milliseconds.
    return raw < 10_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  const text = raw.trim();
  if (!text) throw new Error('单次执行时间不能为空');
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return n < 10_000_000_000 ? Math.round(n * 1000) : Math.round(n);
  }
  const relativeMatch = text.match(/^(?:in\s+|\+)(.+)$/i) ?? text.match(/^(.+?)(?:后|之后)$/);
  if (relativeMatch) {
    const delta = parseDurationMs(relativeMatch[1]);
    return nowMs + delta;
  }
  // Support `YYYY-MM-DD HH:mm` local ISO shorthand.
  const isoCandidate = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?$/.test(text)
    ? text.replace(/\s+/, 'T')
    : text;
  const parsed = Date.parse(isoCandidate);
  if (!Number.isFinite(parsed)) {
    throw new Error(`无法解析单次执行时间「${raw}」，请使用 ISO 时间（如 2026-11-08T09:00:00+08:00）或相对时间（如 in 30m）`);
  }
  return parsed;
}

/**
 * Validate and normalize a user- or bot-supplied schedule into a canonical `ScheduleSpec`.
 */
export function normalizeScheduleSpec(
  draft: ScheduleDraft,
  options?: { nowMs?: number; allowPastAt?: boolean; minEveryMs?: number },
): ScheduleSpec {
  const nowMs = options?.nowMs ?? Date.now();
  const minEvery = options?.minEveryMs ?? MIN_EVERY_MS;
  const timezone = (draft.timezone?.trim() || resolveDefaultTimezone());
  if (!isValidTimezone(timezone)) {
    throw new Error(`无效的 IANA 时区「${timezone}」（示例：Asia/Shanghai、UTC、America/New_York）`);
  }

  // Infer kind when omitted if exactly one schedule field was supplied.
  const inferredKind: ScheduleKind | undefined =
    draft.kind === 'cron' || draft.kind === 'every' || draft.kind === 'at' || draft.kind === 'watch'
      ? draft.kind
      : draft.cronExpr?.trim()
        ? 'cron'
        : draft.every !== undefined || (draft.everyMs !== undefined && draft.everyMs !== null)
          ? 'every'
          : draft.at !== undefined || (draft.atMs !== undefined && draft.atMs !== null)
            ? 'at'
            : undefined;

  if (!inferredKind) {
    throw new Error('请指定调度类型 kind（cron / every / at / watch）及对应的时间参数');
  }

  if (inferredKind === 'cron') {
    const rawExpr = draft.cronExpr?.trim() ?? '';
    const parsed = parseCronExpression(rawExpr);
    const probe = nextCronTimestamp(parsed.normalized, timezone, nowMs);
    if (probe === null) {
      throw new Error(`Cron 表达式「${rawExpr}」在未来 5 年内没有触发时间`);
    }
    return {
      kind: 'cron',
      cronExpr: parsed.normalized,
      everyMs: null,
      atMs: null,
      timezone,
    };
  }

  // `watch` 与 `every` 共用同一个时间参数（`every` / `everyMs` = N 分钟），只有到点之后的行为不同。
  if (inferredKind === 'every' || inferredKind === 'watch') {
    const rawEvery = draft.every !== undefined ? draft.every : draft.everyMs;
    if (rawEvery === undefined || rawEvery === null || rawEvery === '') {
      throw new Error('固定间隔任务需要提供 every（如 "30m"、"2h"）或 everyMs');
    }
    const everyMs = parseDurationMs(rawEvery);
    if (everyMs < minEvery) {
      throw new Error(`固定间隔不能小于 ${Math.round(minEvery / 1000)} 秒`);
    }
    if (everyMs > MAX_EVERY_MS) {
      throw new Error('固定间隔不能超过 365 天');
    }
    return {
      kind: inferredKind,
      cronExpr: '',
      everyMs,
      atMs: null,
      timezone,
    };
  }

  // `at`
  const rawAt = draft.at !== undefined ? draft.at : draft.atMs;
  if (rawAt === undefined || rawAt === null || rawAt === '') {
    throw new Error('单次定时任务需要提供 at（ISO 时间或 "in 30m"）或 atMs');
  }
  const atMs = parseAtTimestamp(rawAt, nowMs);
  if (!options?.allowPastAt && atMs <= nowMs - 5_000) {
    throw new Error('单次定时任务的触发时间必须在当前时间之后');
  }
  return {
    kind: 'at',
    cronExpr: '',
    everyMs: null,
    atMs,
    timezone,
  };
}

/**
 * Compute the next trigger timestamp strictly after `afterMs` (or `atMs` if not yet executed).
 * Returns `null` when no future run exists.
 */
export function computeNextRunAt(
  spec: ScheduleSpec,
  afterMs: number,
  options?: { lastRunAt?: number | null },
): number | null {
  if (spec.kind === 'cron') {
    return nextCronTimestamp(spec.cronExpr, spec.timezone, afterMs);
  }
  // `watch` 的时钟与 `every` 完全一致：每一档都是一个检查点。
  if (spec.kind === 'every' || spec.kind === 'watch') {
    const interval = spec.everyMs ?? 0;
    if (interval <= 0) return null;
    const anchor = options?.lastRunAt && options.lastRunAt > 0 ? options.lastRunAt : afterMs;
    if (anchor + interval > afterMs) {
      return anchor + interval;
    }
    // Coalesce missed intervals so an offline period never fires a storm of catch-up runs.
    const missedSteps = Math.floor((afterMs - anchor) / interval) + 1;
    return anchor + missedSteps * interval;
  }
  if (spec.kind === 'at') {
    if (!spec.atMs || (options?.lastRunAt && options.lastRunAt >= spec.atMs)) {
      return null;
    }
    return spec.atMs;
  }
  return null;
}

export function formatDurationChinese(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '未知间隔';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `每 ${totalSec} 秒`;
  const totalMin = Math.round(ms / 60_000);
  if (ms % 86_400_000 === 0) {
    const days = ms / 86_400_000;
    return days === 1 ? '每天一次' : `每 ${days} 天`;
  }
  if (ms % 3_600_000 === 0) {
    const hours = ms / 3_600_000;
    return hours === 1 ? '每小时' : `每 ${hours} 小时`;
  }
  if (totalMin < 60) return `每 ${totalMin} 分钟`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `每 ${hours} 小时 ${mins} 分钟` : `每 ${hours} 小时`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatZonedDateTime(epochMs: number, timeZone: string): string {
  const tz = isValidTimezone(timeZone) ? timeZone : resolveDefaultTimezone();
  const parts = getZonedParts(epochMs, tz);
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

/**
 * Human-readable Chinese summary for a `ScheduleSpec`, computed on the backend so the UI
 * renders structured text instead of guessing from cron strings.
 */
export function describeSchedule(spec: ScheduleSpec): string {
  if (spec.kind === 'watch') {
    // `formatDurationChinese` 自己带「每」，直接拼会变成「每 每 10 分钟」；这里按 N 自己组一句。
    const minutes = Math.round((spec.everyMs ?? 0) / 60_000);
    const base =
      minutes >= 1440 && minutes % 1440 === 0
        ? `每 ${minutes / 1440} 天`
        : minutes >= 60 && minutes % 60 === 0
          ? `每 ${minutes / 60} 小时`
          : `每 ${minutes} 分钟`;
    return `${base}检查一次（有内容才跑）`;
  }
  if (spec.kind === 'every') {
    return formatDurationChinese(spec.everyMs ?? 0);
  }
  if (spec.kind === 'at') {
    if (!spec.atMs) return '单次执行';
    return `单次 · ${formatZonedDateTime(spec.atMs, spec.timezone)}`;
  }

  // `cron`: translate common patterns cleanly into Chinese; fall back to `Cron (expr)`.
  try {
    const fields = spec.cronExpr.trim().split(/\s+/);
    if (fields.length !== 5) return `Cron (${spec.cronExpr})`;
    const [minF, hourF, domF, monF, dowF] = fields;

    if (minF.startsWith('*/') && hourF === '*' && domF === '*' && monF === '*' && dowF === '*') {
      return `每 ${minF.slice(2)} 分钟`;
    }
    if (/^\d+$/.test(minF) && hourF === '*' && domF === '*' && monF === '*' && dowF === '*') {
      return Number(minF) === 0 ? '每整点' : `每小时 :${pad2(Number(minF))}`;
    }
    if (/^\d+$/.test(minF) && hourF.startsWith('*/') && domF === '*' && monF === '*' && dowF === '*') {
      return `每 ${hourF.slice(2)} 小时（:${pad2(Number(minF))}）`;
    }
    if (/^\d+$/.test(minF) && /^\d+$/.test(hourF) && monF === '*') {
      const timeStr = `${pad2(Number(hourF))}:${pad2(Number(minF))}`;
      if (domF === '*' && dowF === '*') {
        return `每天 ${timeStr}`;
      }
      if (domF === '*' && (dowF === '1-5' || dowF.toLowerCase() === 'mon-fri')) {
        return `工作日 ${timeStr}`;
      }
      if (domF === '*' && (dowF === '0,6' || dowF === '6,0' || dowF === '6-7')) {
        return `周末 ${timeStr}`;
      }
      if (domF === '*') {
        const parsed = parseCronExpression(spec.cronExpr);
        const days = [...parsed.daysOfWeek].sort((a, b) => (a === 0 ? 7 : a) - (b === 0 ? 7 : b));
        if (days.length === 1) return `每${WEEKDAY_CN[days[0]]} ${timeStr}`;
        return `每${days.map((d) => WEEKDAY_CN[d]).join('、')} ${timeStr}`;
      }
      if (dowF === '*' && /^\d+$/.test(domF)) {
        return `每月 ${Number(domF)} 日 ${timeStr}`;
      }
    }
  } catch {
    // Fall back to raw cron expression below.
  }
  return `Cron · ${spec.cronExpr}`;
}

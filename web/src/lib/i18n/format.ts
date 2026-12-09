import { LOCALE_MESSAGES } from './locales';
import { getActiveLocale } from './storage';
import { translateFromCatalog } from './translate';
import type { UiLocale } from './types';

const INTL_LOCALES: Record<UiLocale, string> = {
  'zh-Hans': 'zh-CN',
  'zh-Hant': 'zh-TW',
  en: 'en-US',
};

export function getIntlLocale(locale: UiLocale = getActiveLocale()): string {
  return INTL_LOCALES[locale];
}

/**
 * Format a timestamp as compact "Today HH:mm" / "M月D日 HH:mm" (zh) or "Nov 22 20:33" (en).
 * Preserves Chinese formatting for zh-Hans/zh-Hant so existing time expectations hold.
 */
export function formatShortDateTime(
  date: Date,
  sameDay: boolean,
  locale: UiLocale = getActiveLocale(),
): string {
  const hours = date.getHours().toString().padStart(2, '0');
  const minutes = date.getMinutes().toString().padStart(2, '0');
  const time = `${hours}:${minutes}`;
  // English keeps `Today HH:mm` for the same day; both Chinese catalogs use 今天 HH:mm.
  if (sameDay) return translateFromCatalog(LOCALE_MESSAGES, locale, 'chat.time.todayAt', { time });
  if (locale === 'en') {
    const md = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(date);
    return `${md} ${time}`;
  }
  return translateFromCatalog(LOCALE_MESSAGES, locale, 'chat.time.monthDayZh', {
    month: date.getMonth() + 1,
    day: date.getDate(),
    time,
  });
}

/**
 * Format uptime seconds for the About page. The server's `uptimeFormatted` is Chinese and stays
 * CLI-only; the web re-formats the raw seconds so the value follows the active locale.
 */
export function formatUptime(seconds: number, locale: UiLocale = getActiveLocale()): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = Math.floor(total % 60);
  const part = (key: string, n: number): string =>
    translateFromCatalog(LOCALE_MESSAGES, locale, key, { n });

  const parts: string[] = [];
  if (days > 0) parts.push(part('settings.about.uptimeDays', days));
  if (hours > 0 || days > 0) parts.push(part('settings.about.uptimeHours', hours));
  if (minutes > 0 || hours > 0 || days > 0) parts.push(part('settings.about.uptimeMinutes', minutes));
  parts.push(part('settings.about.uptimeSeconds', secs));
  return parts.join(' ');
}

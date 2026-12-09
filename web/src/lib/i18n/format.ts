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

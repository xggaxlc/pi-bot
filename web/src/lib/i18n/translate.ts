import { LOCALE_MESSAGES, type MessageKey } from './locales';
import { getActiveLocale } from './storage';
import type { PartialLocaleCatalogs, TranslationParams, UiLocale } from './types';

export function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (full, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) return full;
    const value = params[name];
    return value === undefined || value === null ? full : String(value);
  });
}

/**
 * Translate a key from an arbitrary catalog map.
 * Missing keys ALWAYS fall back to English (`en`), never to Simplified Chinese.
 */
export function translateFromCatalog(
  catalogs: PartialLocaleCatalogs,
  locale: UiLocale,
  key: string,
  params?: TranslationParams,
): string {
  const raw = catalogs[locale]?.[key] ?? catalogs.en?.[key] ?? key;
  return interpolate(raw, params);
}

export function t(key: MessageKey, params?: TranslationParams, localeOverride?: UiLocale): string {
  const locale = localeOverride ?? getActiveLocale();
  return translateFromCatalog(LOCALE_MESSAGES, locale, key, params);
}

/**
 * Look up a dynamic/runtime key (such as backend SettingSpec keys) with strict fallback.
 */
export function tDynamic(
  key: string,
  fallback: string,
  params?: TranslationParams,
  localeOverride?: UiLocale,
): string {
  const locale = localeOverride ?? getActiveLocale();
  const catalog = LOCALE_MESSAGES as PartialLocaleCatalogs;
  const raw = catalog[locale]?.[key] ?? catalog.en?.[key] ?? fallback;
  return interpolate(raw, params);
}

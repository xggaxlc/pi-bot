import { useCallback } from 'react';
import { getActiveLocale, interpolate, useI18n, type TranslationParams, type UiLocale } from '../lib/i18n';

export interface PluginI18n<K extends string> {
  t: (key: K, params?: TranslationParams, locale?: UiLocale) => string;
  useT: () => {
    locale: UiLocale;
    t: (key: K, params?: TranslationParams) => string;
  };
}

function resolvePluginLocale(locale?: string): UiLocale {
  const raw =
    locale ??
    ((typeof document !== 'undefined' ? document.documentElement?.lang : undefined) || getActiveLocale());
  const norm = raw.trim().toLowerCase().replace(/_/g, '-');
  if (norm === 'en' || norm.startsWith('en-')) return 'en';
  if (norm === 'zh-hant' || norm === 'zh-tw' || norm === 'zh-hk' || norm === 'zh-mo') {
    return 'zh-Hant';
  }
  return 'zh-Hans';
}

/**
 * Create a lightweight typed i18n helper for kernel plugin client bundles.
 *
 * - Supports `{param}` interpolation via the host `interpolate` helper.
 * - Falls back `zh-Hant -> zh-Hans -> en` (and `zh-Hans -> en`, never `en -> zh-Hans`).
 * - `useT()` subscribes to the active host UI locale through `useI18n()`.
 */
export function createPluginI18n<K extends string>(
  bundles: Record<UiLocale, Record<K, string>>,
): PluginI18n<K> {
  const lookup = (locale: UiLocale, key: K, params?: TranslationParams): string => {
    const template =
      locale === 'zh-Hant'
        ? (bundles['zh-Hant']?.[key] ?? bundles['zh-Hans']?.[key] ?? bundles.en?.[key] ?? key)
        : locale === 'zh-Hans'
          ? (bundles['zh-Hans']?.[key] ?? bundles.en?.[key] ?? key)
          : (bundles.en?.[key] ?? key);
    return interpolate(template, params);
  };

  const t = (key: K, params?: TranslationParams, locale?: UiLocale): string =>
    lookup(resolvePluginLocale(locale), key, params);

  const useT = (): { locale: UiLocale; t: (key: K, params?: TranslationParams) => string } => {
    const { locale: hostLocale } = useI18n();
    const locale = resolvePluginLocale(hostLocale);
    const translate = useCallback(
      (key: K, params?: TranslationParams) => lookup(locale, key, params),
      [locale],
    );
    return { locale, t: translate };
  };

  return { t, useT };
}

import { useCallback } from 'react';
import {
  getActiveLocale,
  interpolate,
  matchLocaleTag,
  useI18n,
  type TranslationParams,
  type UiLocale,
} from '../lib/i18n';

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
    (getActiveLocale() || (typeof document !== 'undefined' ? document.documentElement?.lang : undefined));
  return matchLocaleTag(raw) ?? 'zh-Hans';
}

function readBundleEntry<K extends string>(
  bundle: Record<K, string> | undefined,
  key: K,
): string | undefined {
  if (!bundle || !Object.prototype.hasOwnProperty.call(bundle, key)) return undefined;
  return bundle[key];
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
        ? (readBundleEntry(bundles['zh-Hant'], key) ??
          readBundleEntry(bundles['zh-Hans'], key) ??
          readBundleEntry(bundles.en, key) ??
          key)
        : locale === 'zh-Hans'
          ? (readBundleEntry(bundles['zh-Hans'], key) ?? readBundleEntry(bundles.en, key) ?? key)
          : (readBundleEntry(bundles.en, key) ?? key);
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

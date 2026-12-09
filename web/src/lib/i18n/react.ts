import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { MessageKey } from './locales';
import {
  applyLocaleToDocument,
  getActiveLocale,
  getStoredLocalePreference,
  setLocalePreference,
  subscribeLocale,
} from './storage';
import { t, tDynamic } from './translate';
import type { LocalePreference, TranslationParams, UiLocale } from './types';

const getActiveLocaleSnapshot = (): UiLocale => getActiveLocale();
const getPreferenceSnapshot = (): LocalePreference => getStoredLocalePreference();

export function useLocale(): UiLocale {
  const locale = useSyncExternalStore(subscribeLocale, getActiveLocaleSnapshot, getActiveLocaleSnapshot);
  useEffect(() => {
    applyLocaleToDocument(locale);
  }, [locale]);
  return locale;
}

export function useLocalePreference(): {
  preference: LocalePreference;
  locale: UiLocale;
  setPreference: (next: LocalePreference) => void;
} {
  const preference = useSyncExternalStore(subscribeLocale, getPreferenceSnapshot, getPreferenceSnapshot);
  const locale = useLocale();
  const setPreference = useCallback((next: LocalePreference) => {
    setLocalePreference(next);
  }, []);
  return { preference, locale, setPreference };
}

export function useI18n(): {
  locale: UiLocale;
  t: (key: MessageKey, params?: TranslationParams) => string;
  tDynamic: (key: string, fallback: string, params?: TranslationParams) => string;
} {
  const locale = useLocale();
  const translate = useCallback(
    (key: MessageKey, params?: TranslationParams) => t(key, params, locale),
    [locale],
  );
  const translateDynamic = useCallback(
    (key: string, fallback: string, params?: TranslationParams) => tDynamic(key, fallback, params, locale),
    [locale],
  );
  return { locale, t: translate, tDynamic: translateDynamic };
}

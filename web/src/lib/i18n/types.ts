export type UiLocale = 'zh-Hans' | 'zh-Hant' | 'en';
export type LocalePreference = 'auto' | UiLocale;
export type TranslationParams = Record<string, string | number>;
export type PartialLocaleCatalogs = Record<UiLocale, Partial<Record<string, string>>>;

export const SUPPORTED_LOCALES: readonly UiLocale[] = ['zh-Hans', 'zh-Hant', 'en'];
export const LOCALE_PREFERENCES: readonly LocalePreference[] = ['auto', 'zh-Hans', 'zh-Hant', 'en'];
export const LOCALE_STORAGE_KEY = 'pibot:locale';

export interface NavigatorLike {
  languages?: readonly string[] | null;
  language?: string | null;
}

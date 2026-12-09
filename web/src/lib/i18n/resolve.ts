import type { LocalePreference, NavigatorLike, UiLocale } from './types';

export function isValidUiLocale(value: unknown): value is UiLocale {
  return value === 'zh-Hans' || value === 'zh-Hant' || value === 'en';
}

export function isValidLocalePreference(value: unknown): value is LocalePreference {
  return value === 'auto' || isValidUiLocale(value);
}

/**
 * Match a single BCP-47 language tag to one of the three supported UI locales.
 * Returns `null` when unrecognized so callers can try the next tag or fall back to `'en'`.
 */
export function matchLocaleTag(tag: unknown): UiLocale | null {
  if (typeof tag !== 'string') return null;
  const normalized = tag.trim().toLowerCase().replace(/_/g, '-');
  if (!normalized) return null;
  const subtags = normalized.split('-').filter(Boolean);
  if (subtags.length === 0) return null;
  const primary = subtags[0];
  if (primary === 'en') return 'en';
  if (primary === 'zh') {
    if (subtags.some((part) => part === 'hant' || part === 'tw' || part === 'hk' || part === 'mo')) {
      return 'zh-Hant';
    }
    if (subtags.length === 1 || subtags.some((part) => part === 'hans' || part === 'cn' || part === 'sg')) {
      return 'zh-Hans';
    }
    return null;
  }
  return null;
}

/**
 * Resolve browser language preference (`navigator.languages`, falling back to `navigator.language`).
 * Unrecognized languages (including `fr`, `ja`, etc.) fall back to `'en'`.
 */
export function resolveBrowserLocale(nav?: NavigatorLike | null): UiLocale {
  const target = nav === undefined ? (typeof navigator !== 'undefined' ? navigator : undefined) : nav;
  if (!target) return 'en';

  const candidates: string[] = [];
  if (Array.isArray(target.languages)) {
    for (const item of target.languages) {
      if (typeof item === 'string' && item.trim()) candidates.push(item);
    }
  }
  if (candidates.length === 0 && typeof target.language === 'string' && target.language.trim()) {
    candidates.push(target.language);
  }

  for (const candidate of candidates) {
    const matched = matchLocaleTag(candidate);
    if (matched) return matched;
  }
  return 'en';
}

export function resolveEffectiveLocale(preference: LocalePreference, nav?: NavigatorLike | null): UiLocale {
  if (isValidUiLocale(preference)) return preference;
  return resolveBrowserLocale(nav);
}

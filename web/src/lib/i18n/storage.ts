import { isValidLocalePreference, resolveEffectiveLocale } from './resolve';
import { LOCALE_STORAGE_KEY, type LocalePreference, type NavigatorLike, type UiLocale } from './types';

let fallbackPreference: LocalePreference = 'auto';
let storageFailed = false;
let globalListenersAttached = false;
const listeners = new Set<() => void>();

function getLocalStorageSafe(): Storage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function getStoredLocalePreference(): LocalePreference {
  if (storageFailed) return fallbackPreference;
  const storage = getLocalStorageSafe();
  if (!storage) return fallbackPreference;
  try {
    const raw = storage.getItem(LOCALE_STORAGE_KEY);
    if (isValidLocalePreference(raw)) return raw;
    return 'auto';
  } catch {
    return fallbackPreference;
  }
}

export function getActiveLocale(nav?: NavigatorLike | null): UiLocale {
  return resolveEffectiveLocale(getStoredLocalePreference(), nav);
}

export function applyLocaleToDocument(locale: UiLocale): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  document.documentElement.lang = locale;
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function setLocalePreference(pref: LocalePreference): UiLocale {
  const normalized: LocalePreference = isValidLocalePreference(pref) ? pref : 'auto';
  fallbackPreference = normalized;
  if (typeof window !== 'undefined') {
    const storage = getLocalStorageSafe();
    if (storage) {
      try {
        storage.setItem(LOCALE_STORAGE_KEY, normalized);
        storageFailed = false;
      } catch {
        storageFailed = true;
      }
    } else {
      storageFailed = true;
    }
  } else {
    storageFailed = false;
  }
  const active = getActiveLocale();
  applyLocaleToDocument(active);
  notifyListeners();
  return active;
}

export function resetLocaleStateForTests(): void {
  fallbackPreference = 'auto';
  storageFailed = false;
  const storage = getLocalStorageSafe();
  if (storage) {
    try {
      storage.removeItem(LOCALE_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  notifyListeners();
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== LOCALE_STORAGE_KEY && event.key !== null) return;
  storageFailed = false;
  if (event.newValue === null) {
    fallbackPreference = 'auto';
  } else if (isValidLocalePreference(event.newValue)) {
    fallbackPreference = event.newValue;
  }
  applyLocaleToDocument(getActiveLocale());
  notifyListeners();
}

function handleLanguageChange(): void {
  if (getStoredLocalePreference() === 'auto') {
    applyLocaleToDocument(getActiveLocale());
    notifyListeners();
  }
}

function ensureGlobalListeners(): void {
  if (globalListenersAttached || typeof window === 'undefined') return;
  globalListenersAttached = true;
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('storage', handleStorageEvent);
    window.addEventListener('languagechange', handleLanguageChange);
  }
}

function teardownGlobalListeners(): void {
  if (!globalListenersAttached || typeof window === 'undefined') return;
  globalListenersAttached = false;
  if (typeof window.removeEventListener === 'function') {
    window.removeEventListener('storage', handleStorageEvent);
    window.removeEventListener('languagechange', handleLanguageChange);
  }
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  ensureGlobalListeners();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      teardownGlobalListeners();
    }
  };
}

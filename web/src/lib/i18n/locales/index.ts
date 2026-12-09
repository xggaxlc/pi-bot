import type { UiLocale } from '../types';
import { enMessages, type MessageKey } from './en';
import { zhHansMessages } from './zh-Hans';
import { zhHantMessages } from './zh-Hant';

export type { MessageKey };

export const LOCALE_MESSAGES: Record<UiLocale, Record<MessageKey, string>> = {
  'zh-Hans': zhHansMessages,
  'zh-Hant': zhHantMessages,
  en: enMessages,
};

import { t } from './i18n';
import type { ModelInfo, ThinkingLevel } from '../types';

/** Every level, weakest → strongest. Only used when a model does not report its own list. */
export const THINKING_ORDER: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** id → label. The submenu is driven by what the model supports, this only names the entries. */
export const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: 'Off (关闭推理)',
  minimal: 'Min',
  low: 'Low (标准)',
  medium: 'Medium (中等)',
  high: 'High (深度思考)',
  xhigh: 'XHigh',
  max: 'Max (极致推理)',
};

/**
 * Levels the model accepts, straight from the catalog (D30: the model is the only source of truth).
 * The full list is only a fallback for "no model object at all" — never for a model that reports nothing.
 */
export const thinkingLevelsOf = (model: ModelInfo | undefined): ThinkingLevel[] =>
  model ? model.thinkingLevels : THINKING_ORDER;

/**
 * Same rule pi-ai applies server-side (`clampThinkingLevel`): the requested level if supported, else the
 * nearest *stronger* one, else the nearest weaker one, else the first supported level.
 */
export const clampToModel = (level: ThinkingLevel, levels: ThinkingLevel[]): ThinkingLevel => {
  if (levels.includes(level)) return level;
  const from = THINKING_ORDER.indexOf(level);
  if (from === -1) return levels[0] ?? 'off';
  for (let i = from; i < THINKING_ORDER.length; i += 1) {
    if (levels.includes(THINKING_ORDER[i])) return THINKING_ORDER[i];
  }
  for (let i = from - 1; i >= 0; i -= 1) {
    if (levels.includes(THINKING_ORDER[i])) return THINKING_ORDER[i];
  }
  return levels[0] ?? 'off';
};

/** Default when the bot has no explicit level: the middle of the model's list, mirroring the backend. */
export const middleLevel = (levels: ThinkingLevel[]): ThinkingLevel =>
  levels[Math.floor((levels.length - 1) / 2)] ?? 'medium';

/** Short form for the trigger and the selected row. `xhigh` used to fall through to "Low". */
export const formatThinkingLabel = (level: ThinkingLevel): string => {
  switch (level) {
    case 'off':
      return 'Off';
    case 'minimal':
      return 'Min';
    case 'low':
      return 'Low';
    case 'medium':
      return 'Medium';
    case 'high':
      return 'High';
    case 'xhigh':
      return 'XHigh';
    case 'max':
      return 'Max';
    default:
      return level;
  }
};

export function getThinkingLabel(level: ThinkingLevel): string {
  switch (level) {
    case 'off':
      return t('dialogs.thinking.off');
    case 'low':
      return t('dialogs.thinking.low');
    case 'medium':
      return t('dialogs.thinking.medium');
    case 'high':
      return t('dialogs.thinking.high');
    case 'max':
      return t('dialogs.thinking.max');
    default:
      return THINKING_LABELS[level] ?? String(level);
  }
}

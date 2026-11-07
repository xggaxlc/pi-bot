import type { BotAvatar, BotTemplateSummary } from '../types';

/** The settings panel's two lists. The server already sorts each namespace, so this only splits. */
export function groupTemplates<T extends { source: 'builtin' | 'user' }>(
  templates: readonly T[],
): { builtin: T[]; user: T[] } {
  return {
    builtin: templates.filter((template) => template.source === 'builtin'),
    user: templates.filter((template) => template.source === 'user'),
  };
}

/**
 * What the create-bot form pre-fills when a template is selected — `null` means "blank bot", which keeps the
 * fallback avatar and an empty name.
 */
export function draftFromTemplate(
  template: Pick<BotTemplateSummary, 'name' | 'avatar'> | null | undefined,
  fallback: BotAvatar,
): { name: string; avatar: BotAvatar } {
  if (!template) return { name: '', avatar: { ...fallback } };
  return { name: template.name, avatar: { ...template.avatar } };
}

/** Whether a chosen avatar still matches the template's, i.e. whether a post-create PATCH is needed. */
export function avatarDiffers(a: BotAvatar, b: BotAvatar): boolean {
  return a.shape !== b.shape || a.color !== b.color;
}

import type { BotAvatar } from '../types';

/** Whether a chosen avatar still matches the template's, i.e. whether a post-create PATCH is needed. */
export function avatarDiffers(a?: BotAvatar | null, b?: BotAvatar | null): boolean {
  if (!a || !b) return false;
  return a.icon !== b.icon || a.color !== b.color || a.shape !== b.shape;
}

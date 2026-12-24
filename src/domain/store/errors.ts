import fs from 'node:fs';
import { botDir } from '../../config.js';
import { readTrashedBotIds } from '../trash.js';
import type { BotConfig } from '../types.js';

export class BotIdInvalidError extends Error {
  constructor(readonly botId: string) {
    super(`Bot ID「${botId}」不合法：只允许小写字母、数字、连字符，且以字母或数字开头，长度 1-40 字符`);
    this.name = 'BotIdInvalidError';
  }
}

export const TRASH_ID_OCCUPIED_MESSAGE = '这个 ID 的 Bot 还在回收站里，请先恢复它，或等它到期清除后再用。';

export class BotIdExistsError extends Error {
  constructor(readonly botId: string, message = `Bot ID「${botId}」已被占用`) {
    super(message);
    this.name = 'BotIdExistsError';
  }
}

export class BotIdInTrashError extends BotIdExistsError {
  constructor(botId: string) {
    super(botId, TRASH_ID_OCCUPIED_MESSAGE);
    this.name = 'BotIdInTrashError';
  }
}

export class BotDeletionConflictError extends Error {}

export class ReorderBotNotFoundError extends Error {
  constructor(readonly botId: string) {
    super(`Bot 不存在: ${botId}`);
    this.name = 'ReorderBotNotFoundError';
  }
}

export class ReorderGroupNotFoundError extends Error {
  constructor(readonly groupId: string) {
    super(`组不存在: ${groupId}`);
    this.name = 'ReorderGroupNotFoundError';
  }
}

export class ReorderInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReorderInvalidError';
  }
}

export function compareOrderNumbers(a: number | undefined, b: number | undefined): number {
  if (a !== undefined && b !== undefined) return a - b;
  if (a !== undefined) return -1;
  if (b !== undefined) return 1;
  return 0;
}

export function assertUniqueNonEmptyIds(ids: readonly string[], label: string): string[] {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new ReorderInvalidError(`${label} 列表不能为空`);
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id) throw new ReorderInvalidError(`${label} 列表中存在空 ID`);
    if (seen.has(id)) throw new ReorderInvalidError(`${label} 列表中存在重复 ID: ${id}`);
    seen.add(id);
    normalized.push(id);
  }
  return normalized;
}

export function assertBotNotLocked(bot: BotConfig): void {
  if (bot.locked) throw new BotDeletionConflictError('取消锁定后可删除');
}

const BOT_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function isValidBotId(id: string): boolean {
  return BOT_ID_RE.test(id);
}

export function assertBotIdAvailable(id: string, taken: Set<string>, trashed?: ReadonlySet<string>): void {
  if (!isValidBotId(id)) {
    throw new BotIdInvalidError(id);
  }
  if (taken.has(id) || fs.existsSync(botDir(id))) {
    throw new BotIdExistsError(id);
  }
  const trashIds = trashed ?? readTrashedBotIds();
  if (trashIds.has(id)) {
    throw new BotIdInTrashError(id);
  }
}

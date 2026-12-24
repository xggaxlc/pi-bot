import fs from 'node:fs';
import { botDir } from '../../config.js';
import { BOT_TRANSFER_BOT_ID_RE } from '../../contracts/bot-transfer.js';
import type { BotTransferBotMeta } from '../../contracts/bot-transfer.js';
import { loadAcpConfig } from '../../domain/acp-config.js';
import type { DomainStore } from '../../domain/store.js';
import { TrashReadError, readTrashedBotIds } from '../../domain/trash.js';
import { BotTransferError } from './errors.js';

// ------------------------------------------------------------------ 目标 id / 分组 / 工作目录

const BOT_ID_RE = BOT_TRANSFER_BOT_ID_RE;

/** 源 id 在目标实例能落地的基础 id：不合法就 slug 一下（中文 / 大写 / 超长都走这条）。 */
export function baseTargetId(sourceId: string): string {
  if (BOT_ID_RE.test(sourceId)) return sourceId;
  const cleaned = sourceId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return BOT_ID_RE.test(cleaned) ? cleaned : 'bot';
}

/** `${base}-2` / `${base}-3`…，并保证不超过 40 字符（截断 base，别截掉后缀）。 */
function suffixed(base: string, n: number): string {
  const suffix = `-${n}`;
  const head = base.slice(0, Math.max(1, 40 - suffix.length)).replace(/-+$/, '');
  return `${head || 'bot'}${suffix}`;
}

/**
 * 目标 id：源 id 可用就用它；目标实例已存在同 id 就 `-2` / `-3`…（规格 §0.4，原 Bot 一行不动）。
 *
 * `taken` 是这一单里已经分配出去的 id（同一个包里两只同源 id 时不能撞在一起）。
 */
export function allocateTargetId(
  store: DomainStore,
  sourceId: string,
  taken: Set<string> = new Set(),
): string {
  let trashed: ReadonlySet<string>;
  try {
    trashed =
      typeof (store as Partial<DomainStore>).readTrashedBotIds === 'function'
        ? store.readTrashedBotIds()
        : readTrashedBotIds();
  } catch (error) {
    if (error instanceof TrashReadError) {
      throw new BotTransferError('import_failed', error.message, 503);
    }
    throw error;
  }
  const base = baseTargetId(sourceId);
  let candidate = base;
  for (let n = 2; n <= 1000; n += 1) {
    if (
      !taken.has(candidate) &&
      !trashed.has(candidate) &&
      !store.getBot(candidate) &&
      !fs.existsSync(botDir(candidate))
    ) {
      taken.add(candidate);
      return candidate;
    }
    candidate = suffixed(base, n);
  }
  throw new BotTransferError('bad_schema', `Bot ${sourceId} 在目标实例上找不到可用 id（已试到 ${candidate}）`);
}

/** 分组：目标实例没有这个 id → null（+ warning）。不做按名字猜。 */
export function resolveGroup(store: DomainStore, group: string | null): { group: string | null; warning?: string } {
  if (!group) return { group: null };
  if (store.getGroup(group)) return { group };
  return { group: null, warning: `分组 ${group} 不存在，已改为未分组` };
}

/**
 * ACP 直连配置能不能落到目标实例（M2）。
 *
 * `acpAgentId` 指的是**目标实例** `acp.json` 里的条目：写一个不存在的 id，这只 Bot 每次发消息都会失败
 * （`acp-direct-chat` 按 id 查配置）。所以目标没有这个智能体时不写字段、退回普通 Bot，并且**必须**在
 * 逐只 warning 里说明「ACP 配置未迁移」—— M2 的问题就是这里原来什么都不说。
 */
export function resolveAcp(meta: BotTransferBotMeta): {
  acpAgentId?: string;
  acpModel?: string;
  acpThinkingLevel?: string;
  warning?: string;
} {
  if (!meta.acpAgentId) return {};
  const agent = loadAcpConfig().acpAgents?.[meta.acpAgentId];
  if (!agent) {
    return {
      warning: `这只 Bot 直连 ACP 智能体 ${meta.acpAgentId}，目标实例没有这个智能体：ACP 配置未迁移，导入后按普通 Bot 运行（要恢复请先在「设置 → ACP 智能体」添加它，再手工绑定）`,
    };
  }
  return {
    acpAgentId: meta.acpAgentId,
    ...(meta.acpModel ? { acpModel: meta.acpModel } : {}),
    ...(meta.acpThinkingLevel ? { acpThinkingLevel: meta.acpThinkingLevel } : {}),
    warning: `ACP 配置已迁移（智能体 ${meta.acpAgentId}）`,
  };
}

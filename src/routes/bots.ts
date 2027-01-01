// Bot 域路由（D129 Step 2）：原 src/server.ts 的 `// ---- bots` 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import { arr, bool, nullable, num, obj, oneOf, opt, str, union, unknown } from '@earendil-works/pi-schema';
import { loadAcpConfig } from '../domain/acp-config.js';
import { buildAcpModelPin } from '../contracts/acp-model-identity.js';
import { validateAcpModel } from '../domain/acp-model.js';
import { loadCompactionSettings } from '../domain/compaction.js';
import { normalizeBotSecurityPatch } from '../domain/security.js';
import { BotDeletionConflictError, BotIdExistsError, BotIdInvalidError, TemplateExistsError } from '../domain/store.js';
import { TrashReadError } from '../domain/trash.js';
import type { Conversation, Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import type { MemoryStore } from '../memory/store.js';
import type { BackgroundJobService } from '../runtime/background-jobs.js';
import type { ConversationService } from '../runtime/conversation-service.js';
import type { ModelManager } from '../runtime/models.js';
import type { StopAll } from '../runtime/stop-all.js';
import { botDir } from '../config.js';
import { listAcpAgentsStatus } from '../runtime/acp-manager.js';
import { closeBotSessionsUnderDir } from '../runtime/delete-lockers/release.js';
import { parseKillPids } from '../runtime/delete-lockers/kill.js';
import { botDirLockers, DIR_LOCKERS_KILL_UNSUPPORTED_MESSAGE } from '../runtime/delete-lockers/service.js';
import { InvalidKillPidsError } from '../runtime/delete-lockers/types.js';
import { buildBotExport, exportFileName } from '../runtime/bot-export.js';
import type { BotPurgeResult } from '../runtime/delete-cascade.js';
import { resolveConfiguredModelRef } from '../runtime/work-subagent-model.js';
import { createZip } from '../util/zip.js';
import { createLogger } from '../log.js';
import { parseJsonBody, reorderFailure, templateFailure } from './http.js';

const log = createLogger('bot-export');

const modelRefSchema = obj(
  {
    provider: str(),
    // 真实 DTO 是 `ModelRef { provider, modelId }`（`src/contracts/bot.ts`），`bot.yaml` 存的也是 `modelId`。
    // 写成 `id` 会让 UI 换模型（`ModelSelector` 发 `{provider, modelId}`）每次都被这张 schema 判成 400。
    modelId: str(),
  },
  { open: true },
);

const createBotSchema = obj(
  {
    name: opt(str()),
    id: opt(unknown()),
    title: opt(nullable(str())),
    avatar: opt(nullable(obj({}, { open: true }))),
    soul: opt(nullable(str())),
    model: opt(nullable(union([str(), modelRefSchema]))),
    fallbackModel: opt(nullable(union([str(), modelRefSchema]))),
    thinkingLevel: opt(nullable(oneOf(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const))),
    acpAgentId: opt(nullable(str())),
    acpModel: opt(nullable(str())),
    acpThinkingLevel: opt(nullable(str())),
    group: opt(nullable(str())),
    template: opt(nullable(str())),
  },
  { open: true },
);

const updateBotSchema = obj(
  {
    name: opt(str()),
    title: opt(str()),
    avatar: opt(nullable(obj({}, { open: true }))),
    soul: opt(str()),
    memory: opt(str()),
    model: opt(nullable(union([str(), modelRefSchema]))),
    fallbackModel: opt(nullable(union([str(), modelRefSchema]))),
    defaultEnv: opt(nullable(str())),
    thinkingLevel: opt(nullable(oneOf(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const))),
    acpAgentId: opt(nullable(str())),
    acpModel: opt(nullable(str())),
    acpThinkingLevel: opt(nullable(str())),
    pinned: opt(unknown()),
    locked: opt(bool()),
    sortOrder: opt(nullable(num())),
    pinnedOrder: opt(nullable(num())),
    group: opt(nullable(str())),
    plugins: opt(nullable(obj({}, { open: true }))),
    security: opt(nullable(obj({}, { open: true }))),
    overrides: opt(nullable(obj({}, { open: true }))),
    maxDepth: opt(nullable(num())),
  },
  { open: true },
);

const stopAllSchema = obj({
  conversationId: opt(str()),
  reason: opt(str()),
});

const cloneBotSchema = obj({
  name: opt(str()),
  copyMemory: opt(bool()),
  copySkills: opt(bool()),
});

const reorderBotsSchema = obj({
  section: oneOf(['pinned', 'group', 'ungrouped'] as const),
  groupId: opt(nullable(str())),
  botIds: arr(str(), { minItems: 1, uniqueItems: true }),
});

/** `POST /api/bots/:id/dir-lockers/kill` 的 body：`pids` 自己校（1–20 个正整数，`parseKillPids`）。
 *
 * `pids` 用 `opt()`：缺字段也要回 400 `invalid_pids`（而不是 schema 那套 `bad_request`）—— 两者对调用方
 * 是同一种错误，前端只需要认一个 code。
 */
const killLockersSchema = obj({ pids: opt(unknown()) }, { open: true });

/**
 * `?purgeConversations=` 的解析（R-17 段 2 / D204）。
 *
 * 缺省 = `false`（不传参数 = 今天的行为）。认识的真 / 假词表之外一律 `undefined`，调用方 400：
 * 猜错的方向只有一个——把「我没说要删」执行成删。所以这里不 `Boolean(value)`。
 */
function parsePurgeFlag(value: string | undefined): boolean | undefined {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return undefined;
}

/** Normalize HTTP `fallbackModel` input into the stored string form, strictly validating object refs against the catalog. */
function resolveFallbackModelValue(
  models: ModelManager,
  raw: BotConfig['model'] | string | null | undefined,
): { ok: true; value: string | undefined } | { ok: false; message: string } {
  if (raw === null || raw === undefined) return { ok: true, value: undefined };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return { ok: true, value: trimmed || undefined };
  }
  const checked = resolveConfiguredModelRef(models, {
    provider: raw.provider,
    modelId: raw.modelId,
  });
  if (!checked.ok) return checked;
  return { ok: true, value: `${checked.model.provider}/${checked.model.modelId}` };
}

export interface BotsRouteDeps {
  readonly db: Pick<BotDb, 'db'>;
  readonly store: DomainStore;
  readonly memory: Pick<MemoryStore, 'read' | 'replaceAll'>;
  readonly models: ModelManager;
  readonly backgroundJobs: Pick<BackgroundJobService, 'stopForBot'>;
  readonly harnessInstance: Harness;
  deleteScheduledTasksForBot(botId: string): Promise<number>;
  ensureDmThread(botId: string): Promise<Conversation>;
  isBotDm(botId: string, conversationId: string): Promise<boolean>;
  listThreads(botId?: string): ReturnType<ConversationService['listThreads']>;
  previewStopAll(botId: string, conversationId: string): ReturnType<StopAll['previewStopAll']>;
  purgeBotConversations(botId: string, options?: { at?: number; createdBefore?: number }): Promise<BotPurgeResult>;
  refreshMemory(conversationId: string): Promise<void>;
  settleTasksOfDeletedBot(input: { botId: string; botName: string }): Promise<{ settled: number }>;
  stopAllWork(botId: string, options: Parameters<StopAll['stopAllWork']>[1]): ReturnType<StopAll['stopAllWork']>;
}

export function registerBots(app: Hono, platform: BotsRouteDeps): void {
  function botPayload(bot: BotConfig) {
    const memory = platform.memory.read('bot', bot);
    return {
      ...bot,
      soul: platform.store.readSoul(bot.id),
      cwd: platform.store.resolveCwd(bot),
      memory: { text: memory.text, used: memory.used, limit: memory.limit },
      // Transitional: an old cached bundle still reads this. Compaction has no bot level any more.
      effectiveCompaction: loadCompactionSettings(),
    };
  }

  app.get('/api/bots', (c) => c.json(platform.store.listBots()));

  app.put('/api/bots/reorder', async (c) => {
    const body = await parseJsonBody(c, reorderBotsSchema);
    try {
      const bots = platform.store.reorderBots({
        section: body.section,
        groupId: body.groupId,
        botIds: body.botIds,
      });
      return c.json({ ok: true, bots });
    } catch (error) {
      return reorderFailure(c, error);
    }
  });

  app.get('/api/bots/:id', (c) => {
    const bot = platform.store.getBot(c.req.param('id'));
    if (!bot) return c.json({ error: 'Bot 不存在' }, 404);
    return c.json(botPayload(bot));
  });

  /**
   * The bot's one and only conversation. A bot has exactly one DM thread; task threads are execution
   * contexts, not conversations the user can open. `ensureDmThread` creates it on first use, so the
   * UI always gets an id even before the first message.
   */
  app.get('/api/bots/:id/thread', async (c) => {
    const id = c.req.param('id');
    if (!platform.store.getBot(id)) return c.json({ error: 'Bot 不存在' }, 404);
    const conversation = await platform.ensureDmThread(id);
    return c.json({ conversationId: String(conversation.id) });
  });

  app.post('/api/bots', async (c) => {
    const body = (await parseJsonBody(c, createBotSchema)) as {
      name?: string;
      id?: string;
      title?: string | null;
      avatar?: BotConfig['avatar'] | null;
      soul?: string | null;
      model?: BotConfig['model'] | string | null;
      fallbackModel?: BotConfig['model'] | string | null;
      thinkingLevel?: BotConfig['thinkingLevel'] | null;
      acpAgentId?: string | null;
      acpModel?: string | null;
      acpThinkingLevel?: string | null;
      group?: string | null;
      template?: string | null;
    };
    if (!body.name?.trim()) return c.json({ error: 'name 必填' }, 400);
    if (body.group && !platform.store.getGroup(body.group)) return c.json({ error: '组不存在' }, 400);
    if (body.id !== undefined && typeof body.id !== 'string') {
      return c.json({ error: 'id 必须是字符串' }, 400);
    }
    const acpAgentId = typeof body.acpAgentId === 'string' && body.acpAgentId.trim() ? body.acpAgentId.trim() : undefined;
    if (acpAgentId && !loadAcpConfig().acpAgents?.[acpAgentId]) {
      return c.json({ error: `ACP 智能体 "${acpAgentId}" 不存在` }, 400);
    }
    const acpModel = typeof body.acpModel === 'string' && body.acpModel.trim() ? body.acpModel.trim() : undefined;
    const acpStatuses = listAcpAgentsStatus();
    const acpModelError = validateAcpModel(acpAgentId, acpModel, acpStatuses);
    if (acpModelError) return c.json({ error: acpModelError }, 400);
    const acpModelPin = buildAcpModelPin(acpAgentId, acpModel, acpStatuses.find((item) => item.id === acpAgentId)?.models);
    const acpThinkingLevel =
      typeof body.acpThinkingLevel === 'string' && body.acpThinkingLevel.trim()
        ? body.acpThinkingLevel.trim()
        : undefined;
    const id = typeof body.id === 'string' ? (body.id.trim() || body.id) : undefined;
    try {
      let resolvedModel: BotConfig['model'];
      if (acpAgentId) {
        resolvedModel = undefined;
      } else if (typeof body.model === 'string') {
        resolvedModel = body.model ? platform.models.resolve(body.model) : platform.models.defaultModelRef();
      } else if (body.model) {
        const checked = resolveConfiguredModelRef(platform.models, {
          provider: body.model.provider,
          modelId: body.model.modelId,
        });
        if (!checked.ok) return c.json({ error: checked.message }, 400);
        resolvedModel = checked.model;
      } else {
        resolvedModel = platform.models.defaultModelRef();
      }
      const checkedFallback = resolveFallbackModelValue(platform.models, body.fallbackModel);
      if (!checkedFallback.ok) return c.json({ error: checkedFallback.message }, 400);
      const resolvedFallbackModel = checkedFallback.value;
      const template = typeof body.template === 'string' && body.template.trim() ? body.template.trim() : undefined;
      const bot = template
        ? platform.store.createBotFromTemplate(template, {
            name: body.name,
            id,
            title: body.title ?? undefined,
            avatar: body.avatar ?? undefined,
            soul: body.soul ?? undefined,
            model: resolvedModel,
            fallbackModel: resolvedFallbackModel,
            thinkingLevel: body.thinkingLevel ?? undefined,
            acpAgentId,
            acpModel,
            acpModelPin,
            acpThinkingLevel,
            group: body.group ?? null,
          })
        : platform.store.createBot({
            name: body.name,
            id,
            title: body.title ?? undefined,
            avatar: body.avatar ?? undefined,
            soul: body.soul ?? undefined,
            model: resolvedModel,
            fallbackModel: resolvedFallbackModel,
            thinkingLevel: body.thinkingLevel ?? undefined,
            acpAgentId,
            acpModel,
            acpModelPin,
            acpThinkingLevel,
            group: body.group ?? null,
          });
      return c.json(bot);
    } catch (error) {
      if (error instanceof BotIdExistsError) {
        return c.json({ error: error.message }, 409);
      }
      if (error instanceof BotIdInvalidError) {
        return c.json({ error: error.message }, 400);
      }
      if (error instanceof TrashReadError) {
        return c.json({ error: error.message }, 503);
      }
      if (body.template) return templateFailure(c, error);
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.patch('/api/bots/:id', async (c) => {
    const id = c.req.param('id');
    if (!platform.store.getBot(id)) return c.json({ error: 'Bot 不存在' }, 404);
    const body = (await parseJsonBody(c, updateBotSchema)) as Partial<Omit<BotConfig, 'fallbackModel'>> & {
      soul?: string;
      memory?: string;
      model?: BotConfig['model'] | string | null;
      fallbackModel?: BotConfig['model'] | string | null;
    };
    // Body parsing yields: use the current config so a concurrent toggle is not overwritten.
    const existing = platform.store.getBot(id);
    if (!existing) return c.json({ error: 'Bot 不存在' }, 404);
    const { soul, memory, model, fallbackModel, ...patch } = body;
    delete patch.id;
    delete patch.createdAt;
    delete patch.updatedAt;
    delete patch.acpModelPin;
    if ('name' in patch) {
      const name = typeof patch.name === 'string' ? patch.name.trim() : '';
      if (!name) return c.json({ error: '名称不能为空' }, 400);
      patch.name = name.slice(0, 80);
    }
    if ('title' in patch && typeof patch.title === 'string') patch.title = patch.title.trim().slice(0, 80);
    // `approvalMode` is retired: silently ignore stale callers without writing or erroring.
    delete (patch as Record<string, unknown>).approvalMode;
    if ('security' in patch) {
      const normalized = normalizeBotSecurityPatch(patch.security, existing.security);
      if (!normalized.ok) return c.json({ error: normalized.error }, 400);
      patch.security = normalized.value;
    }
    if ('acpAgentId' in patch) {
      const nextAcpId = typeof patch.acpAgentId === 'string' && patch.acpAgentId.trim() ? patch.acpAgentId.trim() : undefined;
      if (nextAcpId && !loadAcpConfig().acpAgents?.[nextAcpId]) {
        return c.json({ error: `ACP 智能体 "${nextAcpId}" 不存在` }, 400);
      }
      // 解绑与改绑都级联清理旧智能体的 acpModel / acpThinkingLevel，避免孤儿配置挂到新智能体名下；
      // 改绑时同一次 PATCH 显式传入的新值保留（下面两个字段的规范化在后面执行）。
      if (!nextAcpId) {
        // 解绑优先：同一次 PATCH 即使又带了 acpModel / acpThinkingLevel，也不能把孤儿配置写回来。
        patch.acpModel = undefined;
        patch.acpThinkingLevel = undefined;
      } else if (nextAcpId !== (existing.acpAgentId ?? undefined)) {
        if (!('acpModel' in patch)) patch.acpModel = undefined;
        if (!('acpThinkingLevel' in patch)) patch.acpThinkingLevel = undefined;
      }
      patch.acpAgentId = nextAcpId;
    }
    if ('acpModel' in patch) {
      patch.acpModel = typeof patch.acpModel === 'string' && patch.acpModel.trim() ? patch.acpModel.trim() : undefined;
    }
    if ('acpThinkingLevel' in patch) {
      patch.acpThinkingLevel =
        typeof patch.acpThinkingLevel === 'string' && patch.acpThinkingLevel.trim()
          ? patch.acpThinkingLevel.trim()
          : undefined;
    }
    const nextAcpAgentId = 'acpAgentId' in patch ? patch.acpAgentId : existing.acpAgentId;
    const nextAcpModel = 'acpModel' in patch ? patch.acpModel : existing.acpModel;
    const acpStatuses = listAcpAgentsStatus();
    // 已选的模型可能暂时不在列表里：没换模型就不校验，否则改标题、思考等级也会失败。
    const acpChoiceChanged = nextAcpAgentId !== existing.acpAgentId || nextAcpModel !== existing.acpModel;
    const acpModelError = acpChoiceChanged ? validateAcpModel(nextAcpAgentId, nextAcpModel, acpStatuses) : undefined;
    if (acpModelError) return c.json({ error: acpModelError }, 400);
    if ('acpModel' in patch) {
      const models = acpStatuses.find((item) => item.id === nextAcpAgentId)?.models;
      patch.acpModelPin =
        buildAcpModelPin(nextAcpAgentId, nextAcpModel, models) ?? (acpChoiceChanged ? undefined : existing.acpModelPin);
    }
    let targetPinned = existing.pinned;
    let targetPinnedOrder = existing.pinnedOrder;
    if ('pinned' in patch) {
      targetPinned = patch.pinned === true ? true : undefined;
      if (targetPinned === undefined) targetPinnedOrder = undefined;
      delete patch.pinned;
    }
    let targetSortOrder = existing.sortOrder;
    if ('group' in patch) {
      const group = typeof patch.group === 'string' ? patch.group.trim() : '';
      if (!group) patch.group = null;
      else if (!platform.store.getGroup(group)) return c.json({ error: '组不存在' }, 400);
      else patch.group = group;
      if ((patch.group ?? null) !== (existing.group ?? null)) {
        targetSortOrder = undefined;
      }
    }
    // `workspace` is retired: a bot's working directory is always its own `bots/<id>/home`. A request that still
    // sends the field is ignored here rather than rejected — an old cached frontend must not 400 on an unrelated
    // edit — and it is never persisted, so it cannot come back as a cwd.
    delete (patch as Record<string, unknown>).workspace;
    let resolvedModel = existing.model;
    if (model === null || model === '') {
      resolvedModel = undefined;
    } else if (model !== undefined) {
      if (typeof model === 'string') {
        resolvedModel = platform.models.resolve(model);
      } else {
        const checked = resolveConfiguredModelRef(platform.models, {
          provider: model.provider,
          modelId: model.modelId,
        });
        if (!checked.ok) return c.json({ error: checked.message }, 400);
        resolvedModel = checked.model;
      }
    }
    let resolvedFallbackModel = existing.fallbackModel;
    if (fallbackModel !== undefined) {
      const checked = resolveFallbackModelValue(platform.models, fallbackModel);
      if (!checked.ok) return c.json({ error: checked.message }, 400);
      resolvedFallbackModel = checked.value;
    }
    if (typeof memory === 'string') {
      const written = platform.memory.replaceAll('bot', memory, { ...existing, ...patch, id }, {
        botId: id,
        source: 'ui',
      });
      if (!written.ok) return c.json({ error: written.message }, 400);
    }
    const resolvedPinnedOrder =
      targetPinned === true
        ? 'pinnedOrder' in patch
          ? (patch.pinnedOrder ?? undefined)
          : targetPinnedOrder
        : undefined;
    const resolvedSortOrder =
      'sortOrder' in patch ? (patch.sortOrder ?? undefined) : targetSortOrder;

    let next: BotConfig;
    try {
      next = platform.store.saveBot({
        ...existing,
        ...patch,
        id,
        pinned: targetPinned,
        pinnedOrder: resolvedPinnedOrder,
        sortOrder: resolvedSortOrder,
        model: resolvedModel,
        fallbackModel: resolvedFallbackModel,
      });
    } catch (error) {
      if (error instanceof BotDeletionConflictError) return c.json({ error: error.message }, 409);
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    if (typeof soul === 'string') platform.store.writeSoul(id, soul);

    // Sidebar metadata does not change the prompt. Model, thinking, persona, name, and memory do.
    const onlySidebarMetadata = Object.keys(body).every(
      (key) =>
        key === 'group' || key === 'pinned' || key === 'locked' || key === 'sortOrder' || key === 'pinnedOrder',
    );
    if (!onlySidebarMetadata) {
      const threads = await platform.listThreads(id);
      for (const thread of threads) {
        await platform.refreshMemory(thread.conversationId);
      }
    }

    const saved = platform.store.getBot(id) ?? next;
    return c.json(botPayload(saved));
  });

  /**
   * 导出这只 Bot（R-17 段 1 / G-12，D195）：SOUL / 记忆 / 技能 / 会话 Markdown 打成一个 zip。
   *
   * 只读路由：业务在 `runtime/bot-export.ts`，这里只判「Bot 在不在」与写响应头。错误正文只给固定 `code`——
   * 500 的正文可能是 SQLite 原文（G-16 的教训），客户端不该看到。
   */
  app.get('/api/bots/:id/export', async (c) => {
    const id = c.req.param('id');
    const bot = platform.store.getBot(id);
    if (!bot) return c.json({ error: 'Bot 不存在', code: 'bot_not_found' }, 404);
    const at = Date.now();
    let zip: Buffer;
    try {
      const bundle = await buildBotExport({
        bot,
        db: platform.db.db,
        harness: platform.harnessInstance,
        now: () => at,
      });
      zip = createZip(bundle.files, { now: new Date(at) });
    } catch (error) {
      log.error(`导出 Bot ${id} 失败`, error);
      return c.json({ error: '导出失败', code: 'export_failed' }, 500);
    }
    return c.body(new Uint8Array(zip), 200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${exportFileName(id, at)}"`,
      'Content-Length': String(zip.length),
      'Cache-Control': 'no-store',
    });
  });

  /**
   * 删 Bot。**不传 `purgeConversations` 时行为与今天逐字一致**：目录进回收站，两个库一行不动
   * （R-17 段 2 / D204 的反控就是这一条）。
   *
   * `?purgeConversations=1` 才走「连同对话一起删」：`thread_index` / `work_items` 打标记（账本要留），
   * `runtime.db` 的正文物理删。为什么不给正文也留标记位，见 `delete-cascade.ts` 的
   * `purgeRuntimeConversations()` 头注。
   *
   * 顺序：结算工单 → 删定时任务 → 停后台任务 → 关掉 ACP 会话（cwd 在这个目录里的）→ **清理对话** → 目录进
   * 回收站。清理失败就 500 且目录**不动**：那句话是真的（Bot 还在原处），而重试是安全的（标记不覆盖已标记的
   * 行、DELETE 已删的行是 no-op）。
   *
   * Windows 上目录 rename 会被占用挡住（`EPERM` / `EACCES` / `EBUSY`）：先等 500ms 重试一次，仍失败则**不抛
   * 500**，而是 409 `code:'bot_dir_locked'` + 占用进程列表，前端据此给「结束选中的进程并继续删除」。非
   * Windows 与其它错误码的响应与今天逐字一致。
   */
  app.delete('/api/bots/:id', async (c) => {
    const id = c.req.param('id');
    const bot = platform.store.getBot(id);
    if (!bot) return c.json({ error: 'Bot 不存在' }, 404);
    const purge = parsePurgeFlag(c.req.query('purgeConversations'));
    if (purge === undefined) {
      return c.json(
        { error: `purgeConversations 只接受 1/true/yes/on 或 0/false/no/off：${c.req.query('purgeConversations')}` },
        400,
      );
    }
    try {
      return await platform.store.withBotDeletion(bot, async () => {
        // D119: a deleted executor will never finish its work-order session, so its unfinished tasks must be settled
        // here — before the bot is gone (the notice names it), and so the concurrency quota is clean if the same id is re-created.
        await platform.settleTasksOfDeletedBot({ botId: id, botName: bot.name });
        await platform.deleteScheduledTasksForBot(id);
        await platform.backgroundJobs.stopForBot(id, 'Bot 已删除');
        // 平台自己的 ACP 子进程把工作目录顶在 `bots/<id>` 里时，Windows 的 `rename` 永远 EPERM，而 Restart
        // Manager 查不到这种占用（没有文件句柄）。所以在清正文与搬目录之前，先把 cwd 在这个目录里的会话关掉
        // 并等进程退出；放在 purge 之前，是为了不让一个还活着的进程往已经删掉的会话里写。
        await closeBotSessionsUnderDir(botDir(id));
        let purged: BotPurgeResult | undefined;
        if (purge) {
          try {
            purged = await platform.purgeBotConversations(id);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            log.error(`清理 Bot ${id} 的对话失败`, error);
            return c.json({ error: `清理对话失败，Bot 仍保留在原处（重试是安全的）：${message}` }, 500);
          }
        }
        // G-5 / D152: the directory moves into `trash/`. A failed move leaves the bot in place, so the caller must
        // see it: a 200 here while the bot is still listed would look like the settle above already committed.
        //
        // Windows 上这一步还会被别的进程挡住（编辑器 / 杀毒 / 停在目录里的终端）。「认哪种错误码算占用、要不要
        // 先等 500ms 重试一次」都在 service 里，这里只看结果：`locked` → 409 + 占用列表，其余 → 今天的 500。
        const outcome = await botDirLockers.renameBotDir(id, () => {
          // 第二次之前确认 Bot 还在：`store.deleteBot` 对不存在的 id 本来就是 no-op，这一步只是不让「已经搬走
          // 了之后又搬一次」留下第二个回收站条目。
          if (!platform.store.getBot(id)) return;
          platform.store.deleteBot(id);
        });
        if (!outcome.ok) {
          if (outcome.kind === 'failed') {
            if (outcome.error instanceof BotDeletionConflictError) throw outcome.error;
            const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
            return c.json({ error: `删除失败，Bot 仍保留在原处：${message}` }, 500);
          }
          return c.json(
            {
              error: outcome.error,
              code: outcome.code,
              detail: outcome.detail,
              lockers: outcome.lockers,
              truncated: outcome.truncated,
              ...(outcome.scanError ? { scanError: outcome.scanError } : {}),
            },
            409,
          );
        }
        // 没传参数时响应与今天逐字一致：`{"ok":true}`。
        return purge ? c.json({ ok: true, purge: purged }) : c.json({ ok: true });
      });
    } catch (error) {
      if (error instanceof BotDeletionConflictError) return c.json({ error: error.message }, 409);
      throw error;
    }
  });

  /**
   * 列出「谁占着这个 Bot 的目录」（规格 §2.2）。只读，不结束任何进程。
   *
   * Bot 不存在 404；其余一律 200 —— 枚举不了（非 Windows / 没 PowerShell / 超时）也是 200 +
   * `supported:false`：那不是 HTTP 错误，是「这个环境看不到」，前端靠它区分「没人占用」与「查不出来」。
   */
  app.get('/api/bots/:id/dir-lockers', async (c) => {
    const id = c.req.param('id');
    if (!platform.store.getBot(id)) return c.json({ error: 'Bot 不存在' }, 404);
    return c.json(await botDirLockers.scan(id));
  });

  /**
   * 结束占用进程（规格 §2.3）。**不在这里执行删除**：前端拿到结果自己重试 `DELETE`，这样「删到一半」的状态
   * 只有一个来源。
   *
   * 授权只用**新扫描**的结果：客户端那份 pid 列表只是候选，不在新列表里、`canKill:false`、以及 pi-bot 自己/它
   * 的祖先链一律进 `failed`。`"哪些 pid 能杀"` 的判断在 `delete-lockers/kill.ts`，路由只管 HTTP。
   */
  app.post('/api/bots/:id/dir-lockers/kill', async (c) => {
    const id = c.req.param('id');
    if (!platform.store.getBot(id)) return c.json({ error: 'Bot 不存在' }, 404);
    const body = await parseJsonBody(c, killLockersSchema);
    const parsed = parseKillPids(body.pids);
    if (!parsed.ok) return c.json({ code: 'invalid_pids', error: parsed.message }, 400);
    if (!botDirLockers.supportsLockers()) {
      return c.json({ code: 'unsupported', error: DIR_LOCKERS_KILL_UNSUPPORTED_MESSAGE }, 400);
    }
    try {
      return c.json(await botDirLockers.kill(id, parsed.pids));
    } catch (error) {
      // service 会再校一次（它也是直接调用方，不只路由）：两边不一致时以 400 收口，不可能变成 500。
      if (error instanceof InvalidKillPidsError) {
        return c.json({ code: 'invalid_pids', error: error.message }, 400);
      }
      throw error;
    }
  });

  /**
   * 「全部停止」(C1-c)。预览和执行共用 `Platform` 的同一套列举，路由只校验和转发（规格 §1）。
   *
   * 校验在动工作树之前：Bot 不存在 404（同 `GET /api/bots/:id`）；`conversationId` 缺失或不是该 Bot 的 DM →
   * 400，什么都不写。单项取消失败不升成 5xx（结果里逐项报），只有编排自己抛错才 500。
   */
  app.get('/api/bots/:id/stop-all/preview', async (c) => {
    const id = c.req.param('id');
    if (!platform.store.getBot(id)) return c.json({ error: 'Bot 不存在' }, 404);
    const conversationId = (c.req.query('conversationId') ?? '').trim();
    if (!(await platform.isBotDm(id, conversationId))) {
      return c.json({ error: '全部停止只作用于这个 Bot 的主对话' }, 400);
    }
    try {
      return c.json(await platform.previewStopAll(id, conversationId));
    } catch (error) {
      log.error(`previewStopAll failed for bot ${id}`, error);
      return c.json({ error: '获取待停止任务失败，请稍后重试' }, 500);
    }
  });

  app.post('/api/bots/:id/stop-all', async (c) => {
    const id = c.req.param('id');
    if (!platform.store.getBot(id)) return c.json({ error: 'Bot 不存在' }, 404);
    const body = await parseJsonBody(c, stopAllSchema);
    const conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
    if (!(await platform.isBotDm(id, conversationId))) {
      return c.json({ error: '全部停止只作用于这个 Bot 的主对话' }, 400);
    }
    try {
      return c.json(
        await platform.stopAllWork(id, {
          conversationId,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
        }),
      );
    } catch (error) {
      // Everything before the first cancellation can be retried safely: the tree has not moved yet (§4).
      log.error(`stopAllWork failed for bot ${id}`, error);
      return c.json({ error: '全部停止执行失败，请稍后重试' }, 500);
    }
  });

  app.post('/api/bots/:id/clone', async (c) => {
    const body = await parseJsonBody(c, cloneBotSchema);
    if (!body.name?.trim()) return c.json({ error: 'name 必填' }, 400);
    try {
      return c.json(
        platform.store.cloneBot(c.req.param('id'), {
          name: body.name,
          copyMemory: Boolean(body.copyMemory),
          copySkills: Boolean(body.copySkills),
        }),
      );
    } catch (error) {
      if (error instanceof TrashReadError) {
        return c.json({ error: error.message }, 503);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  /**
   * Save a bot as a user template.
   *
   * The id is derived from the bot's name, so a second bot with the same name would silently replace the first
   * persona. That now needs `?overwrite=1`; without it the answer is 409 (D50).
   */
  app.post('/api/bots/:id/template', (c) => {
    const botId = c.req.param('id');
    // Same shape as `GET /api/skills/:botId`: a missing bot is 404, not a generic 400 from `requireBot`.
    if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在', code: 'bot_not_found' as const }, 404);
    const overwrite = c.req.query('overwrite') === '1';
    try {
      return c.json({ ok: true, templateId: platform.store.saveAsTemplate(botId, { overwrite }) });
    } catch (error) {
      if (error instanceof TemplateExistsError) return templateFailure(c, error);
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });
}

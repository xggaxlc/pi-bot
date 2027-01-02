import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { getCurrentSystemPrompt } from '@earendil-works/pi-ai';
import type { Cursor, EntryRecord, Harness } from '@earendil-works/pi-durable';
import { HostKeyChangedError } from '@earendil-works/pi-env';
import type { BotDb } from '../db.js';
import { getEnvironment, type EnvironmentHostKeyRecord } from '../domain/environments.js';
import { resolvePluginIds, type PluginMeta } from '../domain/plugins.js';
import { effectiveRules, loadSecurityPolicy } from '../domain/security.js';
import { resolveSettings } from '../domain/settings.js';
import { promoteAuditSummary, promotePrivateSkill } from '../domain/skill-promote.js';
import type { SkillPromoteInput, SkillPromoteResult } from '../domain/skill-promote.js';
import { savePrivateSkill } from '../domain/skill-save.js';
import type { SkillSaveInput, SkillSaveResult } from '../domain/skill-save.js';
import { skillIndexCache } from '../domain/skills-cache.js';
import {
  collapseWhitespace,
  findSkill,
  readSkill as readSkillBody,
  readSkillHelper,
  skillFileListing,
  skillRootPaths,
} from '../domain/skills.js';
import type {
  Skill,
  SkillCatalog,
  SkillFileListing,
  SkillFileReadResult,
  SkillReadResult,
} from '../domain/skills.js';
import type { DomainStore } from '../domain/store.js';
import { createLogger } from '../log.js';
import { resolveMemoryConfig } from '../memory/config.js';
import type { MemoryDb } from '../memory/db.js';
import { createDmDistillTask, dmDistillStateKey } from '../memory/distill.js';
import { bumpConsolidationActivity } from '../memory/consolidate.js';
import { appendJournalLine } from '../memory/journal.js';
import { AppThread } from '../domain/docs.js';
import { EnvironmentsPool, HostKeyMismatchError } from './environments-pool.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import { promptPreviewOf } from './live-view.js';
import type { PromptPreviewView, ThreadEntry } from './live-view.js';
import type { ApprovalsController, Decision, EvaluationInput } from './approvals.js';
import {
  applyBackgroundApprovalPolicy,
  approvalSessionKindLabel,
  approvalSessionKindOf,
} from './approval-helpers.js';
import type { RiskClassifier } from './risk-classifier.js';
import type { BotConfig } from '../domain/types.js';

const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

/** 一轮提示词的翻页：一页 50 条、最多 20 页（R-18）。工具输出能把一条输入压得很深，但不必读完整份会话。 */
const PROMPT_PREVIEW_PAGE = 50;
const PROMPT_PREVIEW_SCAN_PAGES = 20;

// ------------------------------------------------------------ environments

export async function scanEnvironmentHostKey(
  pool: EnvironmentsPool,
  envId: string,
): Promise<{ lines: string[]; fingerprints: string[] }> {
  const env = getEnvironment(envId);
  if (!env) throw new Error(`运行环境不存在: ${envId}`);
  return await pool.scanHostKey(env);
}

export async function acceptEnvironmentHostKey(
  pool: EnvironmentsPool,
  envId: string,
  lines: readonly string[],
): Promise<EnvironmentHostKeyRecord | undefined> {
  const env = getEnvironment(envId);
  if (!env) throw new Error(`运行环境不存在: ${envId}`);
  // G-19：不信任客户端回传的行，服务端实时再扫一次并逐行严格比对，只写服务端扫到的行。
  let scanned: { lines: string[] };
  try {
    scanned = await pool.scanHostKey(env);
  } catch (err) {
    if (err instanceof HostKeyChangedError) throw err;
    throw new HostKeyMismatchError(envId);
  }
  const norm = (xs: readonly string[]): string[] =>
    [...new Set(xs.map((l) => l.trim()).filter((l) => l.length > 0))].sort();
  const server = norm(scanned.lines);
  const client = norm(lines);
  if (server.length === 0 || server.length !== client.length || server.some((l, i) => l !== client[i])) {
    throw new HostKeyMismatchError(envId);
  }
  await pool.acceptHostKey(env, scanned.lines);
  // 指纹与接受时间由池在写 known_hosts 后落地（D139），这里读回给路由展示。
  return getEnvironment(envId)?.hostKey;
}

export async function forgetEnvironmentHostKey(pool: EnvironmentsPool, envId: string): Promise<void> {
  const env = getEnvironment(envId);
  if (!env) throw new Error(`运行环境不存在: ${envId}`);
  await pool.forgetHostKey(env);
}

export async function probeEnvironment(
  pool: EnvironmentsPool,
  envId: string,
): Promise<{
  platform: string;
  arch: string;
  home: string;
  warnings: string[];
  daemonInfo?: {
    version: string;
    pid: number;
    cwd: string;
  };
}> {
  const env = getEnvironment(envId);
  if (!env) throw new Error(`运行环境不存在: ${envId}`);
  return await pool.probe(env);
}

export function closeEnvironmentConnection(pool: EnvironmentsPool, envId: string): void {
  pool.closeConnection(envId);
}

// ------------------------------------------------------------------ skills

export function listSkills(botId: string): Skill[] {
  return skillIndexCache.indexFor(botId);
}

export function skillCatalog(
  botId: string,
): SkillCatalog & { roots: { private: string; shared: string; agents: string; builtin: string } } {
  return { ...skillIndexCache.catalogFor(botId), roots: skillRootPaths(botId) };
}

export function readSkill(botId: string, name: string): SkillReadResult {
  return readSkillBody(listSkills(botId), name);
}

export function listSkillFiles(botId: string, name: string): SkillFileListing {
  const found = findSkill(listSkills(botId), name);
  if (found.ok === false) return found;
  return { ok: true, ...skillFileListing(found.skill) };
}

export function readSkillFile(botId: string, name: string, file: string): SkillFileReadResult {
  const found = findSkill(listSkills(botId), name);
  if (found.ok === false) return { ok: false, reason: found.reason, path: file };
  return readSkillHelper(found.skill, file);
}

export function saveSkill(
  db: BotDb,
  input: SkillSaveInput & { botId: string; conversationId?: string },
): SkillSaveResult {
  const { botId, conversationId, ...rest } = input;
  const result = savePrivateSkill({ botId, ...rest });
  if (result.ok === false) return result;
  const description = collapseWhitespace(rest.description ?? '').slice(0, 60);
  db.recordSkillEvent({
    botId,
    name: result.name,
    op: 'save',
    overwrite: !result.created,
    conversationId: conversationId ?? null,
    summary: `${result.created ? '新建' : '覆盖'}技能 ${result.name}（私有）：写入 ${result.written.join('、')}；描述「${description}」${result.overridesShared ? '；共享目录有同名技能，本 Bot 改用私有这份' : ''}`,
  });
  return result;
}

export function promoteSkill(
  db: BotDb,
  input: SkillPromoteInput & { botId: string; conversationId?: string },
): SkillPromoteResult {
  const { botId, conversationId, ...rest } = input;
  const result = promotePrivateSkill({ botId, ...rest });
  if (result.ok === false) return result;
  db.recordSkillEvent({
    botId,
    name: result.name,
    op: 'promote',
    overwrite: result.replaced,
    conversationId: conversationId ?? null,
    summary: promoteAuditSummary(result),
  });
  return result;
}

// ---------------------------------------------------------- prompt preview

export async function promptPreview(harness: Harness, conversationId: string): Promise<PromptPreviewView> {
  const empty = (reason: 'no-round' | 'unavailable'): PromptPreviewView => ({ conversationId, at: 0, empty: reason });
  try {
    const conversation = await harness.conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return empty('unavailable');
    let cursor: Cursor | undefined;
    for (let page = 0; page < PROMPT_PREVIEW_SCAN_PAGES; page += 1) {
      const chunk = await conversation.entries({ order: 'descending' }, PROMPT_PREVIEW_PAGE, cursor, ctx);
      for (const record of chunk.items) {
        const found = promptPreviewOf(record);
        if (found) {
          const contextView = await conversation.context(ctx);
          const systemPrompt = getCurrentSystemPrompt(contextView.messages);
          return {
            conversationId,
            ...found,
            ...(systemPrompt ? { systemPrompt } : {}),
          };
        }
      }
      cursor = chunk.next;
      if (!cursor) break;
    }
    return empty('no-round');
  } catch (error) {
    log.warn(`reading the prompt preview of ${conversationId} failed`, error);
    return empty('unavailable');
  }
}

export async function lastUserMessage(
  harness: Harness,
  toThreadEntry: (record: EntryRecord) => ThreadEntry | undefined,
  conversationId: string,
): Promise<string> {
  try {
    const conversation = await harness.conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return '';
    const page = await conversation.entries({ order: 'descending' }, 20, undefined, ctx);
    for (const record of page.items) {
      const entry = toThreadEntry(record);
      if (entry?.role === 'user' && entry.text.trim()) return entry.text;
    }
  } catch (error) {
    log.warn(`reading the last user message of ${conversationId} failed`, error);
  }
  return '';
}

// --------------------------------------------------------- memory helpers

export function appendJournal(
  memoryDb: MemoryDb,
  input: { botId: string; text: string; src: string; onceKey?: string },
): boolean {
  if (input.onceKey && memoryDb.state(input.onceKey)) return false;
  const written = appendJournalLine({ botId: input.botId, text: input.text, src: input.src });
  if (written && input.onceKey) memoryDb.setState(input.onceKey, JSON.stringify({ at: Date.now() }));
  // 每条落盘的 journal 都是一次整合活动；入队判定（双门槛）由调用方在拿到 harness 后做。
  if (written) bumpConsolidationActivity(memoryDb, input.botId);
  return written;
}

export async function enqueueDmDistill(
  deps: {
    harness: Harness;
    store: DomainStore;
    memoryDb: MemoryDb;
    dmDistillTask: ReturnType<typeof createDmDistillTask>;
    /** `PLUGIN_META`，由 `platform.ts` 注入：本文件不直接 import `plugins/index`，免得多出一条 platform 环。 */
    knownPlugins: PluginMeta[];
  },
  conversationId: string,
  reason: 'compact' | 'reset',
): Promise<void> {
  try {
    const thread = await deps.harness.snapshot(AppThread, conversationIdOf(conversationId), ctx);
    if (!thread || thread.kind !== 'dm') return;
    const bot = deps.store.getBot(thread.botId);
    if (!bot) return;
    if (!resolvePluginIds({ bot, known: deps.knownPlugins }).includes('memory')) return;
    const config = resolveMemoryConfig(bot);
    if (config.autoReview !== 'review' && config.autoReview !== 'both') return;
    const conversation = await deps.harness.conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return;
    const newest = await conversation.entries({ order: 'descending' }, 1, undefined, ctx);
    const headEntryId = newest.items[0] ? String(newest.items[0].id) : '';
    if (!headEntryId) return;
    if (deps.memoryDb.state(dmDistillStateKey(conversationId, headEntryId))) return;
    await deps.harness.commit(async (tx) => {
      await tx.createTask(
        deps.dmDistillTask,
        { conversationId, reason, headEntryId },
        { ownership: { kind: 'conversation' }, conversationId: conversationIdOf(conversationId), background: true },
      );
    }, ctx);
  } catch (error) {
    log.warn(`enqueueing dm distillation for ${conversationId} failed`, error);
  }
}

export async function evaluatePlatformCall(
  deps: {
    approvals: ApprovalsController;
    riskClassifier: RiskClassifier;
    store: DomainStore;
    db: BotDb;
    whoIs: (conversationId: string) => Promise<{ bot: BotConfig; thread?: { env?: string; cwd?: string; taskId?: string } | undefined }>;
  },
  input: EvaluationInput,
): Promise<Decision> {
  const base = await deps.approvals.evaluateCall(input);
  const { bot, thread } = await deps.whoIs(input.conversationId);
  const policy = loadSecurityPolicy();
  const { preset } = effectiveRules(policy, bot.security);
  const settings = resolveSettings(bot.id).values;
  const classified = await deps.riskClassifier.classify({
    botId: bot.id,
    preset,
    autoMode: settings['security.autoMode'] === true,
    tool: input.tool,
    args: input.args,
    cwd: deps.store.resolveCwd(bot),
    base,
  });
  const sessionKind = approvalSessionKindOf(thread);
  const backgroundApproval = policy.backgroundApproval ?? 'auto_allow';
  const bgAdjusted = applyBackgroundApprovalPolicy({
    decision: classified.decision,
    sessionKind,
    backgroundApproval,
  });
  if (bgAdjusted.autoAllowed) {
    deps.db.audit({
      botId: bot.id,
      conversationId: input.conversationId,
      taskId: input.taskId,
      tool: input.tool,
      capability: bgAdjusted.decision.capability,
      decision: 'allow',
      detail: `后台会话边界内自动放行（${approvalSessionKindLabel(sessionKind)}）：${bgAdjusted.decision.reason}`,
    });
    return bgAdjusted.decision;
  }
  if (classified.source !== 'base' || bgAdjusted.decision !== classified.decision) {
    deps.db.audit({
      botId: bot.id,
      conversationId: input.conversationId,
      taskId: input.taskId,
      tool: input.tool,
      capability: bgAdjusted.decision.capability,
      decision: bgAdjusted.decision.decision,
      detail: bgAdjusted.decision.reason,
    });
  }
  return bgAdjusted.decision;
}

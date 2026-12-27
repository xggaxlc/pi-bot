/**
 * G-7 用量采集接线（R-01 段 2）：把一次 run 结束后的 `pi.usage` **差量**送进 `usage_daily`（段 1 的
 * `recordUsageDelta`）。本文件只负责「什么时候读、读谁的、出错了怎么办」，差量 / 游标逻辑一个字都不在这里。
 *
 * ## 为什么是这个时机
 *
 * `pi.usage` 是**会话级累积文档**（不是事件流），所以采集只能「结束时读一次、和游标做差」。三个入口的收口点：
 *
 * 1. **任意一轮正常结束**：`generation` 的 `afterRun` 钩子（`src/plugins/usage.ts`）。DM 只有这一处能看见——
 *    它的 run 循环在 pi-durable 里，平台没有自己的「DM 轮末」回调。
 * 2. **工单 / 分身的终态**：`WorkRuntime.deliverTerminalWork`（`work-runtime.ts`） / 取消口。`afterRun` 在失败 / 中止时**不跑**，
 *    所以那一笔用量要靠这里补上（否则会话再也不跑，这段用量就永远不入账）。
 * 3. **定时运行的终态**：`WorkRuntime.deliverRoutineWork`（completed / failed / cancelled 都走）。
 *
 * 2 / 3 与 1 会重复读同一个会话：**这是安全的**，游标就是幂等键，第二次读的差量恒为 0（段 1 的判据）。
 *
 * ## 三条纪律
 *
 * 1. **不进调用方的事务**：`recordUsageDelta` 自带 `BEGIN IMMEDIATE`（写 `bot.db`）。这里只把它包在一层
 *    **`runtime.db` 的 commit** 里（差集是两个连接、两个文件），所以不会撞 SQLite 的嵌套事务。
 * 2. **同一会话串行**：差量在 `BEGIN IMMEDIATE` 之前读游标，两个并发调用会各读一次旧水位、把同一段用量记两遍。
 *    本文件按 `conversationId` 串成一条 promise 链，重叠的收口排队，不并发读游标。
 * 3. **绝不影响收尾**：用量是账，不是业务。任何失败只 `warn` 一行，返回 `undefined`——工单 / 定时结算不能因为
 *    记不上账而失败。
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import { createLogger } from '../log.js';
import { AppThread } from '../domain/docs.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import type { AcpTurnUsageReport } from './acp-direct-chat.js';
import type { AcpTurnTokenUsage } from './acp/manager/types.js';
import {
  classifyAcpUsage,
  enforceAcpUsageInvariants,
  worseAcpUsageStatus,
  type AcpUsageStatus,
} from './acp/usage-normalize.js';
import {
  recordAcpCumulativeUsage,
  recordDirectUsage,
  recordUsageDelta,
  type UsageDeltaResult,
} from './usage-ledger.js';

const log = createLogger('usage');

export interface UsagePostDeps {
  /** `bot.db`：两张用量表在里面（`usage_daily` / `usage_cursor`）。 */
  readonly db: BotDb;
  /** 取当前 Harness（`start()` 之后才有，所以是取值函数）。 */
  readonly harness: () => Harness;
  /** 测试注入假时钟；默认 `Date.now`（`day` 就是按它切出来的）。 */
  readonly now?: () => number;
}

/** 一次入账的结果；`undefined` = 没记（会话还没有 `app.thread`，或者记的时候出错了）。 */
export type UsagePost = (conversationId: string) => Promise<UsageDeltaResult | undefined>;

/**
 * 造一个「按会话串行」的入账函数。返回的函数**永不 reject**（见文件头第 3 条）。
 */
export function createUsagePost(deps: UsagePostDeps): UsagePost {
  const chains = new Map<string, Promise<unknown>>();

  const post: UsagePost = (conversationId) => {
    const previous = chains.get(conversationId) ?? Promise.resolve();
    // `catch` 一下上一条：它失败了不该把后面排队的全部带塌。
    const run = previous.catch(() => undefined).then(() => postOne(deps, conversationId));
    chains.set(conversationId, run);
    void run.then(
      () => {
        if (chains.get(conversationId) === run) chains.delete(conversationId);
      },
      () => {
        if (chains.get(conversationId) === run) chains.delete(conversationId);
      },
    );
    return run;
  };
  return post;
}

/** `partial` / `unavailable` 的告警去重：同一 (agent, conversation, status) 只说一次，键数量封顶。 */
const USAGE_STATUS_WARNED = new Set<string>();
const USAGE_STATUS_WARN_MAX = 1_000;

function cleanLogField(value: string): string {
  // oxlint-disable-next-line eslint/no-control-regex -- 日志字段清洗控制字符防止日志注入
  return value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
}

function warnUsageStatusOnce(
  status: AcpUsageStatus,
  report: AcpTurnUsageReport,
  agentId: string,
  detail: string,
): void {
  if (status === 'complete') return;
  const conversationId = report.conversationId.trim();
  const key = `${agentId}\u0000${conversationId}\u0000${status}`;
  if (USAGE_STATUS_WARNED.has(key)) return;
  if (USAGE_STATUS_WARNED.size >= USAGE_STATUS_WARN_MAX) {
    // FIFO 淘汰最旧一半，避免满额清空导致所有活跃会话同时刷屏。
    const dropCount = Math.floor(USAGE_STATUS_WARN_MAX / 2);
    let dropped = 0;
    for (const oldKey of USAGE_STATUS_WARNED) {
      USAGE_STATUS_WARNED.delete(oldKey);
      dropped += 1;
      if (dropped >= dropCount) break;
    }
  }
  USAGE_STATUS_WARNED.add(key);
  const sessionId = report.sessionId?.trim() ?? '';
  const safeAgent = cleanLogField(agentId);
  const safeConversation = cleanLogField(conversationId);
  const safeSession = cleanLogField(sessionId);
  log.warn(
    `ACP usage ${status}: agent=${safeAgent} conversation=${safeConversation}` +
      `${safeSession ? ` session=${safeSession}` : ''} source=${report.tokenUsageSource ?? 'none'} ${detail}`,
  );
}

/**
 * 记录一次外部 ACP 轮次的用量：
 * - `prompt_response`（如 Antigravity）上报的是会话级累计值，按 `(agentId, conversationId, sessionId)` 做差量并持久化基线；
 * - `prompt_response_turn`（如 `claude-agent-acp` / `cc-remote`）与 `usage_update`（如 CodeBuddy）上报的是单轮增量，原样入账；
 *   若同一会话已有累计基线（先报过 `prompt_response`），同一事务里把这轮增量加进基线，避免下一轮累计值重复入账。
 *
 * 三条来源在这里**第一次也是唯一一次**汇合，所以「不变量」和「三态」（`usage-normalize.ts`）在这一口守：
 * 上游哪怕继续报不可能的数（负值、`total` 小于分项之和），入账的也是自洽的那份。
 * `unavailable`（这一轮压根没有用量）不再静默 —— 至少 `warn` 一次，否则「这个 agent 的用量一直是 0」查不出来。
 */
export function recordAcpTurnUsage(
  deps: { db: BotDb; now?: () => number },
  report: AcpTurnUsageReport,
): void {
  try {
    const agentId = report.agentId.trim();
    if (!agentId) return;
    const modelName = report.model?.trim();
    const modelKey = modelName ? `acp:${agentId}/${modelName}` : `acp:${agentId}`;
    const nowArg = deps.now === undefined ? {} : { now: deps.now() };

    const enforced = report.tokenUsage ? enforceAcpUsageInvariants(report.tokenUsage) : undefined;
    const tu: AcpTurnTokenUsage | undefined = enforced?.usage;
    // 合并上游归一化留痕（clamp: / raised: / unfolded:）与落账口本地检查，防止上游 clamp 在落账口被洗成 complete。
    const issues = [...new Set([...(report.tokenUsageIssues ?? []), ...(enforced?.issues ?? [])])];
    // 上游已经算过状态（`usage-normalize.ts` 的提取处）就取两者中更保守的那个：落账口只加严，不放松。
    const status: AcpUsageStatus =
      report.tokenUsageStatus === undefined
        ? classifyAcpUsage(tu, issues)
        : worseAcpUsageStatus(report.tokenUsageStatus, classifyAcpUsage(tu, issues));
    warnUsageStatusOnce(
      status,
      report,
      agentId,
      issues.length > 0
        ? `issues=[${issues.join('; ')}]`
        : status === 'unavailable'
          ? 'no token usage reported'
          : 'incomplete token fields',
    );

    if (!tu) {
      recordDirectUsage({
        db: deps.db.db,
        botId: report.botId,
        model: modelKey,
        calls: 1,
        ...nowArg,
      });
      return;
    }

    const source = report.tokenUsageSource ?? 'prompt_response';
    if (source === 'usage_update' || source === 'prompt_response_turn') {
      const sessionId = report.sessionId?.trim() ?? '';
      recordDirectUsage({
        db: deps.db.db,
        botId: report.botId,
        model: modelKey,
        input: tu.inputTokens,
        // 不在落账口擅自把未折叠的 thoughtTokens 折入 output（避免改动 usage_update 历史口径或误双计）；
        // 明确未折叠时由 usage-normalize 标 unfolded: 并以 partial 告警暴露。
        output: tu.outputTokens,
        cacheRead: tu.cachedReadTokens,
        cacheWrite: tu.cachedWriteTokens,
        calls: 1,
        // 该会话已有累计游标时，把这轮增量加进游标：下一轮 `prompt_response` 的差量里不再重复算这一段。
        // 没有游标（纯 `usage_update` 会话）时 UPDATE 不命中，不新建。
        ...(sessionId
          ? {
              acpCursor: {
                agentId,
                conversationId: report.conversationId.trim(),
                sessionId,
              },
            }
          : {}),
        ...nowArg,
      });
      return;
    }

    const sessionId = report.sessionId?.trim() ?? '';
    if (!sessionId) {
      log.warn(
        `ACP prompt_response usage missing sessionId; recording calls only: conversation=${cleanLogField(report.conversationId)} agent=${cleanLogField(agentId)}`,
      );
      recordDirectUsage({
        db: deps.db.db,
        botId: report.botId,
        model: modelKey,
        calls: 1,
        ...nowArg,
      });
      return;
    }

    recordAcpCumulativeUsage({
      db: deps.db.db,
      botId: report.botId,
      model: modelKey,
      agentId,
      conversationId: report.conversationId.trim(),
      sessionId,
      input: tu.inputTokens,
      // 同上：未折叠 thoughtTokens 通过 unfolded: + partial 暴露，不在此处静默改动四列语义。
      output: tu.outputTokens,
      cacheRead: tu.cachedReadTokens,
      cacheWrite: tu.cachedWriteTokens,
      calls: 1,
      ...nowArg,
    });
  } catch (error) {
    log.warn(`posting ACP usage for conversation ${cleanLogField(report.conversationId)} failed`, error);
  }
}

/** 记录一次旁路 `completeSimple` 模型调用（记忆蒸馏 / 风险分类等），失败只 `warn` 不阻断主流程。 */
export function recordDirectModelCallUsage(
  deps: { db: BotDb; now?: () => number },
  report: { botId: string; provider: string; modelId: string; usage: AssistantMessage['usage'] },
): void {
  try {
    recordDirectUsage({
      db: deps.db.db,
      botId: report.botId,
      model: `${report.provider}/${report.modelId}`,
      input: report.usage.input,
      output: report.usage.output,
      cacheRead: report.usage.cacheRead,
      cacheWrite: report.usage.cacheWrite,
      calls: 1,
      ...(deps.now === undefined ? {} : { now: deps.now() }),
    });
  } catch (error) {
    log.warn(`posting direct model usage for bot ${report.botId} failed`, error);
  }
}

async function postOne(deps: UsagePostDeps, conversationId: string): Promise<UsageDeltaResult | undefined> {
  if (!conversationId) return undefined;
  try {
    // 一次 commit 里做两件事：读 `app.thread` 拿 `bot_id`（日表按 Bot 分行），再读 `pi.usage` 做差。
    // `recordUsageDelta` 只读这个事务里的文档、写的是另一个库，所以不会和 `runtime.db` 的事务互相咬住。
    const result = await deps.harness().commit(async (tx) => {
      const thread = await tx.doc(AppThread, conversationIdOf(conversationId));
      const botId = typeof thread.botId === 'string' ? thread.botId : '';
      if (!botId) {
        log.warn(`usage is not posted: conversation ${conversationId} has no app.thread botId`);
        return undefined;
      }
      return await recordUsageDelta({
        db: deps.db.db,
        tx,
        conversationId,
        botId,
        ...(deps.now === undefined ? {} : { now: deps.now() }),
      });
    }, BACKGROUND_CONTEXT);
    return result ?? undefined;
  } catch (error) {
    // 记账失败不是收尾失败（文件头第 3 条）：下一轮读到的累积值里还有这一段，游标没动，它会被再算一次。
    log.warn(`posting usage for conversation ${conversationId} failed`, error);
    return undefined;
  }
}

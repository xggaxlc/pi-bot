import path from 'node:path';
import { BROWSER_WRITE_TOOLS, summarizeBrowserActSteps } from './browser-approval.js';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { LiveDoc, defineSignal, type Conversation, type Harness, type SubmissionDraft, type TaskId } from '@earendil-works/pi-durable';
import { obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { botUploadsDir } from '../config.js';
import type { ApprovalRequest, BotDb } from '../db.js';
import { expandToolPath, isInside, isolatedShellHome, realpathOf, resolveRemoteFsScope } from '../domain/path-normalize.js';
import { CAPABILITIES, effectiveRules, isDangerousCommand, loadSecurityPolicy } from '../domain/security.js';
import type { Capability } from '../domain/security.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import type { EventBus } from './events.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import type { KernelToolMeta } from '../kernel/tool-meta.js';
import { createRequesterResolverChain, resolveKernelToolCapability, type ApprovalRequesterResolver } from './approval-requester-chain.js';
import { evaluateRemoteFilePrecheck, isRemoteFileTool, remoteFileCapabilityOf } from './remote-file-approval.js';
import { applyBackgroundApprovalPolicy, approvalSessionKindLabel, approvalSessionKindOf, enrichApproval, formatApprovalResumePrompt, FS_READ_TOOLS, FS_WRITE_TOOLS, SHELL_TOOLS, isProtectedSecretsTarget, protectedSecretsRefusal, remoteApprovalScope, resolveApprovalSource, resolveDeferredAutoAllowDetail, precheckSkillPromote, type Decision, type KernelToolPathLookup, type RemoteApprovalScope } from './approval-helpers.js';

export { isProtectedSecretsTarget, remoteApprovalScope, type Decision, type RemoteApprovalScope };

const log = createLogger('approvals');

/** Signal delivered to a parked `ToolTask` in `security.ts` `beforeTool` when the user decides its approval card. */
export const ToolApprovalSignal = defineSignal({
  name: 'app.tool_approval',
  version: 1,
  schema: obj({
    decision: oneOf(['allow', 'deny'] as const),
    reason: opt(str()),
  }),
});
const ctx: Context = BACKGROUND_CONTEXT;

/** Input of `evaluateCall`: one tool call, and where it came from. */
export interface EvaluationInput {
  conversationId: string;
  taskId: string;
  tool: string;
  args: Record<string, unknown>;
}

/** Input of `requestApproval` / `deferApproval`: the prompt a waiting tool call raises. */
export interface ApprovalInput {
  conversationId: string;
  taskId: string;
  callId?: string;
  tool: string;
  capability: string;
  args: Record<string, unknown>;
  reason: string;
  /** True when the caller (e.g. ACP `permissionMode: 'ask'`) explicitly requests interactive approval regardless of preset. */
  forcePrompt?: boolean;
}

export type DeferApprovalResult =
  | { status: 'approved' }
  | { status: 'deferred'; approval: ApprovalRequest };

export type DecideApprovalOutcome =
  | { status: 404; error: string }
  | { status: 409; error: string; approval: ApprovalRequest }
  | { status: 500; error: string }
  | { status: 200; approval: ApprovalRequest };

export type ApprovalWaitResult =
  | { kind: 'decided'; approval: ApprovalRequest }
  | { kind: 'aborted' }
  | { kind: 'timeout' };

export interface ApprovalsDeps {
  db: BotDb;
  events: EventBus;
  store: DomainStore;
  /** Optional `Harness` accessor (populated on `Platform` once `start()` runs) for waking conversations on decision. */
  harness?: () => Harness | undefined;
  /**
   * Bot behind a conversation, and the conversation's own `app.thread` document; the platform owns that lookup
   * (thread docs + index). The document says which machine the call runs on (R-d) and whether it is a DM or
   * background session (`taskId`).
   */
  whoIs(conversationId: string): Promise<{ bot: BotConfig; thread?: { env?: string; cwd?: string; taskId?: string } | undefined }>;
  /**
   * Risk level declared by a Cordis kernel plugin tool.
   * Returning `undefined` or anything other than `'read'` fails closed to `'extension.tool.write'`.
   */
  extensionToolRisk?: (toolName: string) => 'read' | 'write' | undefined;
  /** Returns true when `toolName` is owned by an active Cordis kernel plugin (native or ACP). */
  isKernelTool?: (toolName: string) => boolean;
  kernelToolMeta?: (toolName: string) => KernelToolMeta | undefined;
  isBuiltinKernelTool?: (toolName: string) => boolean;
  kernelToolPathArgs?: KernelToolPathLookup;
  /** D259：主对话审批卡 hold 期间，恢复 input 要插到队列最前再放开 drain。 */
  withCardHoldDelivery?(conversationId: string, fn: () => Promise<void>): Promise<void>;
  submitPriorityInput?(conversation: Conversation, draft: SubmissionDraft): Promise<void>;
  /** Whose message caused the call, for display only. */
  requesterOf?: ApprovalRequesterResolver;
}

/**
 * The approval queue and the decision that feeds it: `evaluateCall` maps a tool call to a capability and the
 * bot's security policy to allow/ask/deny; deferred calls persist in `bot.db` across restarts and resume the
 * conversation with a durable follow-up input (or wake in-process waiters) once decided.
 */
export function createApprovals(deps: ApprovalsDeps) {
  const waiters = new Map<string, Set<(approval: ApprovalRequest) => void>>();
  const requesterChain = createRequesterResolverChain(deps.requesterOf);

  const notifyWaiters = (approval: ApprovalRequest): void => {
    const listeners = waiters.get(approval.id);
    if (!listeners || listeners.size === 0) return;
    waiters.delete(approval.id);
    for (const resolve of listeners) {
      try {
        resolve(approval);
      } catch {
        // ignore listener failure
      }
    }
  };

  const approvals = {
    db: deps.db,
    events: deps.events,
    store: deps.store,
    whoIs: deps.whoIs,
    alwaysAllow: new Set<string>(),
    registerRequesterResolver: (pluginId: string, fn: ApprovalRequesterResolver) => requesterChain.register(pluginId, fn),
    removeRequesterPlugin: (pluginId: string) => requesterChain.removePlugin(pluginId),

    async deferApproval(input: ApprovalInput): Promise<DeferApprovalResult> {
      const policy = loadSecurityPolicy();
      const { bot, thread } = await this.whoIs(input.conversationId);
      const { preset: effectivePreset, rules } = effectiveRules(policy, bot.security);
      const sessionKind = approvalSessionKindOf(thread);
      const backgroundApproval = policy.backgroundApproval ?? 'auto_allow';
      const cap = input.capability as Capability;

      const autoAllowDetail = resolveDeferredAutoAllowDetail({
        forcePrompt: input.forcePrompt,
        effectivePreset,
        rule: rules[cap],
        alwaysAllowed: this.alwaysAllow.has(`${bot.id}:${input.capability}`),
        sessionKind,
        backgroundApproval,
        reason: input.reason,
      });
      if (autoAllowDetail) {
        this.db.audit({ botId: bot.id, conversationId: input.conversationId, taskId: input.taskId, tool: input.tool, capability: input.capability, decision: 'allow', detail: autoAllowDetail });
        return { status: 'approved' };
      }

      const grant = this.db.consumeApprovalGrant({
        botId: bot.id,
        conversationId: input.conversationId,
        tool: input.tool,
        capability: input.capability,
        args: input.args,
      });
      if (grant) {
        this.db.audit({
          botId: bot.id,
          conversationId: input.conversationId,
          taskId: input.taskId,
          tool: input.tool,
          capability: input.capability,
          decision: 'allowed',
          detail: `使用已批准授权（${grant.id}）：${input.reason}`,
        });
        return { status: 'approved' };
      }

      // Awaited before the look-up below, so that nothing comes between it and the new card.
      const requestedBy = await requesterChain.resolve(input);
      if (input.callId) {
        const existing = this.db.findPendingApprovalByCall(input.conversationId, input.callId);
        if (existing) {
          return { status: 'deferred', approval: enrichApproval(this.db, existing) };
        }
      }

      const id = `ap${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
      const source = resolveApprovalSource(this.db, input.conversationId);
      const approval: ApprovalRequest = {
        id,
        botId: bot.id,
        conversationId: input.conversationId,
        taskId: input.taskId,
        callId: input.callId ?? null,
        tool: input.tool,
        capability: input.capability,
        args: input.args,
        reason: input.reason,
        status: 'pending',
        remember: false,
        ...(source.kind !== 'dm' ? { source } : {}),
        ...(requestedBy ? { requestedBy } : {}),
        createdAt: Date.now(),
      };
      this.db.createApproval(approval);
      this.events.publish({ type: 'approval', data: approval });
      return { status: 'deferred', approval };
    },

    async requestApproval(input: ApprovalInput): Promise<boolean> {
      const result = await this.deferApproval(input);
      return result.status === 'approved';
    },

    waitForDecision(
      approvalId: string,
      opts: { signal?: AbortSignal; timeoutMs?: number } = {},
    ): Promise<ApprovalWaitResult> {
      const current = this.db.getApproval(approvalId);
      if (current && current.status !== 'pending') {
        return Promise.resolve({ kind: 'decided', approval: enrichApproval(this.db, current) });
      }
      if (opts.signal?.aborted) {
        return Promise.resolve({ kind: 'aborted' });
      }

      return new Promise<ApprovalWaitResult>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const cleanup = () => {
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
          opts.signal?.removeEventListener('abort', onAbort);
          const bucket = waiters.get(approvalId);
          if (bucket) {
            bucket.delete(onDecided);
            if (bucket.size === 0) waiters.delete(approvalId);
          }
        };

        const finish = (outcome: ApprovalWaitResult) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(outcome);
        };

        const onDecided = (approval: ApprovalRequest) => {
          finish({ kind: 'decided', approval: enrichApproval(this.db, approval) });
        };

        const onAbort = () => finish({ kind: 'aborted' });

        let bucket = waiters.get(approvalId);
        if (!bucket) {
          bucket = new Set();
          waiters.set(approvalId, bucket);
        }
        bucket.add(onDecided);

        if (opts.signal) {
          opts.signal.addEventListener('abort', onAbort, { once: true });
        }
        if (opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
          timer = setTimeout(() => finish({ kind: 'timeout' }), Math.max(1, Math.floor(opts.timeoutMs)));
          timer.unref?.();
        }

        // Re-check after registering waiter in case a decision landed between the initial read and subscription.
        const recheck = this.db.getApproval(approvalId);
        if (recheck && recheck.status !== 'pending') {
          finish({ kind: 'decided', approval: enrichApproval(this.db, recheck) });
        }
      });
    },

    async decideApprovalWithStatus(
      id: string,
      decision: 'allow' | 'deny' | 'always',
    ): Promise<DecideApprovalOutcome> {
      const existing = this.db.getApproval(id);
      if (!existing) return { status: 404, error: '审批不存在' };

      const remember = decision === 'always';
      const targetStatus: 'allowed' | 'denied' = decision === 'deny' ? 'denied' : 'allowed';

      if (existing.status !== 'pending') {
        const same =
          existing.decidedBy !== 'released' &&
          existing.status === targetStatus &&
          (targetStatus === 'denied' || Boolean(existing.remember) === remember);
        return same
          ? { status: 200, approval: enrichApproval(this.db, existing) }
          : { status: 409, error: '该审批请求已处理', approval: enrichApproval(this.db, existing) };
      }

      const bot = this.store.getBot(existing.botId);
      if (!bot) {
        return { status: 404, error: '对应的 Bot 不存在' };
      }

      let conversation: Conversation | undefined;
      const harness = deps.harness?.();
      if (harness) {
        conversation = await harness.conversation(conversationIdOf(existing.conversationId), ctx);
        if (!conversation) {
          return { status: 404, error: '对应的对话不存在，无法恢复工具调用' };
        }
      }

      const finish = async (): Promise<DecideApprovalOutcome> => {
        const now = Date.now();
        const claimed = this.db.claimApprovalDecision(id, {
          status: targetStatus,
          remember,
          by: remember ? 'always' : 'user',
          now,
        });
        if (claimed.kind === 'not_found') {
          return { status: 404, error: '审批不存在' };
        }
        if (claimed.kind === 'already_same') {
          return { status: 200, approval: enrichApproval(this.db, claimed.approval) };
        }
        if (claimed.kind === 'conflict') {
          return { status: 409, error: '该审批请求已处理', approval: enrichApproval(this.db, claimed.approval) };
        }

        const hasInProcessWaiters = (waiters.get(id)?.size ?? 0) > 0;
        const isAcpDirectBot = Boolean(bot.acpAgentId?.trim());
        if (hasInProcessWaiters || isAcpDirectBot) {
          // ACP 进程内等待或直连 ACP Bot：直接标为已通知，不再往会话里塞 Pi LLM 的 `app.approval-resume` 提示。
          this.db.markApprovalSignaled(id, now, targetStatus === 'allowed');
        }

        if (harness && typeof harness.signal === 'function' && existing.taskId) {
          const numericTaskId = Number(existing.taskId);
          if (Number.isSafeInteger(numericTaskId) && numericTaskId > 0) {
            try {
              const sigRes = await harness.signal(
                numericTaskId as TaskId,
                ToolApprovalSignal,
                id,
                { decision: targetStatus === 'allowed' ? 'allow' : 'deny' },
                ctx,
              );
              if (sigRes === 'delivered' || sigRes === 'duplicate') {
                this.db.markApprovalSignaled(id, now, targetStatus === 'allowed');
              }
            } catch (error) {
              log.warn(`approval ${id} signal wake failed`, error);
              try {
                this.db.revertApprovalPending(id);
              } catch (rollbackError) {
                log.warn(`approval ${id} rollback after signal failure failed`, rollbackError);
              }
              return { status: 500, error: '通知对话失败，请稍后重试' };
            }
          }
        }

        const batch = this.db.claimResolvedBatchForNotification(existing.conversationId, now);
        if (batch.length > 0 && conversation) {
          const requestId =
            batch.length === 1
              ? `approval:${batch[0].id}`
              : `approval-batch:${batch.map((item) => item.id).join(',')}`;
          const content = formatApprovalResumePrompt(batch);
          const liveDoc =
            harness && typeof harness.snapshot === 'function'
              ? await harness.snapshot(LiveDoc, conversationIdOf(existing.conversationId), ctx).catch(() => undefined)
              : undefined;
          const whenBusy: 'steer' | 'followUp' =
            liveDoc?.run !== undefined && liveDoc.run.afterRun === undefined ? 'steer' : 'followUp';
          const draft = {
            type: 'input' as const,
            requestId,
            whenBusy,
            content,
            entry: {
              kind: 'app.approval-resume',
              data: {
                approvalIds: batch.map((item) => item.id),
                decisions: batch.map((item) => ({
                  id: item.id,
                  tool: item.tool,
                  capability: item.capability,
                  status: item.status,
                  remember: Boolean(item.remember),
                })),
                at: now,
              },
            },
          };
          try {
            if (deps.submitPriorityInput) await deps.submitPriorityInput(conversation, draft);
            else await conversation.submit(draft, ctx);
          } catch (error) {
            log.warn(`approval ${id} resume input could not be delivered`, error);
            try {
              this.db.unmarkApprovalsNotified(batch.map((item) => item.id));
              this.db.revertApprovalPending(id);
            } catch (rollbackError) {
              log.warn(`approval ${id} rollback failed`, rollbackError);
            }
            return { status: 500, error: '通知对话失败，请稍后重试' };
          }
        }

        if (remember) {
          this.alwaysAllow.add(`${claimed.approval.botId}:${claimed.approval.capability}`);
          this.rememberAllow(claimed.approval.botId, claimed.approval.capability);
        }

        this.db.audit({
          botId: claimed.approval.botId,
          conversationId: claimed.approval.conversationId,
          taskId: claimed.approval.taskId ?? '',
          tool: claimed.approval.tool,
          capability: claimed.approval.capability,
          decision: targetStatus,
          detail: remember ? '用户选择始终允许' : existing.reason,
        });

        const enriched = enrichApproval(this.db, claimed.approval);
        this.events.publish({ type: 'approval_resolved', data: { id, status: enriched.status } });
        notifyWaiters(enriched);
        return { status: 200, approval: enriched };
      };

      if (deps.withCardHoldDelivery) {
        let result: DecideApprovalOutcome | undefined;
        await deps.withCardHoldDelivery(existing.conversationId, async () => {
          result = await finish();
        });
        return result ?? { status: 500, error: '通知对话失败，请稍后重试' };
      }
      return finish();
    },

    async decideApproval(id: string, decision: 'allow' | 'deny' | 'always'): Promise<ApprovalRequest | undefined> {
      const outcome = await this.decideApprovalWithStatus(id, decision);
      return 'approval' in outcome ? outcome.approval : undefined;
    },

    listApprovals(status?: string): ApprovalRequest[] {
      return this.db.listApprovals(status).map((row) => enrichApproval(this.db, row));
    },

    /** Decline prompts for a stopped/aborted/deleted conversation without waking it up. */
    releaseApprovals(conversationId: string): void {
      const released = this.db.releasePendingApprovalsForConversation(conversationId);
      for (const approval of released) {
        this.events.publish({ type: 'approval_resolved', data: { id: approval.id, status: approval.status } });
        notifyWaiters(approval);
      }
    },

    /** "始终允许" is a bot rule, so it survives a restart and applies to every chat of this bot. */
    rememberAllow(botId: string, capability: string): void {
      if (!CAPABILITIES.includes(capability as Capability)) return;
      const bot = this.store.getBot(botId);
      if (!bot) return;
      const rules = { ...bot.security?.rules, [capability]: 'allow' as const };
      this.store.saveBot({ ...bot, security: { ...bot.security, rules } });
    },

    async evaluateCall(input: {
      conversationId: string;
      taskId: string;
      tool: string;
      args: Record<string, unknown>;
    }): Promise<Decision> {
      const { bot, thread } = await this.whoIs(input.conversationId);
      const policy = loadSecurityPolicy();
      const sessionKind = approvalSessionKindOf(thread);
      const backgroundApproval = policy.backgroundApproval ?? 'auto_allow';
      // R-d：会话跑在哪台机器上，决定审批里的路径基准与 `[ssh:<id>]` 标记；本地会话这里是 `undefined`。
      const threadCwd = typeof thread?.cwd === 'string' && thread.cwd.trim() ? thread.cwd.trim() : undefined;
      const remote = remoteApprovalScope(thread?.env, bot.defaultEnv, threadCwd);

      // 隔离凭据目录（`${PI_BOT_DATA}/secrets` 与 `auth.password`）对文件工具**和 shell 命令**永远不可访问：
      // 全局 open、后台会话 auto_allow 都不例外，而且是 deny 不是 ask（判定与消息见 `approval-helpers`）。
      // shell 没有 `path` 参数，候选来自命令行扫描 —— 这条以前完全漏了（`bash: cat ~/.pi-bot/secrets/xxx`）。
      const remoteFileRefusal = evaluateRemoteFilePrecheck(input.tool, input.args);
      if (remoteFileRefusal) {
        this.db.audit({ botId: bot.id, conversationId: input.conversationId, taskId: input.taskId, tool: input.tool, capability: remoteFileRefusal.capability, decision: 'deny', detail: remoteFileRefusal.refused ?? remoteFileRefusal.reason });
        return remoteFileRefusal;
      }
      let hostCwd: string | undefined;
      const getHostCwd = () => (hostCwd ??= this.store.resolveCwd(bot));
      if ((!isRemoteFileTool(input.tool) && remote === undefined) || input.tool === 'secret_bash') {
        const secretsRefusal = protectedSecretsRefusal(input.tool, input.args, input.tool === 'secret_bash' ? getHostCwd() : (threadCwd ?? getHostCwd()), deps.kernelToolPathArgs);
        if (secretsRefusal) {
          this.db.audit({
            botId: bot.id,
            conversationId: input.conversationId,
            taskId: input.taskId,
            tool: input.tool,
            capability: secretsRefusal.capability,
            decision: 'deny',
            detail: secretsRefusal.refused,
          });
          return { decision: 'deny', capability: secretsRefusal.capability, reason: secretsRefusal.refused, refused: secretsRefusal.refused };
        }
      }

      const { rules, dangerousPatterns } = effectiveRules(policy, bot.security);
      const root = threadCwd ?? getHostCwd();

      const { capability, reason } = this.capabilityOf(input.tool, input.args, root, botUploadsDir(bot.id), dangerousPatterns, remote, hostCwd);
      if (!capability) return { decision: 'allow', capability: 'none', reason: '' };

      const baseDecision: Decision = {
        decision: rules[capability] ?? 'ask',
        capability,
        reason: reason || capability,
      };
      const adjusted = applyBackgroundApprovalPolicy({
        decision: baseDecision,
        sessionKind,
        backgroundApproval,
      });

      if (input.tool === 'skill_promote' && (adjusted.decision.decision === 'ask' || sessionKind === 'swarm' || sessionKind === 'swarm_coordinator')) {
        const refused = precheckSkillPromote(bot.id, input.args, sessionKind);
        if (refused) {
          this.db.audit({
            botId: bot.id,
            conversationId: input.conversationId,
            taskId: input.taskId,
            tool: input.tool,
            capability,
            decision: 'deny',
            detail: `预检未通过（未弹审批）：${refused}`,
          });
          return { decision: 'deny', capability, reason: refused, refused };
        }
      }

      if (adjusted.autoAllowed) {
        this.db.audit({
          botId: bot.id,
          conversationId: input.conversationId,
          taskId: input.taskId,
          tool: input.tool,
          capability,
          decision: 'allow',
          detail: `后台会话边界内自动放行（${approvalSessionKindLabel(sessionKind)}）：${reason}`,
        });
      } else if (adjusted.decision.decision !== 'allow') {
        this.db.audit({
          botId: bot.id,
          conversationId: input.conversationId,
          taskId: input.taskId,
          tool: input.tool,
          capability,
          decision: adjusted.decision.decision,
          detail: adjusted.decision.reason,
        });
      }
      return adjusted.decision;
    },

    capabilityOf(
      tool: string,
      args: Record<string, unknown>,
      root: string,
      uploads: string,
      dangerousPatterns: string[],
      remote?: RemoteApprovalScope,
      hostRoot?: string,
    ): { capability: Capability | undefined; reason: string } {
      const remoteFileCap = remoteFileCapabilityOf(tool, args);
      if (remoteFileCap) return remoteFileCap;
      const pathArg = typeof args.path === 'string' ? args.path : undefined;
      const scopeRoot = remote === undefined ? root : remote.cwd ?? '';
      const scopeTag = remote === undefined ? '' : `[ssh:${remote.id}] `;

      if (FS_READ_TOOLS.has(tool) || FS_WRITE_TOOLS.has(tool)) {
        const scope =
          remote === undefined
            ? (() => {
                const target = pathArg ? expandToolPath(scopeRoot, pathArg) : scopeRoot;
                return { target, inWorkspace: scopeRoot !== '' && isInside(scopeRoot, target, realpathOf) };
              })()
            : resolveRemoteFsScope(scopeRoot, pathArg);
        const { target, inWorkspace } = scope;
        const inUploads = FS_READ_TOOLS.has(tool) && remote === undefined && isInside(uploads, target, realpathOf);
        const inside = inWorkspace || inUploads;
        const prefix = FS_WRITE_TOOLS.has(tool) ? 'fs.write' : 'fs.read';
        return {
          capability: `${prefix}.${inside ? 'inside' : 'outside'}` as Capability,
          reason: `${scopeTag}${tool} ${target}${inside ? '（工作区内）' : '（工作区外）'}`,
        };
      }

      if (SHELL_TOOLS.has(tool) || tool === 'remote_bash') {
        const command = typeof args.command === 'string' ? args.command : '';
        const isHostShell = remote === undefined || tool === 'secret_bash';
        const tag = tool === 'remote_bash' ? `[ssh:${String(args.machine ?? 'unknown')}] ` : tool === 'secret_bash' ? '' : scopeTag;
        const homeIsWorkspace = isHostShell && isolatedShellHome(tool === 'secret_bash' ? (hostRoot ?? root) : scopeRoot) !== undefined;
        if (isDangerousCommand(command, dangerousPatterns, { flagOutsideWorkspace: isHostShell, homeIsWorkspace })) {
          return { capability: 'shell.dangerous', reason: `${tag}危险命令：${command.slice(0, 160)}` };
        }
        return { capability: 'shell', reason: `${tag}执行命令：${command.slice(0, 160)}` };
      }

      if (tool === 'acp_run') {
        const agent = typeof args.agent === 'string' ? args.agent : 'unknown';
        const prompt = typeof args.prompt === 'string' ? args.prompt : '';
        return {
          capability: 'acp.delegate',
          reason: `[acp:${agent}] 委派外部智能体（以当前用户身份运行，不经过平台沙箱）：${prompt.slice(0, 120)}`,
        };
      }

      if (NETWORK_TOOLS.has(tool) || tool === 'platform_mcp_call' || tool.startsWith('mcp_') || tool.startsWith('pi.codemode.models.')) {
        const modelTarget =
          typeof args.model === 'string'
            ? args.model
            : args.model && typeof args.model === 'object'
              ? `${String((args.model as { provider?: unknown }).provider ?? '')}/${String((args.model as { modelId?: unknown }).modelId ?? '')}`
              : '';
        const detail =
          tool === 'platform_mcp_call'
            ? `${String(args.server ?? '?')}/${String(args.tool ?? '?')}`
            : modelTarget || String(args.url ?? args.query ?? '');
        return { capability: 'network', reason: `${tool} ${detail}`.trim().slice(0, 160) };
      }

      if (BOT_TOOLS.has(tool)) {
        const target =
          tool === 'send_file'
            ? path.basename(String(args.path ?? '')) || '?'
            : String(args.to ?? args.taskId ?? '');
        return { capability: 'bot.message', reason: `${tool} → ${target}` };
      }

      if ((tool === 'memory' || tool === 'memory_files') && (args.scope ?? 'bot') === 'user') {
        const action = String(args.action ?? 'view').trim().toLowerCase();
        // `history` 只读账本；`undo` 会改文件，仍按写处理。
        if (action === 'view' || action === 'list' || action === 'read' || action === 'history') return { capability: undefined, reason: '' };
        return { capability: 'memory.write.user', reason: '写入全局 USER.md' };
      }

      if (tool === 'skill_promote') {
        const name = String(args.name ?? '').trim() || '?';
        return {
          capability: 'skill.promote',
          reason: `提升技能 ${name} 到实例共享技能目录（所有 Bot 可见）${args.overwrite === true ? '；覆盖同名共享技能，旧版先备份' : ''}`,
        };
      }

      if (tool === 'platform') {
        const action = String(args.action ?? '').trim().toLowerCase();
        const writeActions = new Set([
          'bots.create',
          'bots.update',
          'bots.delete',
          'bots.clone',
          'groups.create',
          'groups.update',
          'groups.delete',
        ]);
        if (writeActions.has(action)) {
          const targetId = String(args.id ?? '').trim();
          const targetName = String(args.name ?? '').trim();
          if (action === 'bots.delete') {
            return {
              capability: 'platform.write',
              reason: targetId
                ? `平台写入操作：bots.delete（删除智能体 ${targetId}，移入回收站）`
                : '平台写入操作：bots.delete',
            };
          }
          if (action === 'bots.update') {
            const knownFields = [
              'name', 'title', 'soul', 'group', 'model', 'fallbackModel',
              'thinkingLevel', 'defaultEnv', 'maxDepth', 'plugins', 'pinned',
            ];
            const patchFields = knownFields.filter((key) => (args as Record<string, unknown>)[key] !== undefined);
            const parts: string[] = [];
            if (targetId) parts.push(targetId);
            if (patchFields.length > 0) parts.push(`修改 ${patchFields.join('、')}`);
            const detail = parts.join('，');
            return {
              capability: 'platform.write',
              reason: detail ? `平台写入操作：bots.update（${detail}）` : '平台写入操作：bots.update',
            };
          }
          const detail = targetId || targetName;
          return {
            capability: 'platform.write',
            reason: detail ? `平台写入操作：${action}（${detail}）` : `平台写入操作：${action}`,
          };
        }
        return { capability: undefined, reason: '' };
      }

      if (tool === 'ext_test' || tool === 'ext_apply' || tool === 'ext_manage') {
        const targetId = String(args.id ?? args.extId ?? '').trim();
        return {
          capability: 'extension.manage',
          reason: targetId ? `扩展管理操作：${tool}（${targetId}）` : `扩展管理操作：${tool}`,
        };
      }

      // 浏览器写操作（click/fill/navigate/upload/close）：挂到既有 `extension.tool.write` 分类上，
      // 跟着预设走——standard 问、open 放行、strict 拒绝，不另发明一套确认机制。
      // 只读类（snapshot/read/scroll/screenshot）不进任何分类，直接放行（见函数末尾的 undefined）。
      if (BROWSER_WRITE_TOOLS.has(tool)) {
        const uid = typeof args.uid === 'string' ? args.uid : '';
        const url = typeof args.url === 'string' ? args.url : '';
        const fileBase = typeof args.filePath === 'string' ? args.filePath.split(/[\\/]/).pop() || '' : '';
        const tabId = typeof args.tabId === 'number' ? String(args.tabId) : '';
        const hasCoords =
          typeof args.x === 'number' && Number.isFinite(args.x) && typeof args.y === 'number' && Number.isFinite(args.y);
        const detail =
          tool === 'browser_act'
            ? summarizeBrowserActSteps(args.steps)
            : tool === 'browser_navigate'
              ? `导航到 ${url}`
              : tool === 'browser_upload'
                ? `上传 ${fileBase}`
                : tool === 'browser_close'
                  ? tabId
                    ? `标签页 ${tabId}`
                    : '本对话工作标签页'
                  : uid
                    ? `元素 ${uid}`
                    : tool === 'browser_click' && hasCoords
                      ? `坐标 (${args.x}, ${args.y})`
                      : '';
        return {
          capability: 'extension.tool.write',
          reason: `浏览器写操作：${tool}${detail ? `（${detail}）` : ''}`,
        };
      }

      if (deps.isKernelTool?.(tool)) {
        return resolveKernelToolCapability(tool, args, {
          isBuiltin: deps.isBuiltinKernelTool?.(tool) === true,
          meta: deps.kernelToolMeta?.(tool),
          fallbackRisk: deps.extensionToolRisk?.(tool),
        });
      }

      return { capability: undefined, reason: '' };
    },
  };

  return approvals;
}

export type ApprovalsController = ReturnType<typeof createApprovals>;

export function getApprovalsController(owner: object): ApprovalsController | undefined {
  return (owner as { readonly approvals?: ApprovalsController }).approvals;
}

export async function deferApprovalForPlatform(
  owner: { requestApproval(input: ApprovalInput): Promise<boolean> },
  input: ApprovalInput,
): Promise<DeferApprovalResult> {
  const controller = getApprovalsController(owner);
  if (controller) {
    return await controller.deferApproval(input);
  }
  const approved = await owner.requestApproval(input);
  if (approved) return { status: 'approved' };
  throw new Error('deferApprovalForPlatform fallback cannot fabricate pending ApprovalRequest');
}

export async function decideApprovalForPlatform(
  owner: { decideApproval(id: string, decision: 'allow' | 'deny' | 'always'): Promise<ApprovalRequest | undefined> | ApprovalRequest | undefined },
  id: string,
  decision: 'allow' | 'deny' | 'always',
): Promise<DecideApprovalOutcome> {
  const controller = getApprovalsController(owner);
  if (controller) {
    return await controller.decideApprovalWithStatus(id, decision);
  }
  const approval = await owner.decideApproval(id, decision);
  if (!approval) return { status: 404, error: '审批不存在' };
  return { status: 200, approval };
}

const NETWORK_TOOLS = new Set(['web_fetch']);
const BOT_TOOLS = new Set(['assign_task', 'message_task', 'cancel_task', 'send_message', 'report_to_user', 'send_file']);

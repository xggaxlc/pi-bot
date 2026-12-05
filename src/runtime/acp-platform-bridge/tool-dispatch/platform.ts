import crypto from 'node:crypto';
import { BACKGROUND_CONTEXT, awaitWithContext, withAbortSignal } from '@earendil-works/chord/context';
import { createLogger } from '../../../log.js';
import { executeRemoteBash, formatEnvListText, resolveRemoteEnvironment } from '../../../plugins/remote-tools.js';
import { wrapExternal } from '../../../security/external-content.js';
import type { PluginServices } from '../../services.js';
import { appendBoundedTail, delayWithSignals } from '../formatting.js';
import type { AcpBridgeSessionContext, BridgeToolResult, HostedRemoteBashJob } from '../types.js';

const log = createLogger('acp-platform-bridge');

/** 审批卡等多久；超时按拒绝处理并撤回卡片（fail-closed，绝不“先跑后批”）。 */
const ACP_APPROVAL_WAIT_MS = 5 * 60 * 1000;
const ACP_APPROVAL_POLL_MS = 250;
/** 外部 ACP 客户端单次 MCP 调用通常有 3 分钟超时；桥接等待最多 120 秒，超窗自动转托管返 jobId。 */
export const DEFAULT_REMOTE_SYNC_WAIT_MS = 120 * 1000;
const COMPLETED_REMOTE_JOB_TTL_MS = 10 * 60 * 1000;
const MAX_COMPLETED_REMOTE_JOBS_PER_CONV = 20;

export function runEnvListTool(): BridgeToolResult {
  return { text: formatEnvListText() };
}

export function runListBotsTool(services: PluginServices, currentBotId: string): BridgeToolResult {
  const bots = services.store.listBots();
  if (bots.length === 0) return { text: '(没有其他 Bot)' };
  const lines = bots.map((b) => {
    const tags = [
      b.id === currentBotId ? '当前' : '',
      b.acpAgentId ? `ACP:${b.acpAgentId}` : '',
    ].filter(Boolean);
    const tagStr = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
    return `- ${b.id}（${b.name}${b.title ? ` · ${b.title}` : ''}）${tagStr}`;
  });
  return { text: lines.join('\n') };
}

export interface RemoteBashHostDeps {
  getServices: () => PluginServices | undefined;
  getTurnAbort: (conversationId: string) => AbortSignal | undefined;
  getRemoteSyncWaitMs: () => number;
  getApprovalWaitMs: () => number | undefined;
}

export class RemoteBashHost {
  /** 桥接层托管的远程命令（按 conversationId 严格隔离）。 */
  private readonly remoteJobs = new Map<string, HostedRemoteBashJob>();

  constructor(private readonly deps: RemoteBashHostDeps) {}

  /**
   * `remote_bash` 走平台同一条评价链（`evaluateCall`）：`allow` 直接跑，`deny` 拒，`ask` 弹审批卡并等回执。
   *
   * 原生工具里这一步由 `plugins/security.ts` 的 `beforeTool` 钩子完成；桥里的调用来自外部 ACP 智能体，不走那条钩子，
   * 所以在这里手接一遍：同一个 `evaluateCall`（全局策略 + Bot 覆盖 + 风险分类器）、同一个审批队列。
   * 审批回传：`deferApproval` 建卡后轮询库里那行（UI 用 `POST /api/approvals/:id` 落定），超过等待窗口就按拒绝处理
   * 并撤回卡片——宁可不跑，也不留一条“先跑着、再审”的旁路。
   */
  async runTool(
    services: PluginServices,
    context: AcpBridgeSessionContext,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const jobId = typeof args.jobId === 'string' ? args.jobId.trim() : '';
    if (jobId) {
      const action = typeof args.action === 'string' && args.action.trim() ? args.action.trim() : 'wait';
      return await this.handleJobAction(services, context, jobId, action);
    }

    const machine = typeof args.machine === 'string' ? args.machine.trim() : '';
    const command = typeof args.command === 'string' ? args.command : '';
    if (!machine) {
      return { text: 'Error: machine 必填（请先用 env_list 查看可用远程机器 ID）', isError: true };
    }
    if (!command.trim()) {
      return { text: 'Error: command 必填', isError: true };
    }
    if (
      args.timeout !== undefined &&
      (typeof args.timeout !== 'number' || !Number.isFinite(args.timeout) || args.timeout <= 0)
    ) {
      return { text: `timeout 需要是正的秒数，收到 ${args.timeout}`, isError: true };
    }
    // 先确认机器存在且未停用：审批卡不该为一条注定失败的调用弹给用户。
    try {
      resolveRemoteEnvironment(machine);
    } catch (error) {
      return { text: error instanceof Error ? error.message : String(error), isError: true };
    }

    const verdict = await services.evaluateCall({
      conversationId: context.conversationId,
      taskId: '',
      tool: 'remote_bash',
      args,
    });
    if (verdict.decision === 'deny') {
      return {
        text: verdict.refused ?? `策略禁止该操作（${verdict.capability}）：${verdict.reason}`,
        isError: true,
      };
    }

    const job = this.launchJob(services, context, machine, command, verdict, args);
    return await this.awaitWindow(job);
  }

  cancelForConversation(conversationId: string): void {
    const services = this.deps.getServices();
    for (const job of this.remoteJobs.values()) {
      if (job.conversationId === conversationId && !job.finalResult) {
        this.abortJob(services, job);
      }
    }
  }

  clearCompletedForConversation(conversationId: string): void {
    for (const [jobId, job] of this.remoteJobs.entries()) {
      if (job.conversationId === conversationId && job.finalResult) {
        this.remoteJobs.delete(jobId);
      }
    }
  }

  disposeAll(): void {
    const services = this.deps.getServices();
    for (const job of this.remoteJobs.values()) {
      if (!job.finalResult) {
        this.abortJob(services, job);
      }
    }
    this.remoteJobs.clear();
  }

  private launchJob(
    services: PluginServices,
    context: AcpBridgeSessionContext,
    machine: string,
    command: string,
    verdict: { decision: string; capability: string; reason: string },
    args: Record<string, unknown>,
  ): HostedRemoteBashJob {
    this.pruneJobs(context.conversationId);
    const id = `rj_${crypto.randomBytes(6).toString('hex')}`;
    const abortController = new AbortController();
    let resolveDone!: (result: BridgeToolResult) => void;
    const donePromise = new Promise<BridgeToolResult>((resolve) => {
      resolveDone = resolve;
    });

    const job: HostedRemoteBashJob = {
      id,
      conversationId: context.conversationId,
      botId: context.botId,
      machine,
      command,
      createdAt: Date.now(),
      abortController,
      phase: verdict.decision === 'ask' ? 'waiting_approval' : 'running',
      liveTail: '',
      donePromise,
      waiters: new Set(),
    };
    this.remoteJobs.set(id, job);

    const finish = (phase: 'completed' | 'cancelled', result: BridgeToolResult) => {
      if (job.finalResult) return;
      job.phase = phase;
      job.finishedAt = Date.now();
      job.finalResult = result;
      for (const wake of job.waiters) wake();
      job.waiters.clear();
      resolveDone(result);
      this.pruneJobs(context.conversationId);
    };

    void (async () => {
      try {
        if (verdict.decision === 'ask') {
          const gate = await this.awaitApproval(
            services,
            context,
            verdict,
            args,
            abortController.signal,
          );
          if (gate.status !== 'approved') {
            finish(abortController.signal.aborted ? 'cancelled' : 'completed', {
              text: gate.message,
              isError: true,
            });
            return;
          }
        }

        if (abortController.signal.aborted) {
          finish('cancelled', { text: '远程命令已取消，未执行。', isError: true });
          return;
        }

        job.phase = 'running';
        const execCtx = withAbortSignal(abortController.signal, BACKGROUND_CONTEXT);
        const execPromise = executeRemoteBash({
          services,
          conversationId: context.conversationId,
          machine,
          command,
          timeout: args.timeout as number | undefined,
          ctx: execCtx,
          onOutput: (chunk) => {
            job.liveTail = appendBoundedTail(job.liveTail, chunk);
          },
        });
        execPromise.catch(() => {});

        const res = await awaitWithContext(execPromise, execCtx);
        if (abortController.signal.aborted) {
          finish('cancelled', {
            text: `后台远程任务 ${job.id} 已取消，已尝试终止远端进程组。`,
            isError: true,
          });
          return;
        }

        // 执行后留一行审计：与原生工具同一个 capability，额外记下发到哪台机器、放行方式。
        services.db.audit({
          botId: context.botId,
          conversationId: context.conversationId,
          tool: 'remote_bash',
          capability: verdict.capability,
          decision: 'allow',
          detail: `${verdict.decision === 'ask' ? '审批后执行' : '策略放行'}：[ssh:${machine}] ${command.slice(0, 120)}`,
        });
        finish('completed', res);
      } catch (error) {
        if (abortController.signal.aborted) {
          finish('cancelled', {
            text: `后台远程任务 ${job.id} 已取消，已尝试终止远端进程组。`,
            isError: true,
          });
          return;
        }
        finish('completed', {
          text: error instanceof Error ? error.message : String(error),
          isError: true,
        });
      }
    })();

    return job;
  }

  private async handleJobAction(
    services: PluginServices,
    context: AcpBridgeSessionContext,
    jobId: string,
    action: string,
  ): Promise<BridgeToolResult> {
    this.pruneJobs(context.conversationId);
    const job = this.remoteJobs.get(jobId);
    if (!job || job.conversationId !== context.conversationId) {
      return {
        text: `Error: 未找到属于当前会话的后台远程任务 "${jobId}"（可能已完成过久被清理或会话已重置）。`,
        isError: true,
      };
    }

    if (action === 'status') {
      return job.finalResult ?? this.formatJobProgress(job);
    }
    if (action === 'wait') {
      return await this.awaitWindow(job);
    }
    if (action === 'cancel') {
      if (job.finalResult) {
        return {
          text: `后台远程任务 ${job.id} 已结束（状态: ${job.phase}），无需再取消。\n\n${job.finalResult.text}`,
          ...(job.finalResult.isError ? { isError: true } : {}),
        };
      }
      this.abortJob(services, job);
      await Promise.race([job.donePromise, delayWithSignals(300)]);
      return {
        text: `已取消后台远程任务 ${job.id}（已通知终止远端进程组并撤回未审批卡片）。`,
      };
    }
    return {
      text: `Error: 不支持的 action="${action}"（仅支持 wait / status / cancel）。`,
      isError: true,
    };
  }

  private async awaitWindow(job: HostedRemoteBashJob): Promise<BridgeToolResult> {
    if (job.finalResult) return job.finalResult;
    const waitMs = this.deps.getRemoteSyncWaitMs();
    const turnSignal = this.deps.getTurnAbort(job.conversationId);
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        job.waiters.delete(done);
        turnSignal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      timer.unref?.();
      job.waiters.add(done);
      if (job.finalResult || turnSignal?.aborted) {
        done();
        return;
      }
      turnSignal?.addEventListener('abort', done, { once: true });
    });
    if (turnSignal?.aborted || job.abortController.signal.aborted) {
      await Promise.race([job.donePromise, delayWithSignals(100)]);
      return job.finalResult ?? { text: `后台远程任务 ${job.id} 已中止。`, isError: true };
    }
    return job.finalResult ?? this.formatJobProgress(job);
  }

  private formatJobProgress(job: HostedRemoteBashJob): BridgeToolResult {
    const elapsedSec = Math.max(1, Math.round((Date.now() - job.createdAt) / 1000));
    const syncSec = Math.max(1, Math.round(this.deps.getRemoteSyncWaitMs() / 1000));
    if (job.phase === 'waiting_approval') {
      return {
        text: [
          '[remote_bash 后台托管中]',
          `- jobId: ${job.id}`,
          `- 状态: waiting_approval（等待用户审批，已等待约 ${elapsedSec} 秒）`,
          `- 机器: ${job.machine}`,
          `- 说明: 为避免触发外部会话 3 分钟单次 MCP 超时（当前单次等待上限 ${syncSec} 秒），审批卡仍在后台有效等待中；请调用 remote_bash({ jobId: "${job.id}", action: "wait" }) 继续等待用户确认并拿到执行结果，或用 action: "cancel" 取消。`,
        ].join('\n'),
      };
    }
    const lines = [
      '[remote_bash 后台托管中]',
      `- jobId: ${job.id}`,
      `- 状态: running（远端命令仍在执行，已持续约 ${elapsedSec} 秒）`,
      `- 机器: ${job.machine}`,
      `- 说明: 为避免触发外部会话 3 分钟单次 MCP 超时（当前单次等待上限 ${syncSec} 秒），远端命令保持在进程组托管运行未中断；如需拿到完整输出，请调用 remote_bash({ jobId: "${job.id}", action: "wait" }) 接力等待下一个窗口，或用 action: "status" / "cancel"。`,
    ];
    if (job.liveTail) {
      lines.push(
        '',
        wrapExternal(job.liveTail, {
          source: 'remote_bash',
          attrs: { machine: job.machine, command: job.command },
        }),
      );
    }
    return { text: lines.join('\n') };
  }

  private abortJob(services: PluginServices | undefined, job: HostedRemoteBashJob): void {
    if (job.finalResult) return;
    const wasWaitingApproval = job.phase === 'waiting_approval';
    if (!job.abortController.signal.aborted) {
      job.abortController.abort();
    }
    if (wasWaitingApproval && services) {
      this.releaseApprovals(services, job.conversationId);
    }
  }

  private pruneJobs(conversationId: string): void {
    const now = Date.now();
    const completedForConv: HostedRemoteBashJob[] = [];
    for (const [jobId, job] of this.remoteJobs.entries()) {
      if (!job.finalResult || job.finishedAt === undefined) continue;
      if (now - job.finishedAt > COMPLETED_REMOTE_JOB_TTL_MS) {
        this.remoteJobs.delete(jobId);
        continue;
      }
      if (job.conversationId === conversationId) {
        completedForConv.push(job);
      }
    }
    if (completedForConv.length > MAX_COMPLETED_REMOTE_JOBS_PER_CONV) {
      completedForConv.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
      const excess = completedForConv.length - MAX_COMPLETED_REMOTE_JOBS_PER_CONV;
      for (let i = 0; i < excess; i += 1) {
        this.remoteJobs.delete(completedForConv[i]!.id);
      }
    }
  }

  /** 审批卡创建 + 等回执；每一条失败路径都是“不执行”。 */
  private async awaitApproval(
    services: PluginServices,
    context: AcpBridgeSessionContext,
    verdict: { capability: string; reason: string },
    args: Record<string, unknown>,
    jobAbortSignal?: AbortSignal,
  ): Promise<{ status: 'approved' } | { status: 'refused'; message: string }> {
    const request = {
      conversationId: context.conversationId,
      taskId: '',
      tool: 'remote_bash',
      capability: verdict.capability,
      args,
      reason: verdict.reason,
    };
    const deferred = services.deferApproval
      ? await services.deferApproval(request)
      : (await services.requestApproval(request))
        ? ({ status: 'approved' } as const)
        : undefined;
    if (!deferred) {
      return {
        status: 'refused',
        message:
          '策略要求这条远程命令先经人确认，但当前会话没有可回传的审批通道，命令没有执行。请在主对话里由用户决定（或先把安全策略调松）。',
      };
    }
    if (deferred.status === 'approved') return { status: 'approved' };

    const approval = deferred.approval;
    const decision = await this.waitForApproval(
      services,
      context.conversationId,
      approval.id,
      jobAbortSignal,
    );
    if (decision === 'allowed') return { status: 'approved' };
    if (decision === 'denied') {
      return {
        status: 'refused',
        message: `用户拒绝了这次远程命令（${approval.capability}），命令没有执行。不要重试同一条命令，把要做什么写进回复里问用户。`,
      };
    }
    if (decision === 'aborted') {
      return { status: 'refused', message: '本轮已中止，等待审批的远程命令没有执行。' };
    }
    const minutes = Math.max(1, Math.round((this.deps.getApprovalWaitMs() ?? ACP_APPROVAL_WAIT_MS) / 60_000));
    return {
      status: 'refused',
      message: `等待用户审批超过 ${minutes} 分钟，远程命令没有执行；审批卡已撤回。要跑就重新发起，等用户在场时确认。`,
    };
  }

  private async waitForApproval(
    services: PluginServices,
    conversationId: string,
    approvalId: string,
    jobAbortSignal?: AbortSignal,
  ): Promise<'allowed' | 'denied' | 'aborted' | 'timeout'> {
    const waitMs = Math.max(1, this.deps.getApprovalWaitMs() ?? ACP_APPROVAL_WAIT_MS);
    const deadline = Date.now() + waitMs;
    for (;;) {
      const signal = this.deps.getTurnAbort(conversationId);
      if (signal?.aborted || jobAbortSignal?.aborted) {
        this.releaseApprovals(services, conversationId);
        return 'aborted';
      }
      const row = services.db.getApproval(approvalId);
      if (!row) return 'denied';
      if (row.status === 'allowed') return 'allowed';
      if (row.status === 'denied' || row.status === 'expired') return 'denied';
      if (Date.now() >= deadline) {
        this.releaseApprovals(services, conversationId);
        return 'timeout';
      }
      await delayWithSignals(ACP_APPROVAL_POLL_MS, signal, jobAbortSignal);
    }
  }

  /** 撤回这个会话里还挂着的审批卡（超时 / 中止）：之后再点“批准”是 409，而不是一条没人等的放行。 */
  private releaseApprovals(services: PluginServices, conversationId: string): void {
    try {
      const released = services.db.releasePendingApprovalsForConversation(conversationId);
      for (const row of released) {
        services.events.publish({ type: 'approval_resolved', data: { id: row.id, status: row.status } });
      }
    } catch (error) {
      log.warn(`releasing pending approvals of ${conversationId} failed:`, error);
    }
  }
}

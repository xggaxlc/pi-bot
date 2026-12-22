import { loadAcpConfig } from '../../../domain/acp-config.js';
import type { BotConfig } from '../../../domain/types.js';
import { AcpClientError } from '../../acp-manager.js';
import { AppThread } from '../../../domain/docs.js';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import {
  ctx,
  ABORT_WAIT_TIMEOUT_MS,
  realpathOrResolved,
  isEqualOrChild,
  isProtectedSecretsCwd,
  isDirectory,
  dataRoot,
  dropQueuedItemsAsCancelled,
} from './shared.js';
import type { AcpAbortOptions } from './types.js';
import type { AcpDirectChatRunnerInternal } from './internal.js';

export function resolveWorkingDir(
    this: AcpDirectChatRunnerInternal,
    bot: BotConfig,
    agentId: string,
    cwdOverride?: string,
  ): string {
    const ownWorkspace = realpathOrResolved(this.deps.store.resolveCwd(bot));
    const cfg = loadAcpConfig(this.deps.customAcpPath).acpAgents?.[agentId];
    // 会话线程显式 cwd（Swarm worktree 成员）优先；没配再看智能体配置，最后回落到 Bot 自己的工作区。
    const configuredCwd = cwdOverride?.trim() || cfg?.cwd?.trim();
    if (!configuredCwd) return ownWorkspace;

    // 先判边界、再看存不存在：指到凭据目录 / 数据目录里的路径，哪怕目录还没建起来也是违规。
    const target = realpathOrResolved(configuredCwd);
    if (isProtectedSecretsCwd(target)) {
      throw new AcpClientError('runtime', '安全限制：禁止在平台凭据目录内运行外部 ACP 智能体');
    }
    if (isEqualOrChild(target, dataRoot()) && !isEqualOrChild(target, ownWorkspace)) {
      throw new AcpClientError(
        'runtime',
        `安全限制：外部 ACP 智能体的工作目录必须在平台数据目录之外，只有本 Bot 自己的工作区例外：${target}`,
      );
    }
    if (!isDirectory(target)) {
      throw new AcpClientError('runtime', `安全限制：外部 ACP 智能体的工作目录不存在或不是目录：${target}`);
    }
    return target;
  }

export async function readStoredSessionId(this: AcpDirectChatRunnerInternal, conversationId: string): Promise<string | undefined> {
    const cached = this.sessionIds.get(conversationId);
    if (cached) return cached;
    const doc = await this.deps.harness().snapshot(AppThread, conversationIdOf(conversationId), ctx);
    const stored = typeof doc?.acpSessionId === 'string' && doc.acpSessionId.trim()
      ? doc.acpSessionId.trim()
      : undefined;
    if (stored) this.sessionIds.set(conversationId, stored);
    return stored;
  }

export async function persistSessionId(this: AcpDirectChatRunnerInternal, conversationId: string, sessionId: string | undefined): Promise<void> {
    if (sessionId) this.sessionIds.set(conversationId, sessionId);
    else this.sessionIds.delete(conversationId);

    const cid = conversationIdOf(conversationId);
    await this.deps.harness().commit(async (tx) => {
      const doc = await tx.doc(AppThread, cid);
      if (sessionId) {
        doc.acpSessionId = sessionId;
      } else if ('acpSessionId' in doc) {
        delete doc.acpSessionId;
      }
    }, ctx);
  }

export async function abort(this: AcpDirectChatRunnerInternal, conversationId: string, options?: AcpAbortOptions): Promise<void> {
    if (options?.clearQueue) {
      this.discardPendingWakeRetriesForConversation(conversationId, '排队唤醒已取消');
    }
    const run = this.runs.get(conversationId);
    if (!run) return;
    if (options?.clearQueue) {
      // Swarm 成员中止：队列里残留的唤醒（尚未开跑）同步摘掉并结算 cancelled，不再继续执行。
      run.clearQueueRequested = true;
      run.clearEpoch += 1;
      run.discardPersistedOnExit = true;
      dropQueuedItemsAsCancelled(run, (item) => this.discardPersistedWake(item, '排队唤醒已取消'));
      this.projector.emitNow(conversationId, run);
    }
    run.cancelRequested = true;
    run.currentAbort?.abort();
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, ABORT_WAIT_TIMEOUT_MS);
      timer.unref?.();
      run.turnSettledResolvers.push(finish);
      if (!run.currentAbort) finish();
    });
  }

export async function resetSession(this: AcpDirectChatRunnerInternal, conversationId: string, bot: BotConfig): Promise<void> {
    this.discardPendingWakeRetriesForConversation(conversationId, '会话已重置，排队唤醒已取消');
    const run = this.runs.get(conversationId);
    if (run) {
      run.clearQueueRequested = true;
      run.clearEpoch += 1;
      run.discardPersistedOnExit = true;
      dropQueuedItemsAsCancelled(run, (item) => this.discardPersistedWake(item, '会话已重置，排队唤醒已取消'));
      await this.abort(conversationId);
      await run.loopPromise?.catch(() => {});
    }
    this.projector.clearUsage(conversationId);
    this.bridge?.revokeConversation(conversationId);
    const oldSessionId = await this.readStoredSessionId(conversationId);
    if (oldSessionId && bot.acpAgentId) {
      await this.manager.evictSession(bot.acpAgentId, oldSessionId, conversationId);
    }
    await this.persistSessionId(conversationId, undefined);
  }

export async function abortAll(this: AcpDirectChatRunnerInternal): Promise<void> {
    this.clearWakeRetryTimersOnly();
    const ids = [...this.runs.keys()];
    for (const id of ids) {
      const run = this.runs.get(id);
      if (run) {
        run.clearQueueRequested = true;
        run.clearEpoch += 1;
        run.discardPersistedOnExit = false;
        dropQueuedItemsAsCancelled(run);
      }
    }
    const loops = ids.map((id) => this.runs.get(id)?.loopPromise).filter((p): p is Promise<void> => Boolean(p));
    await Promise.all(ids.map((id) => this.abort(id)));
    await Promise.all(loops.map((p) => p.catch(() => {})));
    await this.bridge?.dispose();
  }

export function dispose(this: AcpDirectChatRunnerInternal): void {
    this.disposed = true;
    this.clearWakeRetryTimersOnly();
    this.unhookCleanup();
    void this.bridge?.dispose();
  }

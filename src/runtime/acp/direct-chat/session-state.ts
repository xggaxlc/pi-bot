import { loadAcpConfig } from '../../../domain/acp-config.js';
import type { BotConfig } from '../../../domain/types.js';
import { AcpClientError } from '../../acp-manager.js';
import { AppThread } from '../../../domain/docs.js';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import {
  ctx,
  realpathOrResolved,
  isEqualOrChild,
  isProtectedSecretsCwd,
  isDirectory,
  dataRoot,
} from './shared.js';
import type { AcpDirectChatRunnerState } from './internal.js';

export function resolveWorkingDir(
    state: AcpDirectChatRunnerState,
    bot: BotConfig,
    agentId: string,
    cwdOverride?: string,
  ): string {
    const ownWorkspace = realpathOrResolved(state.deps.store.resolveCwd(bot));
    const cfg = loadAcpConfig(state.deps.customAcpPath).acpAgents?.[agentId];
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

export async function readStoredSessionId(state: AcpDirectChatRunnerState, conversationId: string): Promise<string | undefined> {
    const cached = state.sessionIds.get(conversationId);
    if (cached) return cached;
    const doc = await state.deps.harness().snapshot(AppThread, conversationIdOf(conversationId), ctx);
    const stored = typeof doc?.acpSessionId === 'string' && doc.acpSessionId.trim()
      ? doc.acpSessionId.trim()
      : undefined;
    if (stored) state.sessionIds.set(conversationId, stored);
    return stored;
  }

export async function persistSessionId(state: AcpDirectChatRunnerState, conversationId: string, sessionId: string | undefined): Promise<void> {
    if (sessionId) state.sessionIds.set(conversationId, sessionId);
    else state.sessionIds.delete(conversationId);

    const cid = conversationIdOf(conversationId);
    await state.deps.harness().commit(async (tx) => {
      const doc = await tx.doc(AppThread, cid);
      if (sessionId) {
        doc.acpSessionId = sessionId;
      } else if ('acpSessionId' in doc) {
        delete doc.acpSessionId;
      }
    }, ctx);
  }

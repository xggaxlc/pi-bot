import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Conversation } from '@earendil-works/pi-durable';
import type { BackgroundJobRecord, BackgroundJobStatus } from '../../contracts/background-jobs.js';
import type { BotDb } from '../../db.js';
import { redactWithNeedles } from '../../domain/secrets.js';
import type { DomainStore } from '../../domain/store.js';
import type { BotConfig } from '../../domain/types.js';
import { renderPrompt } from '../../prompts/render.js';
import { neutralizeIdentityPrefixes, sanitizeXmlAttr, wrapExternal } from '../../security/external-content.js';
import type { AcpBridgeSessionKind } from '../acp-platform-bridge.js';
import { sessionKindOfTaskId } from '../acp/direct-chat/shared.js';
import { isLocalEnvId } from '../conversation-env.js';
import { isUnknownConversation } from '../delete-cascade.js';
import { bgJobDoneRequestId } from '../work-ids.js';
import { readJobLogSlice } from './log-writer.js';

const bgCtx: Context = BACKGROUND_CONTEXT;

export function buildJobLabel(rawLabel: string | undefined, command: string, needles: readonly string[]): string {
  const redactedExplicit = rawLabel ? redactWithNeedles(rawLabel.trim(), needles) : '';
  if (redactedExplicit) {
    return redactedExplicit.length > 80 ? `${redactedExplicit.slice(0, 77)}...` : redactedExplicit;
  }
  const firstLine = redactWithNeedles(command, needles).split(/\r?\n/)[0]?.replace(/\s+/g, ' ').trim() ?? '';
  if (!firstLine) return '后台命令';
  return firstLine.length > 60 ? `${firstLine.slice(0, 57)}...` : firstLine;
}

export function statusLabelOf(status: BackgroundJobStatus): string {
  switch (status) {
    case 'running':
      return '运行中';
    case 'completed':
      return '已完成';
    case 'failed':
      return '执行失败';
    case 'timeout':
      return '执行超时';
    case 'cancelled':
      return '已手动终止';
    case 'interrupted':
      return '服务重启中断';
  }
}

export function formatDurationText(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0 秒';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec} 秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours} 小时 ${remMins} 分钟` : `${hours} 小时`;
}

export async function deliverBackgroundJobCompletion(
  deps: {
    db: BotDb;
    store: DomainStore;
    conversationById: (conversationId: string) => Promise<Conversation | undefined>;
    snapshotThread?: (conversationId: string) => Promise<{ kind?: string; taskId?: string } | undefined>;
    subscribe: (conversationId: string) => () => void;
    refreshBeforeDispatch: (conversationId: string) => Promise<void>;
    now: () => number;
    isStopping: () => boolean;
    bgJobsDir?: string;
    deliverAcpBgJobDone?: (input: {
      conversation: Conversation;
      conversationId: string;
      bot: BotConfig;
      modelPrompt: string;
      displayText: string;
      sessionKind: AcpBridgeSessionKind;
      deferredEntry?: { kind: string; requestId?: string; data: JsonValue };
    }) => void | Promise<void>;
  },
  job: BackgroundJobRecord,
): Promise<void> {
  if (deps.isStopping()) return;
  const fresh = deps.db.getBackgroundJob(job.id) ?? job;
  if (!fresh.notifyOnExit) return;
  if (fresh.status === 'cancelled') return;
  if (fresh.daemon && fresh.status !== 'failed' && fresh.status !== 'timeout') return;
  if (fresh.notifiedAt !== null) return;
  if (deps.db.hasAcpPendingWake('bg_job', fresh.id)) return;
  const bot = deps.store.getBot(fresh.botId);
  if (!bot) return;

  let conversation: Conversation | undefined;
  try {
    conversation = await deps.conversationById(fresh.conversationId);
  } catch (error) {
    if (isUnknownConversation(error)) return;
    throw error;
  }
  if (!conversation) return;

  let threadDoc: { kind?: string; taskId?: string } | undefined;
  if (deps.snapshotThread) {
    try {
      threadDoc = await deps.snapshotThread(fresh.conversationId);
    } catch {
      threadDoc = undefined;
    }
  }
  if (threadDoc?.kind === 'task' && !fresh.daemon) {
    // Task/subagent/routine sessions must never receive non-daemon completion wakes.
    return;
  }
  const taskId = typeof threadDoc?.taskId === 'string' && threadDoc.taskId ? threadDoc.taskId : undefined;
  // Fail closed for task threads: the work-order row must still exist and be queued/running.
  // Missing rows (archived / never created) and ended work-orders never receive a completion wake.
  const canDeliverToThread = (): boolean => {
    const workItem = deps.db.getWorkItemLifecycleForSession(fresh.conversationId, taskId);
    if (workItem) {
      if (!fresh.daemon || workItem.kind !== 'assignment') return false;
      return workItem.status === 'queued' || workItem.status === 'running';
    }
    return threadDoc?.kind !== 'task';
  };
  if (!canDeliverToThread()) return;

  deps.subscribe(fresh.conversationId);
  await deps.refreshBeforeDispatch(fresh.conversationId);
  // Re-check after refresh: the work-order may have ended or a pending wake may have been recorded.
  if (!canDeliverToThread()) return;
  const latest = deps.db.getBackgroundJob(fresh.id) ?? fresh;
  if (latest.notifiedAt !== null || deps.db.hasAcpPendingWake('bg_job', latest.id)) return;
  const latestBot = deps.store.getBot(latest.botId);
  if (!latestBot) return;

  const isRemote = !isLocalEnvId(fresh.envId);
  const isAcp = fresh.kind === 'acp';
  const rawTail = (fresh.tailPreview || readJobLogSlice(fresh.logPath, { tail: true, maxBytes: 2048, ...(deps.bgJobsDir ? { rootDir: deps.bgJobsDir } : {}) }).content).trim();
  // Delegated-agent output is third-party text exactly like a remote command's: wrap it, never inline it raw.
  const formattedTail = !rawTail
    ? ''
    : isAcp
      ? wrapExternal(rawTail, { source: 'acp_run', attrs: { agent: fresh.acpAgent } })
      : isRemote
        ? wrapExternal(rawTail, {
            source: 'remote_bash',
            attrs: { machine: fresh.envId, command: fresh.command },
          })
        : neutralizeIdentityPrefixes(rawTail);

  const durationMs = Math.max(0, (fresh.finishedAt ?? deps.now()) - fresh.startedAt);
  const durationText = formatDurationText(durationMs);
  const statusLabel = statusLabelOf(fresh.status);
  const summary = isAcp
    ? `外部智能体任务「${fresh.label}」（${fresh.acpAgent}）${statusLabel}（耗时 ${durationText}）`
    : `后台命令「${fresh.label}」${statusLabel}${
        fresh.exitCode !== null ? `（退出码 ${fresh.exitCode}，耗时 ${durationText}）` : `（耗时 ${durationText}）`
      }`;

  const content = isAcp
    ? renderPrompt('events/bg-acp-job-done', {
        job: {
          id: sanitizeXmlAttr(fresh.id),
          status: sanitizeXmlAttr(fresh.status),
          agent: sanitizeXmlAttr(fresh.acpAgent) || '(未知)',
          statusLabel,
          durationText: sanitizeXmlAttr(durationText),
          label: neutralizeIdentityPrefixes(fresh.label),
          command: neutralizeIdentityPrefixes(fresh.command),
          error: fresh.error ? neutralizeIdentityPrefixes(fresh.error) : '',
          sessionId: neutralizeIdentityPrefixes(fresh.acpSessionId),
          sessionIdText: neutralizeIdentityPrefixes(fresh.acpSessionId) || '未知（智能体未回报）',
          logPath: fresh.logPath,
          tail: formattedTail,
        },
      })
    : renderPrompt('events/bg-job-done', {
        job: {
          id: sanitizeXmlAttr(fresh.id),
          status: sanitizeXmlAttr(fresh.status),
          envId: sanitizeXmlAttr(fresh.envId),
          envLabel: isRemote ? `远程 (${fresh.envId})` : '本机',
          statusLabel,
          exitCodeText: sanitizeXmlAttr(fresh.exitCode === null ? '无' : String(fresh.exitCode)),
          durationText: sanitizeXmlAttr(durationText),
          label: neutralizeIdentityPrefixes(fresh.label),
          command: neutralizeIdentityPrefixes(fresh.command),
          error: fresh.error ? neutralizeIdentityPrefixes(fresh.error) : '',
          logPath: fresh.logPath,
          tail: formattedTail,
        },
      });

  const requestId = bgJobDoneRequestId(fresh.id);
  const entryData = {
    jobId: fresh.id,
    kind: fresh.kind,
    label: fresh.label,
    command: fresh.command,
    status: fresh.status,
    exitCode: fresh.exitCode,
    durationMs,
    envId: fresh.envId,
    acpAgent: fresh.acpAgent,
    acpSessionId: fresh.acpSessionId,
    summary,
    wake: true,
    at: deps.now(),
  };

  // Select channel at delivery time so native->ACP switches during execution route through ACP.
  if (latestBot.acpAgentId?.trim() && deps.deliverAcpBgJobDone) {
    const existing =
      typeof conversation.commit === 'function'
        ? await conversation.commit(async (tx) => tx.submissionByRequest(conversation.id, requestId), bgCtx)
        : undefined;
    if (existing?.entry !== undefined) {
      deps.db.deleteAcpPendingWakeBySource('bg_job', fresh.id);
    } else {
      const sessionKind: AcpBridgeSessionKind =
        threadDoc?.kind === 'task' ? sessionKindOfTaskId(taskId ?? '') : 'dm';
      await deps.deliverAcpBgJobDone({
        conversation,
        conversationId: fresh.conversationId,
        bot: latestBot,
        modelPrompt: content,
        displayText: summary,
        sessionKind,
        deferredEntry: {
          kind: 'app.bg-job-done',
          requestId,
          data: entryData,
        },
      });
    }
    if (deps.db.hasAcpPendingWake('bg_job', fresh.id)) return;
    deps.db.markBackgroundJobNotified(fresh.id, deps.now());
    return;
  }

  await conversation.submit(
    {
      type: 'input',
      whenBusy: 'followUp',
      requestId,
      content,
      entry: {
        kind: 'app.bg-job-done',
        data: entryData,
      },
    },
    bgCtx,
  );

  deps.db.markBackgroundJobNotified(fresh.id, deps.now());
}

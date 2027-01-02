import React, { useCallback, useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle, X } from 'lucide-react';
import { api } from '../../lib/api';
import { DIALOG_EXIT_MS, usePresence } from '../../lib/usePresence';
import { useSheetSwipeDismiss } from '../../lib/useSheetSwipeDismiss';
import { t as translate, useI18n } from '../../lib/i18n';

/**
 * 「全部停止」的确认弹窗（C1-c，07-web §2 第 3 条 / 07-web-copy §2.3）。
 *
 * 两档停止：输入框里的按钮停这一轮，这里停这个 Bot 发起的**全部**工作。所以它先拉预览、把「会停什么 /
 * 不会停什么 / 排队消息会保留」三句话摆出来再确认——按钮本身不直接动手（防误触），也没有撤销。
 *
 * 文案口径是 07-web-copy §5.2「全部停止」：按 Bot 和数量**聚合**，不逐条列清单；
 * 人名一律用显示名，不出现内部 id（G-23）。「这一轮回答」和工单的计数分开说，所以后端结果里有 `turn`（G-25）。
 */
interface StopAllTaskView {
  id: string;
  title: string;
  status: 'queued' | 'running' | 'cancelled' | 'failed';
  toBotId: string;
  notStarted: boolean;
}

interface StopAllSubagentView {
  id: string;
  title: string;
  status: 'queued' | 'running' | 'cancelled' | 'failed';
  parentConversationId: string;
}

interface StopAllBackgroundJobView {
  id: string;
  label: string;
  command: string;
  envId: string;
  status: 'running' | 'cancelled';
}

interface StopAllSwarmView {
  id: string;
  title: string;
  status: string;
  workingMembers: number;
  totalMembers: number;
}

interface StopAllPreviewView {
  botId: string;
  conversationId: string;
  turn: boolean;
  willStop: {
    tasks: StopAllTaskView[];
    subagents: StopAllSubagentView[];
    backgroundJobs?: StopAllBackgroundJobView[];
    swarm?: StopAllSwarmView;
  };
  kept: {
    routines: Array<{ id: string; runId: string; title: string; nextRunAt: number | null }>;
    inbound: Array<{ id: string; title: string; fromBotId: string; status: 'queued' | 'running' }>;
  };
  queuedUserMessages: number;
  truncated: boolean;
}

interface StopAllResultView {
  ok: true;
  /** 动手前这一轮在跑（`preview.turn` 的同一口径），见 `StopAllResult`。 */
  turn: boolean;
  stopped: {
    tasks: StopAllTaskView[];
    subagents: StopAllSubagentView[];
    routines: unknown[];
    backgroundJobs?: StopAllBackgroundJobView[];
    swarmPaused?: number;
  };
  kept: StopAllPreviewView['kept'];
  failed: Array<{ id: string; kind: 'task' | 'subagent'; title: string; error: string }>;
  left: Array<{ id: string; kind: 'task' | 'subagent'; title: string }>;
  requeuedUserMessages: number;
  requeueFailed: boolean;
  truncated: boolean;
}

interface StopAllDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  botId: string;
  botName: string;
  /**
   * 工单派到的那个 Bot 的显示名：聚合句「含交给 开发 的 1 个」就靠它（G-23）。
   * 找不到 / 没给就写「另一个 Bot」——**绝不回退成内部 id**。
   */
  botNameById?: (id: string) => string | undefined;
  conversationId: string;
  /** 停完回调：时间线和看板由 SSE 自己更新，这里只给调用方一个刷新机会。 */
  onStopped?: () => void;
  /**
   * 受控预览：传了（非 `undefined`）就不再自己拉 `/stop-all/preview`，直接用这一份。
   *
   * 测试要用（`renderUi` 不跑 effect，真拉也拿不到），与 `WorkCard` 的 `expanded` 是同一套做法。
   */
  preview?: StopAllPreviewView | null;
}

/**
 * 「N 个任务」 / 「N 个任务（含交给 开发 的 1 个）」——按 `toBotId` 聚合（07-web-copy §5.2）。
 *
 * 名字从 `botNameById` 拿，拿不到就写「另一个 Bot」：界面上**不允许**出现内部 id（G-23）。
 */
function tasksPhrase(
  tasks: StopAllTaskView[],
  botId: string,
  botNameById?: (id: string) => string | undefined,
): string {
  const grouped = new Map<string, number>();
  for (const task of tasks) {
    if (task.toBotId === botId) continue;
    grouped.set(task.toBotId, (grouped.get(task.toBotId) ?? 0) + 1);
  }
  const parts = [...grouped.entries()].map(
    ([id, count]) => translate('chat.stopAll.botCountPart', { name: botNameById?.(id)?.trim() || translate('chat.stopAll.anotherBot'), count }),
  );
  if (parts.length === 0) return translate('chat.stopAll.tasksCount', { count: tasks.length });
  return translate('chat.stopAll.tasksWithDelegate', { count: tasks.length, parts: parts.join(translate('chat.stopAll.listSep')) });
}

/** 第一句：会停什么。0 项的那一类整段省掉，不写「0 个」。 */
function stopSentence(
  preview: StopAllPreviewView,
  botId: string,
  botNameById?: (id: string) => string | undefined,
): string {
  const parts: string[] = [];
  if (preview.turn) parts.push(translate('chat.stopAll.turn'));
  if (preview.willStop.tasks.length > 0) parts.push(tasksPhrase(preview.willStop.tasks, botId, botNameById));
  if (preview.willStop.subagents.length > 0) parts.push(translate('chat.stopAll.subagents', { count: preview.willStop.subagents.length }));
  const bgCount = preview.willStop.backgroundJobs?.length ?? 0;
  if (bgCount > 0) parts.push(translate('chat.stopAll.bgJobs', { count: bgCount }));
  const swarm = preview.willStop.swarm;
  if (swarm) {
    parts.push(
      translate('chat.stopAll.swarm', {
        working: swarm.workingMembers,
        total: swarm.totalMembers,
      }),
    );
  }
  return translate('chat.stopAll.willStop', { list: parts.join(translate('chat.stopAll.listSep')) });
}

/** 第二句：不会停什么。定时任务固定写，不跟「正在跑」的计数；inbound 聚合成一句，名字是**本 Bot**。 */
function keepSentence(preview: StopAllPreviewView, botName: string): string {
  const inbound = preview.kept.inbound.length;
  const inboundPart = inbound > 0 ? translate('chat.stopAll.inboundPart', { botName, count: inbound }) : '';
  return translate('chat.stopAll.willKeep', { inbound: inboundPart });
}

export const StopAllDialog: React.FC<StopAllDialogProps> = ({
  open,
  onOpenChange,
  botId,
  botName,
  botNameById,
  conversationId,
  onStopped,
  preview: previewOverride,
}) => {
  const { t } = useI18n();
  const [previewState, setPreviewState] = useState<StopAllPreviewView | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [result, setResult] = useState<StopAllResultView | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);

  const controlled = previewOverride !== undefined;
  const preview = controlled ? previewOverride : previewState;
  const loading = controlled ? false : fetching;

  // 每次打开都重新拉：预览是「现在会停什么」，不能拿上次的清单糊弄用户。
  useEffect(() => {
    if (!open || controlled) return;
    let cancelled = false;
    setPreviewState(null);
    setPreviewError(null);
    setResult(null);
    setStopError(null);
    setFetching(true);
    api<StopAllPreviewView>(
      `/api/bots/${encodeURIComponent(botId)}/stop-all/preview?conversationId=${encodeURIComponent(conversationId)}`,
    )
      .then((data) => {
        if (!cancelled) setPreviewState(data);
      })
      .catch((error: unknown) => {
        if (!cancelled) setPreviewError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (!cancelled) setFetching(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, controlled, botId, conversationId]);

  const handleStop = useCallback(async () => {
    if (stopping) return;
    setStopping(true);
    setStopError(null);
    try {
      const data = await api<StopAllResultView>(`/api/bots/${encodeURIComponent(botId)}/stop-all`, {
        method: 'POST',
        body: { conversationId },
      });
      setResult(data);
      onStopped?.();
      // 全部停干净就关窗；有失败项时留在窗里，让用户看见是哪几项。
      if (data.failed.length === 0) onOpenChange(false);
    } catch (error: unknown) {
      setStopError(error instanceof Error ? error.message : String(error));
    } finally {
      setStopping(false);
    }
  }, [botId, conversationId, onOpenChange, onStopped, stopping]);

  const { present, visible } = usePresence(open, DIALOG_EXIT_MS);
  const swipe = useSheetSwipeDismiss({
    enabled: visible,
    onDismiss: () => onOpenChange(false),
  });

  const taskCount = preview?.willStop.tasks.length ?? 0;
  const subagentCount = preview?.willStop.subagents.length ?? 0;
  const bgJobCount = preview?.willStop.backgroundJobs?.length ?? 0;
  const hasSwarm = Boolean(preview?.willStop.swarm);
  const nothingToStop =
    Boolean(preview) && !preview!.turn && taskCount === 0 && subagentCount === 0 && bgJobCount === 0 && !hasSwarm;

  if (!present) return null;

  return (
    <Dialog.Root open={visible} onOpenChange={onOpenChange}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          ref={swipe.overlayRef}
          forceMount
          className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        <Dialog.Content
          ref={swipe.sheetRef}
          forceMount
          data-mobile-sheet="true"
          onTouchStart={swipe.handleTouchStart}
          onTouchEnd={swipe.handleTouchEnd}
          onTouchCancel={swipe.handleTouchCancel}
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[92vw] max-w-md bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] p-4 sm:p-5 shadow-lg border border-[var(--border-subtle)] z-50 data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:right-0 max-sm:translate-x-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-t-[var(--radius-xl)] max-sm:rounded-b-none max-sm:border-b-0 max-sm:pt-2 max-sm:pb-[calc(1rem_+_env(safe-area-inset-bottom,0px))] max-sm:data-[state=open]:animate-sheet-bottom max-sm:data-[state=closed]:animate-sheet-bottom-out focus:outline-none"
        >
          <div
            data-sheet-handle=""
            aria-hidden="true"
            className="sm:hidden flex justify-center pb-2.5 flex-shrink-0 touch-none"
          >
            <span className="h-1 w-9 rounded-full bg-[var(--border-strong)]" />
          </div>
          <div data-sheet-handle="" className="flex items-start gap-3.5">
            <div className="w-9 h-9 rounded-[var(--radius-md)] flex items-center justify-center flex-shrink-0 bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/20">
              <AlertTriangle className="w-4 h-4" />
            </div>
            <div className="flex-1 min-w-0 pt-0.5">
              <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)] tracking-tight">
                {t('chat.stopAll.title', { botName })}
              </Dialog.Title>
              <Dialog.Description className="text-xs text-[var(--text-secondary)] mt-1.5 leading-relaxed">
                {t('chat.stopAll.desc')}
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label={t('chat.preview.close')}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <div className="mt-3.5 text-xs text-[var(--text-secondary)] leading-relaxed max-h-[46vh] overflow-y-auto pr-1">
            {loading && <p className="text-[var(--text-muted)]">{t('chat.stopAll.loading')}</p>}
            {previewError && <p className="text-rose-600 dark:text-rose-400">{t('chat.stopAll.previewError', { error: previewError })}</p>}
            {preview &&
              (nothingToStop ? (
                <p className="text-[var(--text-muted)]">{t('chat.stopAll.nothing')}</p>
              ) : (
                <>
                  {/* 三句：会停什么 / 不会停什么 / 排队的怎么办（07-web-copy §5.2「全部停止」）。 */}
                  <p className="font-medium text-[var(--text-primary)]">{stopSentence(preview, botId, botNameById)}</p>
                  <p className="mt-1.5">{keepSentence(preview, botName)}</p>
                  <p className="mt-1.5">{t('chat.stopAll.keepQueued')}</p>
                  {preview.truncated && <p className="mt-1 text-amber-700 dark:text-amber-300">{t('chat.stopAll.truncated')}</p>}
                </>
              ))}

            {result && result.failed.length > 0 && (
              <div className="mt-3 rounded-[var(--radius-sm)] border border-amber-500/25 bg-amber-500/10 px-2.5 py-2 text-amber-900 dark:text-amber-200">
                <p className="font-medium">
                  {t('chat.stopAll.partialFailed', { stopped: result.stopped.tasks.length + result.stopped.subagents.length + (result.stopped.backgroundJobs?.length ?? 0) + (result.stopped.swarmPaused ?? 0), failed: result.failed.length })}
                </p>
                <ul className="mt-1 space-y-0.5">
                  {result.failed.map((item) => (
                    <li key={`${item.kind}-${item.id}`}>
                      · {item.title}（{item.error}）
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {result && result.requeueFailed && (
              <p className="mt-2 text-amber-700 dark:text-amber-300">{t('chat.stopAll.requeueFailed')}</p>
            )}
            {stopError && <p className="mt-2 text-rose-600 dark:text-rose-400">{t('chat.stopAll.stopFailed', { error: stopError })}</p>}
          </div>

          <div className="mt-4 flex items-center justify-end gap-2">
            <Dialog.Close asChild>
              <button
                type="button"
                className="px-3 py-1.5 text-xs rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
              >
                {t('chat.queue.cancelBtn')}
              </button>
            </Dialog.Close>
            <button
              type="button"
              onClick={() => void handleStop()}
              disabled={stopping || loading || Boolean(previewError) || nothingToStop}
              className={`px-3 py-1.5 text-xs rounded-[var(--radius-sm)] text-white transition-colors ${
                stopping || loading || Boolean(previewError) || nothingToStop
                  ? 'bg-rose-400/50 cursor-not-allowed'
                  : 'bg-rose-600 hover:bg-rose-700 cursor-pointer'
              }`}
            >
              {stopping ? t('chat.stopAll.stopping') : t('chat.header.stopAll')}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

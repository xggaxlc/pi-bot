import React, { useCallback, useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle, X } from 'lucide-react';
import { api } from '../lib/api';
import { workStatusLabel } from '../copy/status';

/**
 * 「全部停止」的确认弹窗（C1-c，07-web §2 第 3 条 / 07-web-copy §2.3）。
 *
 * 两档停止：输入框里的按钮停这一轮，这里停这个 Bot 发起的**全部**工作。所以它先拉预览、把「会停什么 /
 * 不会停什么 / 排队消息会保留」摆出来再确认——按钮本身不直接动手（防误触），也没有撤销。
 *
 * 文案一律走 `copy/status.ts`（`cancelled` 对用户说「已停止」），不在这里另造词。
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

interface StopAllPreviewView {
  botId: string;
  conversationId: string;
  turn: boolean;
  willStop: { tasks: StopAllTaskView[]; subagents: StopAllSubagentView[] };
  kept: {
    routines: Array<{ id: string; runId: string; title: string; nextRunAt: number | null }>;
    inbound: Array<{ id: string; title: string; fromBotId: string; status: 'queued' | 'running' }>;
  };
  queuedUserMessages: number;
  truncated: boolean;
}

interface StopAllResultView {
  ok: true;
  stopped: { tasks: StopAllTaskView[]; subagents: StopAllSubagentView[]; routines: unknown[] };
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
  conversationId: string;
  /** 停完回调：时间线和看板由 SSE 自己更新，这里只给调用方一个刷新机会。 */
  onStopped?: () => void;
}

/** 一条清单项：标题 + 状态词（「排队中」「进行中」）。 */
const ItemLine: React.FC<{ title: string; hint?: string }> = ({ title, hint }) => (
  <li className="flex items-start gap-1.5">
    <span className="text-zinc-400 flex-shrink-0">·</span>
    <span className="min-w-0">
      <span className="break-words">{title}</span>
      {hint ? <span className="text-zinc-400"> {hint}</span> : null}
    </span>
  </li>
);

export const StopAllDialog: React.FC<StopAllDialogProps> = ({
  open,
  onOpenChange,
  botId,
  botName,
  conversationId,
  onStopped,
}) => {
  const [preview, setPreview] = useState<StopAllPreviewView | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [result, setResult] = useState<StopAllResultView | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);

  // 每次打开都重新拉：预览是「现在会停什么」，不能拿上次的清单糊弄用户。
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setPreview(null);
    setPreviewError(null);
    setResult(null);
    setStopError(null);
    setLoading(true);
    api<StopAllPreviewView>(
      `/api/bots/${encodeURIComponent(botId)}/stop-all/preview?conversationId=${encodeURIComponent(conversationId)}`,
    )
      .then((data) => {
        if (!cancelled) setPreview(data);
      })
      .catch((error: unknown) => {
        if (!cancelled) setPreviewError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, botId, conversationId]);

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

  const taskCount = preview?.willStop.tasks.length ?? 0;
  const subagentCount = preview?.willStop.subagents.length ?? 0;
  const nothingToStop = Boolean(preview) && !preview!.turn && taskCount === 0 && subagentCount === 0;
  const botNameOf = (id: string) => id;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in duration-150" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[92vw] max-w-md bg-white rounded-2xl p-4 sm:p-5 shadow-2xl border border-zinc-200/90 z-50 animate-in zoom-in-95 duration-150 focus:outline-none">
          <div className="flex items-start gap-3.5">
            <div className="w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 bg-rose-50 text-rose-600 border border-rose-100">
              <AlertTriangle className="w-4 h-4" />
            </div>
            <div className="flex-1 min-w-0 pt-0.5">
              <Dialog.Title className="text-sm font-semibold text-zinc-900 tracking-tight">
                停止 {botName} 的全部工作？
              </Dialog.Title>
              <Dialog.Description className="text-xs text-zinc-500 mt-1.5 leading-relaxed">
                停掉这个 Bot 发起的全部工作，停完不能恢复。
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="关闭"
                className="text-zinc-400 hover:text-zinc-700 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <div className="mt-3.5 text-xs text-zinc-600 leading-relaxed max-h-[46vh] overflow-y-auto pr-1">
            {loading && <p className="text-zinc-500">正在看会停掉什么…</p>}
            {previewError && <p className="text-rose-600">读取失败：{previewError}</p>}
            {preview && (
              <>
                {nothingToStop ? (
                  <p className="text-zinc-500">现在没有在跑的工作。</p>
                ) : (
                  <>
                    <p className="font-medium text-zinc-800">会停止：</p>
                    <ul className="mt-1 space-y-0.5">
                      {preview.turn && <ItemLine title="这一轮回答" />}
                      {preview.willStop.tasks.length > 0 && (
                        <ItemLine
                          title={`${preview.willStop.tasks.length} 个任务（含下游）`}
                          hint={
                            preview.willStop.tasks.some((task) => task.notStarted)
                              ? `· ${workStatusLabel('queued')}的会直接撤回`
                              : undefined
                          }
                        />
                      )}
                      {preview.willStop.tasks.slice(0, 5).map((task) => (
                        <ItemLine
                          key={task.id}
                          title={task.title}
                          hint={`· ${workStatusLabel(task.notStarted ? 'queued' : 'running')}`}
                        />
                      ))}
                      {preview.willStop.subagents.length > 0 && (
                        <ItemLine title={`${preview.willStop.subagents.length} 个后台任务`} />
                      )}
                    </ul>
                  </>
                )}

                <p className="font-medium text-zinc-800 mt-2.5">不会停：</p>
                <ul className="mt-1 space-y-0.5">
                  <li className="flex items-start gap-1.5">
                    <span className="text-zinc-400 flex-shrink-0">·</span>
                    <span>定时任务{preview.kept.routines.length > 0 ? `（${preview.kept.routines.length} 个正在跑）` : ''}</span>
                  </li>
                  {preview.kept.inbound.map((task) => (
                    <li key={task.id} className="flex items-start gap-1.5">
                      <span className="text-zinc-400 flex-shrink-0">·</span>
                      <span className="min-w-0">
                        别人派给 {botNameOf(botId)} 的「{task.title}」
                        <span className="text-zinc-400">（可以在看板里单独停）</span>
                      </span>
                    </li>
                  ))}
                </ul>

                {preview.queuedUserMessages > 0 && (
                  <p className="mt-2.5">排队中的 {preview.queuedUserMessages} 条消息会保留。</p>
                )}
                {preview.truncated && <p className="mt-1 text-amber-700">还有未列出的工作，停完请再点一次。</p>}
              </>
            )}

            {result && result.failed.length > 0 && (
              <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50/70 px-2.5 py-2 text-amber-900">
                <p className="font-medium">停了 {result.stopped.tasks.length + result.stopped.subagents.length} 项，{result.failed.length} 项没停成：</p>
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
              <p className="mt-2 text-amber-700">排队消息没能全部放回队列，请检查输入框。</p>
            )}
            {stopError && <p className="mt-2 text-rose-600">停止失败：{stopError}</p>}
          </div>

          <div className="mt-4 flex items-center justify-end gap-2">
            <Dialog.Close asChild>
              <button
                type="button"
                className="px-3 py-1.5 text-xs rounded-lg text-zinc-600 hover:bg-zinc-100 transition-colors cursor-pointer"
              >
                取消
              </button>
            </Dialog.Close>
            <button
              type="button"
              onClick={() => void handleStop()}
              disabled={stopping || loading || Boolean(previewError) || nothingToStop}
              className={`px-3 py-1.5 text-xs rounded-lg text-white transition-colors ${
                stopping || loading || Boolean(previewError) || nothingToStop
                  ? 'bg-rose-300 cursor-not-allowed'
                  : 'bg-rose-600 hover:bg-rose-700 cursor-pointer'
              }`}
            >
              {stopping ? '正在停止…' : '全部停止'}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

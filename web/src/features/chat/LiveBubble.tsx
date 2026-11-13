/**
 * 流式气泡（W-c 第一刀，`07-spec-web-batch2` §2 第 1 条）。
 *
 * 以前这个气泡画在 `ChatMessageList` **里面**，读的是整份 `liveState`：每来一个 token，`partial` 一变，
 * 列表的 `React.memo` 浅比较就失败，于是 `shownEntries.map(...)` 整张时间线重算、每条历史消息的 markdown
 * 重新解析一遍。token 级重画的代价全花在**没变的历史行**上。
 *
 * 现在它是列表的**兄弟**：`ChatArea` 直接渲染它，只给它流式自己的输入（`partial` / `partialThinking` /
 * `tools` / `running`）。列表那边只留不随 token 变的那几项（见 `lib/liveBanner.ts`），所以一个 token 只会
 * 重画这一个气泡。
 *
 * 渲染条件原样搬过来：`running` 且**没有阻塞压缩**（这一轮正等着压缩时，气泡不出现，提示条说明原因）。
 */
import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Wrench } from 'lucide-react';
import type { BotConfig, LiveStateView } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { MessageRenderer } from './MessageRenderer';
import { getToolLabel } from '../../lib/processGroup';

export interface LiveBubbleProps {
  /** 这一轮是否在跑。 */
  running: boolean;
  /** 流式正文（`liveState.partial`）。 */
  partial: string;
  /** 流式思考（`liveState.partialThinking`）。 */
  partialThinking?: string;
  /** 这一轮已经跑过的工具（`liveState.tools`）。 */
  tools?: LiveStateView['tools'];
  /** 有阻塞压缩时气泡不画（这一轮在等压缩，提示条会说明）。 */
  blockingCompaction?: boolean;
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  showThinking: boolean;
  showTools: boolean;
  onSelectBot: (botId: string) => void;
}

function LiveToolsSummary({ tools }: { tools: NonNullable<LiveStateView['tools']> }) {
  const [open, setOpen] = useState(false);
  const runningTool = [...tools].reverse().find((t) => t.status === 'running');
  // 状态只有 pending / running / done（pi-durable 的 SlotProgress）。pending 是顺序轮里还没开始的调用，
  // 不能算进「已完成」，也不能标「完成」。实时状态里没有成败，失败要等结果条目落进历史后由过程组标红。
  const doneCount = tools.filter((t) => t.status === 'done').length;
  const pendingCount = tools.filter((t) => t.status === 'pending').length;

  let summaryText: string;
  if (runningTool) {
    const label = getToolLabel(runningTool.name);
    summaryText = doneCount > 0 ? `${label} 执行中…（已完成 ${doneCount} 项）` : `${label} 执行中…`;
  } else if (pendingCount > 0) {
    summaryText = doneCount > 0 ? `等待执行 ${pendingCount} 项（已完成 ${doneCount} 项）` : `等待执行 ${pendingCount} 项`;
  } else if (tools.length === 1) {
    summaryText = `${getToolLabel(tools[0].name)} 完成`;
  } else {
    summaryText = `已执行 ${tools.length} 项操作`;
  }

  return (
    <div className="mt-2 pt-2 border-t border-zinc-200/70 text-xs select-none">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="inline-flex items-center gap-1.5 py-0.5 text-zinc-500 hover:text-zinc-800 transition-colors cursor-pointer text-left"
      >
        <Wrench className={`w-3.5 h-3.5 text-zinc-400 flex-shrink-0 ${runningTool ? 'animate-pulse text-amber-500' : ''}`} />
        <span className="font-medium truncate">{summaryText}</span>
        {open ? <ChevronDown className="w-3.5 h-3.5 text-zinc-400" /> : <ChevronRight className="w-3.5 h-3.5 text-zinc-400" />}
      </button>

      {open && (
        <div className="mt-1.5 ml-1.5 pl-3 border-l-2 border-zinc-200/80 space-y-1.5 max-h-52 overflow-y-auto">
          {tools.map((t) => (
            <div key={t.callId} className="space-y-1">
              <div className="flex items-center gap-1.5 text-zinc-600">
                <span className="font-medium">{getToolLabel(t.name)}</span>
                <span
                  className={`text-[10px] px-1.5 py-0.2 rounded ${
                    t.status === 'running'
                      ? 'text-amber-600 bg-amber-50 animate-pulse'
                      : t.status === 'done'
                        ? 'text-emerald-600 bg-emerald-50'
                        : 'text-zinc-500 bg-zinc-100'
                  }`}
                >
                  {t.status === 'running' ? '执行中' : t.status === 'done' ? '完成' : '等待中'}
                </span>
              </div>
              {t.output && (
                <div className="p-2 rounded-lg bg-zinc-900 text-zinc-300 font-mono text-[11px] leading-relaxed max-h-36 overflow-auto whitespace-pre-wrap break-all select-text">
                  {t.output}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 只在 `running` 时有输出。`React.memo` 用默认浅比较：props 全是原始值 / 稳定引用，父组件因为别的原因
 * （排队项展开、弹窗开关）重画时这里跳过；token 来了 `partial` 变了才真重画 —— 这正是要的那一次。
 */
export const LiveBubble = React.memo(function LiveBubble({
  running,
  partial,
  partialThinking,
  tools,
  blockingCompaction = false,
  activeBot,
  allBots,
  showThinking,
  showTools,
  onSelectBot,
}: LiveBubbleProps) {
  if (!running || blockingCompaction) return null;

  return (
    <div className="flex items-start gap-3" data-live-bubble="">
      <div className="mt-1 select-none">
        <BotAvatarIcon
          avatar={activeBot?.avatar}
          name={activeBot?.name || 'Bot'}
          size="md"
        />
      </div>

      <div className="flex-1 min-w-0 max-w-[92%] sm:max-w-[85%] space-y-2">
        <div className="min-w-0 max-w-full bg-[#f4f4f6] text-zinc-900 p-4 rounded-2xl rounded-tl-xs shadow-2xs">
          <MessageRenderer
            content={partial}
            thinking={partialThinking}
            isStreaming={true}
            allBots={allBots}
            onSelectBot={onSelectBot}
            showThinking={showThinking}
          />

          {showTools && tools && tools.length > 0 && <LiveToolsSummary tools={tools} />}
        </div>
      </div>
    </div>
  );
});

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
import React from 'react';
import type { BotConfig, LiveStateView } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { MessageRenderer } from './MessageRenderer';
import { ToolExecutionCard } from './ToolExecutionCard';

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

          {showTools && tools && tools.length > 0 && (
            <div className="mt-2 space-y-1">
              {tools.map((t) => (
                <ToolExecutionCard
                  key={t.callId}
                  toolName={t.name}
                  text={t.output || '正在运行中…'}
                  status={t.status === 'running' ? 'running' : 'success'}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

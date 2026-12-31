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
import { MessageRenderer, parseMessageContent } from './MessageRenderer';
import { mergeLiveProcessGroup, type ProcessGroupView } from '../../lib/processGroup';
import { ProcessStepGroup } from './ProcessStepGroup';
import { useI18n } from '../../lib/i18n';
import { useToolLabelsVersion } from '../../plugins';

export interface LiveBubbleProps {
  /** 这一轮是否在跑。 */
  running: boolean;
  waitingForUser?: boolean;
  /** 流式正文（`liveState.partial`）。 */
  partial: string;
  /** 流式思考（`liveState.partialThinking`）。 */
  partialThinking?: string;
  /** 临时阶段提示（如 ACP 慢恢复），不入会话历史。 */
  statusHint?: string;
  /** 这一轮已经跑过的工具（`liveState.tools`）。 */
  tools?: LiveStateView['tools'];
  /** 容器工具（如 `codemode`）内部的嵌套工具进度（`liveState.nestedTools`）。 */
  nestedTools?: LiveStateView['nestedTools'];
  /** 有阻塞压缩时气泡不画（这一轮在等压缩，提示条会说明）。 */
  blockingCompaction?: boolean;
  /** 时间线末尾已落库但尚未出正文的过程组，与当前流式思考/工具合并进同一折叠组。 */
  trailingProcessGroup?: ProcessGroupView | null;
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  showThinking: boolean;
  showTools: boolean;
  /** 本轮前面已经有带头像的非过程气泡（正文 / 附件）时隐藏重复头像与名字。 */
  hideHeader?: boolean;
  onSelectBot: (botId: string) => void;
}

/**
 * 只在 `running` 时有输出。`React.memo` 用默认浅比较：props 全是原始值 / 稳定引用，父组件因为别的原因
 * （排队项展开、弹窗开关）重画时这里跳过；token 来了 `partial` 变了才真重画 —— 这正是要的那一次。
 */
export const LiveBubble = React.memo(function LiveBubble({
  running,
  waitingForUser,
  partial,
  partialThinking,
  statusHint,
  tools,
  nestedTools,
  blockingCompaction = false,
  trailingProcessGroup = null,
  activeBot,
  allBots,
  showThinking,
  showTools,
  hideHeader = false,
  onSelectBot,
}: LiveBubbleProps) {
  const { t } = useI18n();
  useToolLabelsVersion();
  if (!running || blockingCompaction) return null;
  if (waitingForUser) return <div role="status" className="pl-11 text-sm text-[var(--text-muted)]">{t('chat.live.waitingForUser')}</div>;

  const { mainContent, reasoningText } = parseMessageContent(partial, partialThinking);
  const hasMainContent = mainContent.trim().length > 0;
  const unifiedGroup = mergeLiveProcessGroup({
    trailingGroup: trailingProcessGroup,
    liveThinking: reasoningText,
    liveTools: tools,
    liveNestedTools: nestedTools,
    showThinking,
    showTools,
    hasMainContent,
  });
  const showReplyStream = hasMainContent || !unifiedGroup;
  const hideReplyHeader = hideHeader || Boolean(unifiedGroup);

  return (
    <div
      className="space-y-2"
      data-live-bubble=""
      data-turn-continuation={hideHeader ? 'true' : undefined}
    >
      {unifiedGroup && (
        <ProcessStepGroup
          key="live-process-group"
          group={unifiedGroup}
          showThinking={showThinking}
          showTools={showTools}
          turnHeader={!hideHeader ? { activeBot, streaming: true } : undefined}
        />
      )}

      {showReplyStream && (
        <div data-assistant-row="" data-turn-continuation={hideReplyHeader ? 'true' : undefined} className={hideReplyHeader ? 'flex items-start py-0.5 pl-11' : 'flex items-start py-1 gap-3'}>
          {!hideReplyHeader && (
            <div data-assistant-avatar="" className="mt-0.5 select-none shrink-0">
              <BotAvatarIcon
                avatar={activeBot?.avatar}
                name={activeBot?.name || 'Bot'}
                size="md"
                status={waitingForUser ? 'waiting' : 'running'}
              />
            </div>
          )}

          <div data-assistant-body="" className="flex-1 min-w-0 max-w-[760px] space-y-1">
            {!hideReplyHeader && (
              <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)] select-none">
                <span className="font-semibold text-[var(--text-primary)]">
                  {activeBot?.name || t('chat.live.agentFallback')}
                </span>
                <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--accent-brand)]">
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-brand)] animate-pulse" />
                  <span>{t('chat.live.processing')}</span>
                </span>
              </div>
            )}

            {statusHint && !hasMainContent && (
              <div role="status" className="text-[13px] text-[var(--text-muted)]">
                {statusHint}
              </div>
            )}

            {/* Editorial borderless streaming stream */}
            <div className="w-full min-w-0 text-[14.5px] leading-[1.65] text-[var(--text-primary)]">
              <MessageRenderer
                content={mainContent}
                isStreaming={true}
                allBots={allBots}
                onSelectBot={onSelectBot}
                showThinking={false}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

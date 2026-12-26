import React from 'react';
import { BotConfig } from '../../../types';
import {
  buildHandoffTimelineView,
  type HandoffTimelineView,
  type TimelineRow,
} from '../../../lib/taskExecutionView';
import { ProcessStepGroup } from '../ProcessStepGroup';
import { HandoffTraceItem } from './HandoffTraceItem';
import { formatTime, resolveExecutorDisplayBot } from './handoffDescribe';
import type { OpenAttachmentLightbox, OpenLightboxImage } from '../useAttachmentLightbox';
import { useToolLabelsVersion } from '../../../plugins';

/**
 * 执行控制台的**完整会话时间线**：按会话自己的顺序画每一行 —— 上一轮（复用分身会话时的更早一轮）的委派方消息与
 * 执行输出、本轮的 Spec、本轮的工具调用与产出、本轮的人工/上级插话，全部按时间穿插；只有本轮的 Spec 带「本轮开始」标记。
 */
export interface HandoffTimelineProps {
  rows: TimelineRow[];
  showThinking: boolean;
  showTools: boolean;
  subagent?: boolean;
  executorBot?: BotConfig | null;
  executorName: string;
  /** 委派方显示名：上级 Bot 的名字。 */
  delegatorName?: string;
  /** 可选由父弹窗预计算（需要提取 `trailingProcessGroup` 交给 `LiveBubble` 时使用）。 */
  timelineView?: HandoffTimelineView;
  allBots: BotConfig[];
  onOpenBot?: (botId: string) => void;
  /** 弹窗自己的灯箱：图片附件与正文图片都从这里放大（弹窗拿不到 `ChatArea` 的灯箱状态）。 */
  onOpenLightbox?: OpenAttachmentLightbox;
  onOpenImage?: OpenLightboxImage;
}

export const HandoffTimeline: React.FC<HandoffTimelineProps> = ({
  rows,
  showThinking,
  showTools,
  subagent = false,
  executorBot,
  executorName,
  delegatorName,
  timelineView,
  allBots,
  onOpenBot,
  onOpenLightbox,
  onOpenImage,
}) => {
  // Rebuild the timeline view when a late-loaded plugin registers tool labels.
  useToolLabelsVersion();
  const view =
    timelineView ?? buildHandoffTimelineView(rows, { showThinking, showTools });
  const headerBot = resolveExecutorDisplayBot(executorBot, executorName, subagent);

  // 片段而不是包一层 div：外层滚动容器用 `space-y-4` 排版，多包一层会把行距吞掉。
  return (
    <>
      {rows.map((row, index) => {
        if (view.hidden.has(index)) return null;
        if (view.trailingAnchorIndex === index) return null;
        const itemState = view.items[index];
        const processGroup = itemState?.processGroup;
        if (processGroup) {
          const ts = row.entry.ts;
          return (
            <div
              key={processGroup.id}
              data-turn-continuation={!itemState?.showTurnHeader ? 'true' : undefined}
              className="min-w-0"
            >
              <ProcessStepGroup
                group={processGroup}
                turnHeader={
                  itemState?.showTurnHeader
                    ? {
                        activeBot: headerBot,
                        timestamp: ts,
                        timestampLabel: ts > 0 ? formatTime(ts) : undefined,
                      }
                    : undefined
                }
              />
            </div>
          );
        }
        return (
          <HandoffTraceItem
            key={row.entry.id || `entry-${index}`}
            entry={row.entry}
            roundStart={row.roundStart}
            delegatorName={delegatorName}
            showThinking={showThinking && !itemState?.thinkingFolded}
            hideHeader={itemState?.hideHeader}
            subagent={subagent}
            executorBot={executorBot}
            executorName={executorName}
            allBots={allBots}
            onOpenBot={onOpenBot}
            onOpenLightbox={onOpenLightbox}
            onOpenImage={onOpenImage}
          />
        );
      })}
    </>
  );
};

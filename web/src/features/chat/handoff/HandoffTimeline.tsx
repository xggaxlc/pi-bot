import React from 'react';
import { BotConfig } from '../../../types';
import { buildFoldedProcessLayout } from '../../../lib/processGroup';
import type { TimelineRow } from '../../../lib/taskExecutionView';
import { ProcessStepGroup } from '../ProcessStepGroup';
import { HandoffTraceItem } from './HandoffTraceItem';

/**
 * 执行控制台的**完整会话时间线**：按会话自己的顺序画每一行 —— 上一轮（复用分身会话时的更早一轮）的委派方消息与
 * 执行输出、本轮的 Spec、本轮的工具调用与产出、本轮的纠偏，全部按时间穿插；只有本轮的 Spec 带「本轮开始」标记。
 *
 * 这里是「行 → 组件」的唯一映射，弹窗只负责往容器里摆它（外加窗口外 opener 与空态）。抽出来的另一个理由很实在：
 * 弹窗本体要 Radix Portal + 轮询才渲染得出来，而时间线的**顺序**必须能脱离这些做静态断言
 * （`test/web-handoff-timeline.test.ts` 就是对着这个组件数 DOM 的先后）。
 *
 * 纯思考 / 普通工具调用仍按主聊天框的规则合并成过程组（`buildFoldedProcessLayout`）：显示设置
 * （`ui.showTools` / `ui.showThinking`）的过滤已经在 `selectExecutionTimeline` 里按 `isTraceEntry` 做过一遍，
 * 这里只做分组与折叠，不再二次裁剪。
 */
export interface HandoffTimelineProps {
  rows: TimelineRow[];
  showThinking: boolean;
  showTools: boolean;
  executorBot?: BotConfig | null;
  executorName: string;
  /** 委派方显示名：上级 Bot 的名字，人自己发的时候叫「你」。 */
  delegatorName?: string;
  allBots: BotConfig[];
  onOpenBot?: (botId: string) => void;
}

export const HandoffTimeline: React.FC<HandoffTimelineProps> = ({
  rows,
  showThinking,
  showTools,
  executorBot,
  executorName,
  delegatorName,
  allBots,
  onOpenBot,
}) => {
  const layout = buildFoldedProcessLayout(
    rows.map((row) => row.entry),
    { showThinking, showTools },
  );

  // 片段而不是包一层 div：外层滚动容器用 `space-y-4` 排版，多包一层会把行距吞掉。
  return (
    <>
      {rows.map((row, index) => {
        if (layout.hidden.has(index)) return null;
        const processGroup = layout.anchors.get(index);
        if (processGroup) {
          return (
            <div key={processGroup.id} className="min-w-0">
              <ProcessStepGroup group={processGroup} flush />
            </div>
          );
        }
        return (
          <HandoffTraceItem
            key={row.entry.id || `entry-${index}`}
            entry={row.entry}
            roundStart={row.roundStart}
            delegatorName={delegatorName}
            showThinking={showThinking && !layout.thinkingFolded.has(index)}
            executorBot={executorBot}
            executorName={executorName}
            allBots={allBots}
            onOpenBot={onOpenBot}
          />
        );
      })}
    </>
  );
};

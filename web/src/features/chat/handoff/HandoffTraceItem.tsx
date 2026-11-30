import React from 'react';
import { AlertCircle, Send } from 'lucide-react';
import { BotConfig, ThreadEntry } from '../../../types';
import { BotAvatarIcon } from '../../../components/BotAvatarIcon';
import { MessageRenderer } from '../MessageRenderer';
import { AttachmentList } from '../AttachmentList';
import { ToolExecutionCard } from '../ToolExecutionCard';
import {
  describeMessageBody,
  describeTraceKind,
  type OptimisticInstruction,
} from '../../../lib/taskExecutionView';
import { formatTime } from './handoffDescribe';

/**
 * 轨迹里的一条「阶段输出 / 反馈消息 / 投递文件」气泡（`describeTraceKind === 'message'` 那一条分支）。
 *
 * 抽成独立组件有两个理由：弹窗本体要 Radix Portal + 1.5s 轮询才渲染得出来（`test/web-lazy-modals.test.ts`），
 * 而气泡的**渲染条件**完全能脱离这些做静态断言；这条分支的 bug 也正是「两个条件各管一半」——
 * `hasThinking` 决定「要不要画气泡」，正文却只在 `hasText` 时才交给 `MessageRenderer`，于是「只有 thinking、
 * 正文为空」的回合（模型的 thinking block 落了库、正文为空）在 `ui.showThinking` 打开时画出一个有头像、
 * 有边框、里面空无一物的圆角气泡。现在只有一个判据 `describeMessageBody`（与 `isTraceEntry` 同源），
 * 有内容就一定交给渲染器；thinking-only 回合的渲染出口是渲染器自己的思考折叠卡片。
 */
export interface HandoffTraceMessageProps {
  entry: ThreadEntry;
  /** `ui.showThinking`：关掉时 thinking-only 回合整条不画（`isTraceEntry` 已经不把它放进轨迹）。 */
  showThinking?: boolean;
  executorBot?: BotConfig | null;
  executorName: string;
  allBots: BotConfig[];
  onOpenBot?: (botId: string) => void;
}

export const HandoffTraceMessage: React.FC<HandoffTraceMessageProps> = ({
  entry,
  showThinking = true,
  executorBot,
  executorName,
  allBots,
  onOpenBot,
}) => {
  const body = describeMessageBody(entry, { showThinking });
  const attachments = entry.attachments ?? [];
  const hasAttachments = attachments.length > 0;
  // 没正文、没附件、也没错误：不画气泡（空框就是这条 bug 的样子）。
  if (!body.renderer && !body.error && !hasAttachments) return null;

  return (
    <div className="space-y-1.5 min-w-0">
      <div className="flex items-center gap-2 select-none min-w-0">
        <BotAvatarIcon avatar={executorBot?.avatar} name={executorName} size="xs" />
        <span className="text-[11.5px] font-medium text-[var(--text-secondary)] truncate">
          {entry.role === 'bot-file' ? '投递文件' : entry.role === 'assistant' ? '执行阶段产出' : '反馈消息'}
        </span>
        <span className="ml-auto text-[10px] text-[var(--text-muted)] shrink-0">{formatTime(entry.ts)}</span>
      </div>
      <div
        data-handoff-bubble={entry.role}
        className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3.5 shadow-xs text-xs text-[var(--text-primary)] leading-relaxed min-w-0 break-words overflow-hidden space-y-2"
      >
        {hasAttachments && (
          <AttachmentList
            attachments={attachments}
            variant={entry.role === 'bot-file' ? 'bot' : 'default'}
            entryId={entry.id}
            conversationId={entry.conversationId}
            deletable={entry.role === 'bot-file'}
          />
        )}
        {body.error && (
          <div className="flex items-start gap-1.5 text-rose-700 dark:text-rose-300 min-w-0 break-words [overflow-wrap:anywhere]">
            <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span className="min-w-0">{body.error}</span>
          </div>
        )}
        {body.renderer && (
          <MessageRenderer
            content={body.content}
            thinking={body.thinking}
            thinkingChars={body.thinkingChars}
            thinkingEntryId={entry.id}
            thinkingConversationId={entry.conversationId}
            allBots={allBots}
            showThinking={showThinking}
            onSelectBot={onOpenBot}
          />
        )}
      </div>
    </div>
  );
};

interface HandoffTraceItemProps {
  entry: ThreadEntry;
  showThinking: boolean;
  executorBot?: BotConfig | null;
  executorName: string;
  allBots: BotConfig[];
  onOpenBot?: (botId: string) => void;
}

/** 渲染单条执行轨迹项（工具调用 / 中途追加指示 / 阶段输出消息）。 */
export const HandoffTraceItem: React.FC<HandoffTraceItemProps> = ({
  entry,
  showThinking,
  executorBot,
  executorName,
  allBots,
  onOpenBot,
}) => {
  const traceKind = describeTraceKind(entry);

  // A. 工具调用步骤折叠轨迹
  if (traceKind === 'tool') {
    return (
      <div className="space-y-1 min-w-0">
        <ToolExecutionCard
          toolName={entry.toolName}
          text={entry.text}
          textChars={entry.textChars}
          toolArgs={entry.toolArgs}
          toolArgsChars={entry.toolArgsChars}
          toolArgsTruncated={entry.toolArgsTruncated}
          durationMs={entry.durationMs}
          entryId={entry.id}
          conversationId={entry.conversationId}
          status={entry.failed ? 'error' : 'success'}
        />
      </div>
    );
  }

  // B. 中途追加的指示历史（首条指令已在 Spec 卡片，这里只剩第 2 条及之后的 request / 用户纠偏）
  if (traceKind === 'addendum') {
    const addendumText = entry.text?.trim() ? entry.text : '';
    const addendumAttachments = entry.attachments ?? [];
    // 同族问题的另一半：`isTraceEntry` 也放「只有附件」的指示进来（用户只发一张图纠偏是合法的），
    // 卡片正文却只画 `entry.text` —— 图被吞掉，只剩一个空琥珀框。附件也在这里画出来。
    if (!addendumText && addendumAttachments.length === 0) return null;
    return (
      <div className="rounded-[var(--radius-md)] border border-amber-500/25 bg-amber-500/10 p-3 text-xs text-amber-950 dark:text-amber-200 space-y-1 shadow-xs min-w-0 break-words">
        <div className="flex items-center justify-between font-semibold text-[11px] text-amber-800 dark:text-amber-300 select-none min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <Send className="w-3 h-3 text-amber-600 dark:text-amber-400 shrink-0" />
            <span className="truncate">中途追加 / 纠偏指示</span>
          </div>
          <span className="text-[10px] text-amber-700/80 dark:text-amber-400/80 font-normal shrink-0">
            {formatTime(entry.ts)}
          </span>
        </div>
        {addendumText ? (
          <div className="whitespace-pre-wrap break-words min-w-0 leading-relaxed text-amber-900 dark:text-amber-100 pt-0.5">
            {addendumText}
          </div>
        ) : null}
        {addendumAttachments.length > 0 && (
          <AttachmentList
            attachments={addendumAttachments}
            align="start"
            entryId={entry.id}
            conversationId={entry.conversationId}
          />
        )}
      </div>
    );
  }

  // C. 阶段输出与深度思考 (Assistant)：正文与「要不要画气泡」是同一个判据，见组件注释。
  return (
    <HandoffTraceMessage
      entry={entry}
      showThinking={showThinking}
      executorBot={executorBot}
      executorName={executorName}
      allBots={allBots}
      onOpenBot={onOpenBot}
    />
  );
};

/** 本地乐观展示已发送的追加指示 */
export const HandoffOptimisticItem: React.FC<{ item: OptimisticInstruction }> = ({ item }) => (
  <div className="rounded-[var(--radius-md)] border border-amber-500/25 bg-amber-500/10 p-3 text-xs text-amber-950 dark:text-amber-200 space-y-1 shadow-xs animate-in fade-in min-w-0 break-words">
    <div className="flex items-center justify-between font-semibold text-[11px] text-amber-800 dark:text-amber-300 select-none min-w-0">
      <div className="flex items-center gap-1.5 min-w-0">
        <Send className="w-3 h-3 text-amber-600 dark:text-amber-400 shrink-0" />
        <span className="truncate">中途追加指示 (已投递)</span>
      </div>
      <span className="text-[10px] text-amber-700/80 dark:text-amber-400/80 font-normal shrink-0">
        {formatTime(item.ts)}
      </span>
    </div>
    <div className="whitespace-pre-wrap break-words min-w-0 leading-relaxed text-amber-900 dark:text-amber-100 pt-0.5">
      {item.text}
    </div>
  </div>
);

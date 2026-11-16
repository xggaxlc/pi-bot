import React, { useEffect, useState } from 'react';
import { CheckCircle2, ChevronDown, Circle, ListTodo, Loader2 } from 'lucide-react';
import { cn } from '../../../lib/utils';
import type { TodoItemStatus, TodoItemView } from '../../../types';

export interface TodoPanelProps {
  todos: TodoItemView[];
  className?: string;
  defaultExpanded?: boolean;
  conversationId?: string | null;
}

const STATUS_LABELS: Record<TodoItemStatus, string> = {
  pending: '待办',
  in_progress: '进行中',
  completed: '已完成',
};

export const TodoPanel: React.FC<TodoPanelProps> = ({
  todos,
  className,
  defaultExpanded = false,
  conversationId,
}) => {
  const [expanded, setExpanded] = useState(defaultExpanded);

  useEffect(() => {
    setExpanded(defaultExpanded);
  }, [conversationId, defaultExpanded]);

  if (!todos || todos.length === 0) return null;

  const total = todos.length;
  const completedCount = todos.filter((t) => t.status === 'completed').length;
  const inProgressItem = todos.find((t) => t.status === 'in_progress');
  const percent = total > 0 ? Math.round((completedCount / total) * 100) : 0;
  const isAllCompleted = completedCount === total && total > 0;

  const headerSummaryText = inProgressItem
    ? `正在做：${inProgressItem.text}`
    : isAllCompleted
      ? '全部待办已完成'
      : `下一项：${todos.find((t) => t.status === 'pending')?.text ?? ''}`;

  return (
    <div
      data-todo-panel=""
      className={cn(
        'rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/90 backdrop-blur-xs px-3 py-2 shadow-xs transition-colors',
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div
          role="button"
          tabIndex={0}
          onClick={() => setExpanded((prev) => !prev)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setExpanded((prev) => !prev);
            }
          }}
          className="flex items-center gap-2 min-w-0 flex-1 cursor-pointer select-none"
        >
          <div className="flex items-center gap-1.5 shrink-0">
            <ListTodo className="w-4 h-4 text-[var(--accent-brand)] shrink-0" />
            <span
              data-todo-progress-text=""
              className="text-[11.5px] font-semibold text-[var(--text-secondary)] whitespace-nowrap"
            >
              待办 {completedCount}/{total}
            </span>
          </div>

          <div
            className="hidden sm:block w-16 h-1.5 bg-[var(--bg-surface-2)] rounded-full overflow-hidden shrink-0"
            role="progressbar"
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}
            title={`完成进度 ${percent}%`}
          >
            <div
              className="h-full bg-emerald-500 rounded-full transition-all duration-300"
              style={{ width: `${percent}%` }}
            />
          </div>

          <span className="text-[var(--border-strong)] shrink-0 text-xs hidden sm:inline">·</span>

          <div className="flex items-center gap-1 min-w-0 flex-1">
            {inProgressItem ? (
              <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse shrink-0" />
            ) : isAllCompleted ? (
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
            ) : null}
            <span
              data-todo-summary=""
              className={cn(
                'text-[12px] truncate',
                inProgressItem
                  ? 'font-medium text-[var(--text-primary)]'
                  : isAllCompleted
                    ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                    : 'text-[var(--text-secondary)]',
              )}
              title={headerSummaryText}
            >
              {headerSummaryText}
            </span>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          data-todo-toggle=""
          aria-expanded={expanded}
          aria-label={expanded ? '收起待办清单' : '展开待办清单'}
          className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] px-2 py-0.5 rounded-[var(--radius-xs)] transition-colors cursor-pointer shrink-0 whitespace-nowrap"
        >
          <span>{expanded ? '收起' : '查看清单'}</span>
          <ChevronDown
            className={cn('w-3.5 h-3.5 transition-transform duration-200', expanded && 'rotate-180')}
          />
        </button>
      </div>

      {expanded ? (
        <div
          data-todo-list=""
          className="mt-2 pt-2 border-t border-[var(--border-subtle)] max-h-56 overflow-y-auto space-y-1.5 px-0.5"
        >
          {todos.map((item, index) => {
            const isCompleted = item.status === 'completed';
            const isInProgress = item.status === 'in_progress';
            return (
              <div
                key={item.id || `t${index + 1}`}
                data-todo-item={item.id}
                data-todo-status={item.status}
                className={cn(
                  'flex items-start gap-2 py-1 px-1.5 rounded-[var(--radius-sm)] text-[12px] transition-colors',
                  isInProgress ? 'bg-[var(--bg-surface-2)]/70' : 'hover:bg-[var(--bg-surface-2)]/40',
                )}
              >
                <div className="shrink-0 mt-0.5">
                  {isCompleted ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                  ) : isInProgress ? (
                    <Loader2 className="w-4 h-4 text-amber-500 animate-spin" />
                  ) : (
                    <Circle className="w-4 h-4 text-[var(--text-muted)]" />
                  )}
                </div>

                <span
                  className={cn(
                    'flex-1 min-w-0 break-words leading-snug',
                    isCompleted
                      ? 'text-[var(--text-muted)] line-through'
                      : isInProgress
                        ? 'text-[var(--text-primary)] font-medium'
                        : 'text-[var(--text-secondary)]',
                  )}
                >
                  {item.text}
                </span>

                <span
                  className={cn(
                    'text-[10px] px-1.5 py-0.5 rounded shrink-0 font-medium',
                    isCompleted
                      ? 'text-emerald-600 dark:text-emerald-400 bg-emerald-500/10'
                      : isInProgress
                        ? 'text-amber-600 dark:text-amber-400 bg-amber-500/10 animate-pulse'
                        : 'text-[var(--text-muted)] bg-[var(--bg-surface-2)]',
                  )}
                >
                  {STATUS_LABELS[item.status]}
                </span>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
};

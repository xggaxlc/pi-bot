import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, ChevronDown, Circle, ListTodo, Loader2, Trash2, X } from 'lucide-react';
import { cn } from '../../../lib/utils';
import { SmoothCollapse } from '../../../ui/SmoothCollapse';
import type { TodoMutationAction } from '../../../lib/api';
import type { TodoItemStatus, TodoItemView } from '../../../types';
import { useI18n } from '../../../lib/i18n';

export interface TodoPanelProps {
  todos: TodoItemView[];
  className?: string;
  defaultExpanded?: boolean;
  onUpdateTodos?: (action: TodoMutationAction, id?: string) => Promise<void>;
}

const STATUS_LABEL_KEYS: Record<TodoItemStatus, 'chat.todo.status.pending' | 'chat.todo.status.inProgress' | 'chat.todo.status.completed'> = {
  pending: 'chat.todo.status.pending',
  in_progress: 'chat.todo.status.inProgress',
  completed: 'chat.todo.status.completed',
};

export const TodoPanel: React.FC<TodoPanelProps> = ({
  todos,
  className,
  defaultExpanded = false,
  onUpdateTodos,
}) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setError(null);
  }, [todos]);

  if (!todos || todos.length === 0) return null;

  const total = todos.length;
  const completedCount = todos.filter((t) => t.status === 'completed').length;
  const inProgressItem = todos.find((t) => t.status === 'in_progress');
  const percent = total > 0 ? Math.round((completedCount / total) * 100) : 0;
  const isAllCompleted = completedCount === total && total > 0;
  const busy = pendingKey !== null;

  const headerSummaryText = inProgressItem
    ? t('chat.todo.activePrefix', { content: inProgressItem.text })
    : isAllCompleted
      ? t('chat.todo.allDone')
      : t('chat.todo.nextPrefix', { content: todos.find((todo) => todo.status === 'pending')?.text ?? '' });

  const runAction = async (key: string, fn: () => Promise<void>) => {
    if (busy) return;
    setPendingKey(key);
    setError(null);
    try {
      await fn();
    } catch (err: unknown) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : t('chat.todo.updateFailed'));
      }
    } finally {
      if (mountedRef.current) {
        setPendingKey(null);
      }
    }
  };

  return (
    <div
      data-todo-panel=""
      className={cn(
        'rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] backdrop-blur-sm px-3 py-2 shadow-xs transition-colors',
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 min-w-0">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          data-todo-toggle=""
          aria-expanded={expanded}
          aria-label={expanded ? t('chat.todo.collapseAria') : t('chat.todo.expandAria')}
          className="flex items-center justify-between gap-2 min-w-0 flex-1 text-left cursor-pointer select-none rounded-[var(--radius-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)]"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <div className="flex items-center gap-1.5 shrink-0">
              <ListTodo className="w-4 h-4 text-[var(--accent-brand)] shrink-0" />
              <span
                data-todo-progress-text=""
                className="text-[11.5px] font-semibold text-[var(--text-secondary)] whitespace-nowrap"
              >
                {t('chat.todo.title')} {completedCount}/{total}
              </span>
            </div>

            <div
              className="hidden sm:block w-16 h-1.5 bg-[var(--bg-surface-2)] rounded-full overflow-hidden shrink-0"
              role="progressbar"
              aria-valuenow={percent}
              aria-valuemin={0}
              aria-valuemax={100}
              title={t('chat.todo.progressAria', { pct: percent })}
            >
              <div
                className="h-full bg-[var(--accent-brand)] rounded-full transition-all duration-300"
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

          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] px-2 py-1 rounded-[var(--radius-xs)] transition-colors shrink-0 whitespace-nowrap">
            <span>{expanded ? t('chat.row.collapse') : t('chat.todo.viewList')}</span>
            <ChevronDown
              className={cn('w-3.5 h-3.5 transition-transform duration-200', expanded && 'rotate-180')}
            />
          </span>
        </button>

        {onUpdateTodos ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void runAction('clear', () => onUpdateTodos('clear'))}
            data-todo-clear=""
            aria-label={t('chat.todo.clearTitle')}
            title={t('chat.todo.clearAria')}
            className={cn(
              'inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-[var(--radius-xs)] transition-colors cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed',
              isAllCompleted
                ? 'text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/10 font-medium'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
            )}
          >
            <Trash2 className="w-3 h-3" />
            <span>{t('chat.todo.clearBtn')}</span>
          </button>
        ) : null}
      </div>

      {error ? (
        <div role="alert" className="mt-1.5 text-[11px] text-rose-500">
          {error}
        </div>
      ) : null}

      <SmoothCollapse open={expanded}>
        <div
          data-todo-list=""
          className="mt-2 pt-2 border-t border-[var(--border-subtle)] max-h-56 overflow-y-auto space-y-1.5 px-0.5"
        >
          {todos.map((item, index) => {
            const isCompleted = item.status === 'completed';
            const isInProgress = item.status === 'in_progress';
            const icon = isCompleted ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-500" />
            ) : isInProgress ? (
              <Loader2 className="w-4 h-4 text-amber-500 animate-spin" />
            ) : (
              <Circle className="w-4 h-4 text-[var(--text-muted)]" />
            );
            return (
              <div
                key={item.id || `t${index + 1}`}
                data-todo-item={item.id}
                data-todo-status={item.status}
                className={cn(
                  'group flex items-start gap-2 py-1 px-1.5 rounded-[var(--radius-sm)] text-[12px] transition-colors',
                  isInProgress ? 'bg-[color-mix(in_srgb,var(--bg-surface-2)_70%,transparent)]' : 'hover:bg-[color-mix(in_srgb,var(--bg-surface-2)_40%,transparent)]',
                )}
              >
                {onUpdateTodos ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void runAction(`toggle:${item.id}`, () => onUpdateTodos('toggle', item.id))}
                    data-todo-item-toggle={item.id}
                    aria-label={isCompleted ? t('chat.todo.markTodoTitle', { content: item.text }) : t('chat.todo.markDoneTitle', { content: item.text })}
                    title={isCompleted ? t('chat.todo.markTodoAria') : t('chat.todo.markDoneAria')}
                    className="w-7 h-7 flex items-center justify-center shrink-0 -ml-1.5 -my-1 rounded-full hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {icon}
                  </button>
                ) : (
                  <div className="shrink-0 mt-0.5">{icon}</div>
                )}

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
                  {t(STATUS_LABEL_KEYS[item.status])}
                </span>

                {onUpdateTodos ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void runAction(`remove:${item.id}`, () => onUpdateTodos('remove', item.id))}
                    data-todo-item-remove={item.id}
                    aria-label={t('chat.todo.deleteNamed', { content: item.text })}
                    title={t('chat.todo.deleteAria')}
                    className="shrink-0 -mr-1.5 -my-1 p-1.5 rounded text-[var(--text-muted)] hover:text-rose-500 hover:bg-rose-500/10 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                ) : null}
              </div>
            );
          })}

          {onUpdateTodos && completedCount > 0 && !isAllCompleted ? (
            <div className="pt-1 flex justify-end">
              <button
                type="button"
                disabled={busy}
                onClick={() => void runAction('clear_completed', () => onUpdateTodos('clear_completed'))}
                data-todo-clear-completed=""
                aria-label={t('chat.todo.clearDoneTitle')}
                className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] px-2 py-0.5 rounded-[var(--radius-xs)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {t('chat.todo.clearDoneBtn', { count: completedCount })}
              </button>
            </div>
          ) : null}
        </div>
      </SmoothCollapse>
    </div>
  );
};

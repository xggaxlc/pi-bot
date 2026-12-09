import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { BookOpen, Brain, RefreshCw, User, X } from 'lucide-react';
import type { MemoryScope } from '../../../lib/api';
import { useI18n } from '../../../lib/i18n';
import { SegmentedControl } from '../../../ui/SegmentedControl';
import { cn } from './memoryHelpers';

interface MemoryModalHeaderProps {
  botName: string;
  scope: MemoryScope;
  loading: boolean;
  onScopeChange: (scope: MemoryScope) => void;
  onRefresh: () => void;
}

export const MemoryModalHeader: React.FC<MemoryModalHeaderProps> = ({
  botName,
  scope,
  loading,
  onScopeChange,
  onRefresh,
}) => {
  const { t } = useI18n();
  return (
  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 sm:gap-3 px-3.5 sm:px-5 py-3 sm:py-3.5 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] shrink-0">
    {/* Row 1 on mobile: Icon + Title + Mobile Close; Left block on desktop */}
    <div className="flex items-center justify-between sm:justify-start gap-2.5 min-w-0">
      <div className="flex items-center gap-2 sm:gap-2.5 min-w-0 flex-1">
        <div className="size-7 sm:size-8 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] border border-[var(--border-subtle)] flex items-center justify-center shrink-0">
          <Brain className="size-3.5 sm:size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)] truncate">
            {t('dialogs.memory.headerTitle', { name: botName })}
          </Dialog.Title>
          <Dialog.Description className="hidden sm:block text-[11px] text-[var(--text-secondary)] truncate mt-0.5">
            {t('dialogs.memory.headerDesc')}
          </Dialog.Description>
        </div>
      </div>

      {/* Mobile-only Close button in Row 1 */}
      <Dialog.Close asChild>
        <button
          type="button"
          aria-label={t('common.close')}
          className="sm:hidden size-7 rounded-[var(--radius-sm)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer shrink-0"
        >
          <X className="size-4" />
        </button>
      </Dialog.Close>
    </div>

    {/* Row 2 on mobile: Scope switcher + Refresh; Right block on desktop: Scope + Refresh + Close */}
    <div className="flex items-center justify-between sm:justify-end gap-1.5 shrink-0">
      <SegmentedControl<MemoryScope>
        value={scope}
        onChange={onScopeChange}
        size="xs"
        aria-label={t('dialogs.memory.scopeAria')}
        options={[
          { value: 'bot', label: t('dialogs.memory.scopeBotTab'), icon: <BookOpen className="size-3" /> },
          { value: 'user', label: t('dialogs.memory.scopeUserTab'), icon: <User className="size-3" /> },
        ]}
      />

      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-label={t('dialogs.memory.refreshAria')}
          onClick={onRefresh}
          className="size-7 rounded-[var(--radius-sm)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
        >
          <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
        </button>
        {/* Desktop-only Close button */}
        <Dialog.Close asChild>
          <button
            type="button"
            aria-label={t('common.close')}
            className="hidden sm:flex size-7 rounded-[var(--radius-sm)] items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
          >
            <X className="size-4" />
          </button>
        </Dialog.Close>
      </div>
    </div>
  </div>
  );
};

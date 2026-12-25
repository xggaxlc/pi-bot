import React from 'react';
import { Brain } from 'lucide-react';
import { useI18n } from '../../lib/i18n';
import type { BotConfig } from '../../types';
import { Button } from '../../ui/Button';

interface PersonaMemoryTabProps {
  active: boolean;
  bot: BotConfig | null;
  soul: string;
  onSoulChange: (soul: string) => void;
  soulDisabled?: boolean;
  detailLoadFailed?: boolean;
  memoryUsed: number;
  memoryLimit: number;
  openingMemory: boolean;
  setOpeningMemory: (opening: boolean) => void;
  onOpenMemory?: (bot: BotConfig) => Promise<void> | void;
  onError: (msg: string) => void;
}

export const PersonaMemoryTab: React.FC<PersonaMemoryTabProps> = ({
  active,
  bot,
  soul,
  onSoulChange,
  soulDisabled = false,
  detailLoadFailed = false,
  memoryUsed,
  memoryLimit,
  openingMemory,
  setOpeningMemory,
  onOpenMemory,
  onError,
}) => {
  const { t } = useI18n();
  return (
  <div
    role="tabpanel"
    id="edit-bot-panel-persona"
    aria-labelledby="edit-bot-tab-persona"
    hidden={!active}
    className={active ? 'space-y-4' : 'hidden'}
  >
    <div>
      <label htmlFor="edit-bot-soul" className="block font-medium text-[var(--text-primary)] mb-1">
        {t('dialogs.botEditor.soulLabel')}
      </label>
      <textarea
        id="edit-bot-soul"
        name="soul"
        value={soul}
        onChange={(e) => onSoulChange(e.target.value)}
        disabled={soulDisabled}
        aria-describedby={detailLoadFailed ? 'edit-bot-soul-load-error' : undefined}
        rows={7}
        className="box-border w-full p-3 pb-5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] leading-relaxed outline-none min-h-[10rem] h-48 sm:h-56 resize-y focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] transition-colors disabled:cursor-not-allowed disabled:bg-[var(--bg-surface-2)] disabled:text-[var(--text-muted)] disabled:opacity-75"
      />
      {detailLoadFailed && (
        <p id="edit-bot-soul-load-error" role="status" className="mt-1.5 text-[11px] text-amber-600 dark:text-amber-400 leading-snug">
          {t('dialogs.botEditor.detailLoadFailed')}
        </p>
      )}
    </div>

    <div
      id="edit-bot-memory-summary"
      className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_60%,transparent)] p-3.5 space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-6 h-6 rounded-[var(--radius-sm)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--text-secondary)] shrink-0">
            <Brain className="w-3.5 h-3.5" />
          </span>
          <div className="min-w-0">
            <div className="font-medium text-[var(--text-primary)]">{t('dialogs.botEditor.memorySummary')}</div>
            <div className="text-[11px] text-[var(--text-muted)] font-mono tabular-nums">
              {memoryLimit > 0
                ? t('dialogs.botEditor.memoryCharsLimit', { used: memoryUsed, limit: memoryLimit })
                : t('dialogs.botEditor.memoryChars', { used: memoryUsed })}
            </div>
          </div>
        </div>
        {onOpenMemory && bot && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            loading={openingMemory}
            onClick={async () => {
              if (openingMemory) return;
              setOpeningMemory(true);
              try {
                await onOpenMemory(bot);
              } catch (err) {
                onError(err instanceof Error ? err.message : t('dialogs.botEditor.openMemoryFailed'));
              } finally {
                setOpeningMemory(false);
              }
            }}
          >
            <span>{t('dialogs.botEditor.openMemory')}</span>
          </Button>
        )}
      </div>

      {memoryLimit > 0 && (
        <div className="h-1.5 w-full rounded-full bg-[var(--bg-surface)] overflow-hidden">
          <div
            className={`h-full rounded-full transition-all ${
              Math.round((memoryUsed / Math.max(1, memoryLimit)) * 100) >= 80
                ? 'bg-amber-500'
                : 'bg-[var(--accent-brand)]'
            }`}
            style={{
              width: `${Math.max(
                Math.min(100, Math.round((memoryUsed / Math.max(1, memoryLimit)) * 100)),
                memoryUsed > 0 ? 2 : 0,
              )}%`,
            }}
          />
        </div>
      )}

      <p id="edit-bot-memory-hint" className="text-[11px] text-[var(--text-muted)] leading-relaxed">
        {t('dialogs.botEditor.memoryHintBase')}
        {onOpenMemory
          ? t('dialogs.botEditor.memoryHintOpen')
          : t('dialogs.botEditor.memoryHintPanel')}
      </p>
    </div>
  </div>
  );
};

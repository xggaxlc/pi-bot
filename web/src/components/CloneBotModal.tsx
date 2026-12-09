import React, { useState, useEffect } from 'react';
import { Copy } from 'lucide-react';
import { BotConfig } from '../types';
import { DialogShell } from '../ui/DialogShell';
import { useI18n } from '../lib/i18n';
import { Button } from '../ui/Button';

interface CloneBotModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bot: BotConfig | null;
  onClone: (botId: string, name: string) => Promise<void>;
}

export const CloneBotModal: React.FC<CloneBotModalProps> = ({
  open,
  onOpenChange,
  bot,
  onClone,
}) => {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (bot) {
      setName(t('dialogs.clone.copySuffix', { name: bot.name }));
    }
  }, [bot]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bot || !name.trim() || loading) return;

    setLoading(true);
    try {
      await onClone(bot.id, name.trim());
      onOpenChange(false);
    } finally {
      setLoading(false);
    }
  };

  if (!bot) return null;

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClassName="max-w-[380px]"
      contentClassName="max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:right-0 max-sm:translate-x-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-t-[var(--radius-xl)] max-sm:rounded-b-none max-sm:animate-sheet-bottom"
      title={
        <span className="flex items-center gap-2">
          <Copy className="w-4 h-4 text-[var(--accent-brand)]" />
          <span>{t('dialogs.clone.title', { name: bot.name })}</span>
        </span>
      }
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            form="clone-bot-form"
            variant="primary"
            size="sm"
            loading={loading}
            disabled={!name.trim()}
          >
            {loading ? t('dialogs.clone.cloning') : t('dialogs.clone.confirm')}
          </Button>
        </>
      }
    >
      <form id="clone-bot-form" onSubmit={handleSubmit} className="space-y-4 text-xs">
        <div>
          <label className="block font-semibold text-[var(--text-primary)] mb-1.5">{t('dialogs.clone.newName')}</label>
          <input
            type="text"
            autoFocus
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full px-3 py-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] focus:border-[var(--border-strong)] focus:ring-2 focus:ring-[var(--border-subtle)] outline-none text-[var(--text-primary)] transition-colors"
          />
        </div>
      </form>
    </DialogShell>
  );
};

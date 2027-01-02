import React, { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Palette, Pencil, Plus, X } from 'lucide-react';
import { api } from '../../lib/api';
import { DIALOG_EXIT_MS, usePresence, usePresenceValue } from '../../lib/usePresence';
import type { BotTemplateDetail } from '../../types';
import { AvatarColorPicker } from '../../components/AvatarColorPicker';
import { DEFAULT_BOT_COLOR, DEFAULT_BOT_ICON } from '../../lib/botIcons';
import { resolveLocalizedText, useI18n, type LocalizedText } from '../../lib/i18n';

interface EditTemplateModalProps {
  templateId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void> | void;
}

export const EditTemplateModal: React.FC<EditTemplateModalProps> = ({
  templateId,
  open,
  onOpenChange,
  onSaved,
}) => {
  const { present, visible } = usePresence(open, DIALOG_EXIT_MS);
  const retainedTemplateId = usePresenceValue(open ? templateId : null, DIALOG_EXIT_MS);
  const activeTemplateId = open ? templateId : (retainedTemplateId.value ?? null);
  const isCreate = !activeTemplateId;
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<LocalizedText | null>(null);

  const { t } = useI18n();
  const [name, setName] = useState('');
  const [icon, setIcon] = useState(DEFAULT_BOT_ICON);
  const [color, setColor] = useState(DEFAULT_BOT_COLOR);
  const [soul, setSoul] = useState('');

  useEffect(() => {
    if (!open) return;
    if (!templateId) {
      setName('');
      setIcon(DEFAULT_BOT_ICON);
      setColor(DEFAULT_BOT_COLOR);
      setSoul('');
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    api<BotTemplateDetail>(`/api/templates/${encodeURIComponent(templateId)}`)
      .then((detail) => {
        if (cancelled) return;
        setName(detail.name ?? '');
        if (detail.avatar?.icon) setIcon(detail.avatar.icon);
        if (detail.avatar?.color) setColor(detail.avatar.color);
        setSoul(detail.soul ?? '');
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message || { key: 'settings.templates.modalLoadFailed' });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, templateId]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || loading) return;

    const trimmedName = name.trim();
    if (!trimmedName) {
      setError({ key: 'settings.templates.errNameRequired' });
      return;
    }
    const trimmedSoul = soul.trim();
    if (!trimmedSoul) {
      setError({ key: 'settings.templates.errSoulRequired' });
      return;
    }

    setSaving(true);
    setError(null);
    try {
      if (isCreate) {
        await api('/api/templates', {
          method: 'POST',
          body: {
            name: trimmedName,
            avatar: { icon, color, shape: 'squircle' },
            soul,
          },
        });
      } else {
        await api(`/api/templates/${encodeURIComponent(activeTemplateId!)}`, {
          method: 'PUT',
          body: {
            name: trimmedName,
            avatar: { icon, color, shape: 'squircle' },
            soul,
          },
        });
      }
      await onSaved();
      onOpenChange(false);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : { key: isCreate ? 'settings.templates.createFailed' : 'settings.templates.saveFailed' },
      );
    } finally {
      setSaving(false);
    }
  };

  if (!present) return null;

  return (
    <Dialog.Root open={visible} onOpenChange={onOpenChange}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          forceMount
          className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        <Dialog.Content
          forceMount
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] sm:w-[90vw] max-w-[520px] max-h-[90vh] max-h-[90dvh] bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] shadow-[var(--shadow-lg)] z-50 flex flex-col overflow-hidden border border-[var(--border-subtle)] outline-none overscroll-contain data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none"
          aria-describedby="edit-template-description"
        >
          <div className="flex items-center justify-between px-4 sm:px-6 pt-4 sm:pt-5 pb-3 sm:pb-4 border-b border-[var(--border-subtle)] flex-shrink-0">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] flex items-center justify-center text-[var(--text-secondary)]">
                {isCreate ? <Plus className="w-4 h-4" /> : <Pencil className="w-4 h-4" />}
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)] tracking-tight leading-none">
                  {isCreate ? t('settings.templates.createTitle') : t('settings.templates.editModalTitle')}
                </Dialog.Title>
                <Dialog.Description id="edit-template-description" className="text-[11px] text-[var(--text-muted)] mt-1">
                  {isCreate ? t('settings.templates.createDesc') : t('settings.templates.editDesc')}
                </Dialog.Description>
              </div>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                className="rounded-full p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                aria-label={t('settings.closeAria')}
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <form onSubmit={handleSubmit} className="flex-1 min-h-0 flex flex-col overflow-hidden">
            <div className="flex-1 min-h-0 px-4 sm:px-6 pt-4 pb-12 space-y-4 text-xs overflow-y-auto overscroll-contain">
              {loading ? (
                <p className="py-8 text-center text-[var(--text-muted)]">{t('settings.templates.loading')}</p>
              ) : (
                <>
                  <div>
                    <label htmlFor="edit-template-name" className="block font-medium text-[var(--text-secondary)] mb-1">
                      {t('settings.templates.nameLabel')}
                    </label>
                    <input
                      id="edit-template-name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      required
                      autoFocus
                      placeholder={t('settings.templates.namePlaceholder')}
                      className="w-full px-3 py-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)]"
                    />
                  </div>

                  {/* 头像与主题色 */}
                  <div>
                    <label className="block font-medium text-[var(--text-secondary)] mb-1 flex items-center gap-1.5">
                      <Palette className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                      <span>{t('settings.templates.avatarColorLabel')}</span>
                    </label>
                    <AvatarColorPicker
                      icon={icon}
                      color={color}
                      botName={name}
                      onChangeIcon={setIcon}
                      onChangeColor={setColor}
                    />
                  </div>

                  <div>
                    <label htmlFor="edit-template-soul" className="block font-medium text-[var(--text-secondary)] mb-1">
                      {t('settings.templates.soulLabel')}
                    </label>
                    <textarea
                      id="edit-template-soul"
                      value={soul}
                      onChange={(e) => setSoul(e.target.value)}
                      rows={8}
                      required
                      placeholder={t('settings.templates.soulPlaceholder')}
                      className="box-border w-full p-3 pb-6 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] leading-relaxed outline-none h-48 sm:h-56 resize-none focus-visible:border-[var(--border-strong)]"
                    />
                  </div>
                </>
              )}

              {error && (
                <p role="alert" className="text-[12px] text-red-600 dark:text-red-400">
                  {resolveLocalizedText(error, t)}
                </p>
              )}
            </div>

            <div className="flex-shrink-0 px-4 sm:px-6 py-3 sm:py-3.5 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] border-t border-[var(--border-subtle)] bg-[var(--bg-surface-2)] flex items-center justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="px-3 py-1.5 rounded-[var(--radius-sm)] text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
                >
                  {t('common.cancel')}
                </button>
              </Dialog.Close>
              <button
                type="submit"
                disabled={loading || saving}
                className="px-4 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] hover:opacity-90 disabled:opacity-40 text-[var(--accent-brand-fg)] text-xs font-medium transition-opacity cursor-pointer"
              >
                {saving ? (isCreate ? t('settings.templates.creating') : t('settings.templates.saving')) : isCreate ? t('settings.templates.createSubmit') : t('settings.templates.saveSubmit')}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

import React, { useCallback, useState } from 'react';
import { AlertCircle, Pencil, Plus, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import type { BotTemplateSummary } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { EditTemplateModal } from './EditTemplateModal';
import { useI18n } from '../../lib/i18n';
import { localizeBuiltinTemplate } from '../../lib/builtinTemplateLabels';

interface TemplatesPanelProps {
  templates: BotTemplateSummary[];
  /** 用模板建 Bot：交给 App 打开建 Bot 弹窗并预选这个模板。 */
  onUseTemplate: (template: BotTemplateSummary) => void;
  /** 删 / 保存之后重拉 bootstrap。另一个窗口靠 `settings` 全局事件刷新。 */
  onChanged: () => void | Promise<void>;
}

interface TemplateRowProps {
  template: BotTemplateSummary;
  onUse: () => void;
  onEdit: () => void;
  onDelete: () => void;
}

const TemplateRow: React.FC<TemplateRowProps> = ({ template, onUse, onEdit, onDelete }) => {
  const { t, locale } = useI18n();
  const text = localizeBuiltinTemplate(template, locale);
  return (
  <div className="flex items-center gap-3 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-3 shadow-[var(--shadow-xs)] hover:border-[var(--border-strong)] transition-colors">
    <BotAvatarIcon avatar={template.avatar} name={text.name} size="md" />
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-2">
        <span className="truncate font-semibold text-[var(--text-primary)] text-xs">{text.name}</span>
      </div>
      {text.title && (
        <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
          {text.title}
        </p>
      )}
      {text.description && (
        <p className="mt-0.5 truncate text-[10.5px] text-[var(--text-muted)]">
          {text.description}
        </p>
      )}
    </div>
    <div className="flex flex-shrink-0 items-center gap-1.5">
      <button
        type="button"
        onClick={onUse}
        className="flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
        title={t('settings.templates.useHint')}
      >
        <Plus className="h-3 w-3" />
        {t('settings.templates.useBtn')}
      </button>
      <button
        type="button"
        onClick={onEdit}
        className="flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
        title={t('settings.templates.editTitle')}
        aria-label={t('settings.templates.editAria', { name: text.name })}
      >
        <Pencil className="h-3 w-3 text-[var(--text-muted)]" />
        {t('settings.templates.editBtn')}
      </button>
      <button
        type="button"
        onClick={onDelete}
        className="rounded-[var(--radius-md)] p-1.5 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer transition-colors"
        title={t('settings.templates.deleteTitle')}
        aria-label={t('settings.templates.deleteAria', { name: text.name })}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </div>
  </div>
  );
};

/**
 * Settings tab: bot templates.
 *
 * Single flat list. Templates live in `<data>/templates/bots/<id>`.
 * Creating a Bot from a template is a one-off deep copy; editing or deleting a template
 * does not affect any existing Bots.
 */
export const TemplatesPanel: React.FC<TemplatesPanelProps> = ({ templates, onUseTemplate, onChanged }) => {
  const { t, locale } = useI18n();
  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<BotTemplateSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const confirmDelete = useCallback(async () => {
    if (!deleting) return;
    setBusy(true);
    setError('');
    try {
      await api(`/api/templates/${encodeURIComponent(deleting.id)}`, { method: 'DELETE' });
      setDeleting(null);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('settings.templates.deleteFailed'));
    } finally {
      setBusy(false);
    }
  }, [deleting, onChanged]);

  return (
    <div className="space-y-4">
      {error && (
        <div className="flex items-start gap-2 rounded-[var(--radius-lg)] bg-rose-500/10 border border-rose-500/25 px-3 py-2 text-[11.5px] text-rose-700 dark:text-rose-300">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="font-semibold text-[var(--text-primary)] text-xs">
            {t('settings.templates.allTitle')} <span className="text-[11px] font-normal text-[var(--text-muted)]">（{templates.length}）</span>
          </h3>
          <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
            {t('settings.templates.subtitle')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setEditingId(null);
            setModalOpen(true);
          }}
          className="flex-shrink-0 flex items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent-brand)] px-3 py-1.5 text-xs font-medium text-[var(--accent-brand-fg)] hover:opacity-90 transition-opacity shadow-[var(--shadow-xs)] cursor-pointer"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>{t('settings.templates.createBtn')}</span>
        </button>
      </div>

      {templates.length === 0 ? (
        <p className="rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-5 text-center text-[11px] text-[var(--text-muted)]">
          {t('settings.templates.emptyHint')}
        </p>
      ) : (
        <div className="space-y-2.5">
          {templates.map((template) => (
            <TemplateRow
              key={template.id}
              template={template}
              onUse={() => onUseTemplate(template)}
              onEdit={() => {
                setEditingId(template.id);
                setModalOpen(true);
              }}
              onDelete={() => setDeleting(template)}
            />
          ))}
        </div>
      )}

      <EditTemplateModal
        templateId={editingId}
        open={modalOpen}
        onOpenChange={(open) => {
          setModalOpen(open);
          if (!open) setEditingId(null);
        }}
        onSaved={onChanged}
      />

      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(next) => {
          if (!next) setDeleting(null);
        }}
        title={t('settings.templates.deleteConfirmTitle', {
          name: deleting ? localizeBuiltinTemplate(deleting, locale).name : '',
        })}
        description={t('settings.templates.deleteConfirmDesc', { id: deleting?.id ?? '' })}
        confirmText={t('common.delete')}
        loading={busy}
        onConfirm={confirmDelete}
      />
    </div>
  );
};

import React, { useCallback, useState } from 'react';
import { AlertCircle, Pencil, Plus, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import type { BotTemplateSummary } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { EditTemplateModal } from './EditTemplateModal';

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

const TemplateRow: React.FC<TemplateRowProps> = ({ template, onUse, onEdit, onDelete }) => (
  <div className="flex items-center gap-3 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-3 shadow-[var(--shadow-xs)] hover:border-[var(--border-strong)] transition-colors">
    <BotAvatarIcon avatar={template.avatar} name={template.name} size="md" />
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-2">
        <span className="truncate font-semibold text-[var(--text-primary)] text-xs">{template.name}</span>
      </div>
      {template.title && (
        <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
          {template.title}
        </p>
      )}
    </div>
    <div className="flex flex-shrink-0 items-center gap-1.5">
      <button
        type="button"
        onClick={onUse}
        className="flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
        title="用此模板新建 Bot"
      >
        <Plus className="h-3 w-3" />
        建 Bot
      </button>
      <button
        type="button"
        onClick={onEdit}
        className="flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
        title="编辑模板"
        aria-label={`编辑 ${template.name}`}
      >
        <Pencil className="h-3 w-3 text-[var(--text-muted)]" />
        编辑
      </button>
      <button
        type="button"
        onClick={onDelete}
        className="rounded-[var(--radius-md)] p-1.5 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer transition-colors"
        title="删除模板"
        aria-label={`删除 ${template.name}`}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </div>
  </div>
);

/**
 * Settings tab: bot templates.
 *
 * Single flat list. Templates live in `<data>/templates/bots/<id>`.
 * Creating a Bot from a template is a one-off deep copy; editing or deleting a template
 * does not affect any existing Bots.
 */
export const TemplatesPanel: React.FC<TemplatesPanelProps> = ({ templates, onUseTemplate, onChanged }) => {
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
      setError(err instanceof Error ? err.message : '删除失败');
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
            全部模板 <span className="text-[11px] font-normal text-[var(--text-muted)]">（{templates.length}）</span>
          </h3>
          <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
            模板作为新建智能体时的预填属性。修改或删除模板不会影响已创建的 Bot。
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
          <span>新建模板</span>
        </button>
      </div>

      {templates.length === 0 ? (
        <p className="rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-5 text-center text-[11px] text-[var(--text-muted)]">
          这里还没有模板。可在智能体详情中将已配置好的 Bot 另存为模板。
        </p>
      ) : (
        <div className="space-y-2">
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
        title={`删除模板「${deleting?.name ?? ''}」？`}
        description={`删掉 templates/bots/${deleting?.id ?? ''}，不可恢复。`}
        confirmText="删除"
        loading={busy}
        onConfirm={confirmDelete}
      />
    </div>
  );
};

import React, { useCallback, useState } from 'react';
import { AlertCircle, Check, Pencil, Plus, RefreshCw, RotateCcw, Trash2, X } from 'lucide-react';
import { api } from '../../lib/api';
import type { BotTemplateSummary } from '../../types';
import { groupTemplates, templateBadge } from '../../lib/templateGroups';
import { BotAvatarIcon } from '../BotAvatarIcon';
import { ConfirmDialog } from '../ConfirmDialog';

interface TemplatesPanelProps {
  templates: BotTemplateSummary[];
  /** 被删掉的内置模板（tombstone）：列在底部，每行一个「恢复」。 */
  deletedBuiltins?: Array<{ id: string; name: string }>;
  /** 用模板建 Bot：交给 App 打开建 Bot 弹窗并预选这个模板。 */
  onUseTemplate: (template: BotTemplateSummary) => void;
  /** 删 / 改名之后重拉 bootstrap。另一个窗口靠 `settings` 全局事件刷新（D45）。 */
  onChanged: () => void | Promise<void>;
}

interface TemplateRowProps {
  template: BotTemplateSummary;
  onUse: () => void;
  onRename?: () => void;
  onDelete: () => void;
  /** 只有 `stale` 的内置模板会传：用仓库当前内容覆盖副本。 */
  onRestore?: () => void;
}

const BADGES: Record<'stale' | 'customized', { label: string; className: string; title: string }> = {
  stale: {
    label: '有更新',
    className: 'bg-amber-50 text-amber-700 border-amber-200',
    title: '仓库里的模板比你这份新。恢复出厂会用仓库内容覆盖你的副本。',
  },
  customized: {
    label: '已自定义',
    className: 'bg-zinc-100 text-zinc-600 border-zinc-200',
    title: '这份副本被你改过，不会被自动覆盖，也不会催你覆盖。',
  },
};

const TemplateRow: React.FC<TemplateRowProps> = ({ template, onUse, onRename, onDelete, onRestore }) => (
  <div className="flex items-center gap-3 rounded-xl border border-zinc-200 bg-white px-3 py-2.5">
    <BotAvatarIcon avatar={template.avatar} name={template.name} size="md" />
    <div className="min-w-0 flex-1">
      <div className="flex items-baseline gap-1.5">
        <span className="truncate font-medium text-zinc-800">{template.name}</span>
        {template.title && <span className="truncate text-[11px] text-zinc-400">{template.title}</span>}
        {(() => {
          const badge = templateBadge(template);
          return badge ? (
            <span
              className={`flex-shrink-0 rounded-md border px-1.5 py-[1px] text-[10px] font-medium ${BADGES[badge].className}`}
              title={BADGES[badge].title}
            >
              {BADGES[badge].label}
            </span>
          ) : null;
        })()}
      </div>
      <p className="mt-0.5 truncate text-[11px] text-zinc-500" title={template.description}>
        {template.description || '（没有描述）'}
      </p>
    </div>
    <div className="flex flex-shrink-0 items-center gap-1">
      <button
        type="button"
        onClick={onUse}
        className="flex items-center gap-1 rounded-lg border border-zinc-200 px-2 py-1 text-[11px] font-medium text-zinc-700 hover:bg-zinc-50"
        title="用此模板建 Bot"
      >
        <Plus className="h-3 w-3" />
        建 Bot
      </button>
      {onRestore && (
        <button
          type="button"
          onClick={onRestore}
          className="flex items-center gap-1 rounded-lg border border-amber-200 px-2 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-50"
          title="用仓库当前内容覆盖这份副本"
        >
          <RotateCcw className="h-3 w-3" />
          恢复出厂
        </button>
      )}
      {onRename && (
        <button
          type="button"
          onClick={onRename}
          className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
          title="重命名（只改显示名）"
          aria-label={`重命名 ${template.name}`}
        >
          <Pencil className="h-3.5 w-3.5" />
        </button>
      )}
      <button
        type="button"
        onClick={onDelete}
        className="rounded-lg p-1.5 text-zinc-400 hover:bg-red-50 hover:text-red-600"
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
 * Two lists, because they live in two places on disk (D49): built-ins are seeded from the repo into
 * `<data>/templates/builtin` (deleting one writes a tombstone so a restart does not bring it back), user templates
 * are `<data>/templates/bots/<id>`. The id is always composite (`builtin:dev` / `user:dev`, D50) — that is what
 * lets the same name exist in both lists.
 *
 * Only **renaming** is offered, no content editing: `renameTemplate` rewrites `bot.yaml` through the YAML encoder,
 * which drops comments (tester measured it). Editing the persona would need a raw-text editor, so it waits.
 */
export const TemplatesPanel: React.FC<TemplatesPanelProps> = ({
  templates,
  deletedBuiltins = [],
  onUseTemplate,
  onChanged,
}) => {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [deleting, setDeleting] = useState<BotTemplateSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const { builtin, user } = groupTemplates(templates);

  const submitRename = useCallback(
    async (template: BotTemplateSummary) => {
      const name = renameDraft.trim();
      if (!name || busy) return;
      setBusy(true);
      setError('');
      try {
        await api(`/api/templates/${encodeURIComponent(template.id)}/rename`, {
          method: 'POST',
          body: { name },
        });
        setRenamingId(null);
        await onChanged();
      } catch (err) {
        setError(err instanceof Error ? err.message : '重命名失败');
      } finally {
        setBusy(false);
      }
    },
    [renameDraft, busy, onChanged],
  );

  /** 恢复出厂：内置模板用仓库当前内容覆盖副本（副本被改过时也覆盖 —— 按钮的 title 已写明）。 */
  const restore = useCallback(
    async (templateRef: string) => {
      if (busy) return;
      setBusy(true);
      setError('');
      try {
        await api(`/api/templates/${encodeURIComponent(templateRef)}/restore`, { method: 'POST' });
        await onChanged();
      } catch (err) {
        setError(err instanceof Error ? err.message : '恢复失败');
      } finally {
        setBusy(false);
      }
    },
    [busy, onChanged],
  );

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

  const section = (
    label: string,
    hint: string,
    list: BotTemplateSummary[],
    renameable: boolean,
  ): React.ReactNode => (
    <section className="space-y-2">
      <div>
        <h3 className="font-medium text-zinc-800">
          {label} <span className="text-[11px] font-normal text-zinc-400">（{list.length}）</span>
        </h3>
        <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-400">{hint}</p>
      </div>
      {list.length === 0 ? (
        <p className="rounded-xl bg-zinc-50 px-3 py-2.5 text-[11px] text-zinc-400">这里还没有模板。</p>
      ) : (
        <div className="space-y-1.5">
          {list.map((template) =>
            renamingId === template.id ? (
              <div key={template.id} className="flex items-center gap-2 rounded-xl border border-zinc-300 bg-white px-3 py-2">
                <BotAvatarIcon avatar={template.avatar} name={template.name} size="md" />
                <input
                  autoFocus
                  value={renameDraft}
                  onChange={(event) => setRenameDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void submitRename(template);
                    if (event.key === 'Escape') setRenamingId(null);
                  }}
                  className="min-w-0 flex-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-xs text-zinc-800 outline-none focus:border-zinc-400 focus:bg-white"
                  aria-label="模板显示名"
                />
                <button
                  type="button"
                  disabled={busy || !renameDraft.trim()}
                  onClick={() => void submitRename(template)}
                  className="rounded-lg p-1.5 text-emerald-600 hover:bg-emerald-50 disabled:opacity-40"
                  aria-label="保存"
                >
                  <Check className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setRenamingId(null)}
                  className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-100"
                  aria-label="取消"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : (
              <TemplateRow
                key={template.id}
                template={template}
                onUse={() => onUseTemplate(template)}
                onRename={
                  renameable
                    ? () => {
                        setRenamingId(template.id);
                        setRenameDraft(template.name);
                      }
                    : undefined
                }
                onDelete={() => setDeleting(template)}
                onRestore={template.stale ? () => void restore(template.id) : undefined}
              />
            ),
          )}
        </div>
      )}
    </section>
  );

  return (
    <div className="space-y-5">
      {error && (
        <div className="flex items-start gap-2 rounded-xl bg-red-50 px-3 py-2 text-[11.5px] text-red-600">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {section(
        '内置模板',
        '随代码发运，首次启动拷到数据目录；删掉会记进 .seed.json，重启不会复活。',
        builtin,
        false,
      )}
      {section('我的模板', '从 Bot 保存下来的副本，删除即删目录，无法恢复。', user, true)}

      {deletedBuiltins.length > 0 && (
        <section className="space-y-2">
          <div>
            <h3 className="font-medium text-zinc-800">
              已删除的内置模板 <span className="text-[11px] font-normal text-zinc-400">（{deletedBuiltins.length}）</span>
            </h3>
            <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-400">
              删掉的内置模板记在 tombstone 里，重启不会自己回来。恢复会用仓库当前内容覆盖这份副本，你之前改过的内容不会有保留。
            </p>
          </div>
          <div className="space-y-1.5">
            {deletedBuiltins.map((entry) => (
              <div key={entry.id} className="flex items-center gap-3 rounded-xl border border-dashed border-zinc-200 bg-zinc-50/60 px-3 py-2">
                <span className="min-w-0 flex-1 truncate text-[11.5px] text-zinc-500">{entry.name}</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void restore(entry.id)}
                  className="flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2 py-1 text-[11px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
                  title="用仓库当前内容恢复这个内置模板"
                >
                  <RefreshCw className="h-3 w-3" />
                  恢复
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      <p className="rounded-lg bg-zinc-50 px-2.5 py-2 text-[10.5px] leading-relaxed text-zinc-500">
        重命名只改显示名（模板 id 与目录不变）。模板内容（人设、头像、插件）本身不在这里编辑 ——
        保存会重写 `bot.yaml` 并丢掉注释，需要改内容请直接编辑数据目录里的文件。
      </p>

      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(next) => {
          if (!next) setDeleting(null);
        }}
        title={`删除模板「${deleting?.name ?? ''}」？`}
        description={
          deleting?.source === 'builtin'
            ? '内置模板会被标记为已删除（tombstone），重启后不会回来；仓库里的文件不动，其它环境不受影响。'
            : `用户模板会连同目录一起删除（templates/bots/${deleting?.id.split(':')[1] ?? ''}），无法恢复。`
        }
        confirmText="删除"
        loading={busy}
        onConfirm={confirmDelete}
      />
    </div>
  );
};

/**
 * Bot 数据的两条危险动作的弹窗（R-17 段 3 / D209）：**删除**（勾不勾「连对话一起删」）与**导出 zip**。
 *
 * 判据的形状（`test/web-render-bot-delete.test.ts`）：`renderToStaticMarkup` 不跑 effect、不处理点击，所以
 * - 「显示」交给两个**受控**视图（`DeleteBotView` / `ExportBotView`）：勾没勾直接由 prop 决定，好断言；
 * - 「点下去发什么请求」由 `lib/botData` 的纯函数 + 记账 fetch 桩来数。
 *
 * **默认不勾是铁律**，而且它只住在这里：`DeleteBotDialog` 的 `useState(false)`，调用方没有 `defaultPurge`
 * 这种口子。当前意图以 `data-purge-intent="0|1"` 落在 DOM 上，测试从**真实渲染出来的默认态**读它、再喂给
 * `deleteBotPath()` —— 谁把默认改成勾上，那条「URL 里不许有 `purgeConversations`」的断言当场变红。
 */
import React, { useState } from 'react';
import { AlertTriangle, Download, Trash2 } from 'lucide-react';
import {
  deleteButtonText,
  exportBotZip,
  getPurgeHint,
  getPurgeLabel,
  type BotExportFile,
} from '../../lib/botData';
import { cn } from '../../lib/utils';
import { useI18n } from '../../lib/i18n';
import { Button } from '../../ui/Button';
import { DialogShell } from '../../ui/DialogShell';
import { Surface } from '../../ui/Surface';

const MOBILE_SHEET_CLASS =
  'max-sm:top-auto max-sm:bottom-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:rounded-t-[var(--radius-xl)] max-sm:animate-sheet-bottom';

interface ShellProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** 图标底色：删除用红（危险），导出用中性。 */
  tone: 'danger' | 'neutral';
  icon: React.ReactNode;
  children: React.ReactNode;
  footer: React.ReactNode;
}

const Shell: React.FC<ShellProps> = ({ open, onOpenChange, title, tone, icon, children, footer }) => (
  <DialogShell
    open={open}
    onOpenChange={onOpenChange}
    maxWidthClassName="max-w-sm"
    contentClassName={MOBILE_SHEET_CLASS}
    title={
      <div className="flex items-center gap-2.5">
        <div
          className={cn(
            'w-8 h-8 rounded-[var(--radius-md)] flex items-center justify-center flex-shrink-0 border',
            tone === 'danger'
              ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20'
              : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
          )}
        >
          {icon}
        </div>
        <span className="truncate">{title}</span>
      </div>
    }
    footer={<div className="flex items-center justify-end gap-2 pb-safe">{footer}</div>}
  >
    <div className="text-xs text-[var(--text-secondary)] leading-relaxed">{children}</div>
  </DialogShell>
);

// ------------------------------------------------------------------ 删除

export interface DeleteBotViewProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  botName: string;
  /** 受控：勾没勾「连对话一起删」。默认值住在 {@link DeleteBotDialog}，这里只画。 */
  purgeConversations: boolean;
  onPurgeChange: (next: boolean) => void;
  onConfirm: () => void | Promise<void>;
  busy?: boolean;
  /** 删除失败时那一行（服务端那句话）。 */
  error?: string;
}

export const DeleteBotView: React.FC<DeleteBotViewProps> = ({
  open,
  onOpenChange,
  botName,
  purgeConversations,
  onPurgeChange,
  onConfirm,
  busy = false,
  error = '',
}) => {
  const { t } = useI18n();
  return (
  <Shell
    open={open}
    onOpenChange={onOpenChange}
    tone="danger"
    icon={<Trash2 className="w-4 h-4" />}
    title={t('dialogs.botData.deleteTitle', { name: botName })}
    footer={
      <>
        <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
          {t('common.cancel')}
        </Button>
        <Button
          variant="danger"
          size="sm"
          loading={busy}
          data-testid="bot-delete-confirm"
          data-purge-intent={purgeConversations ? '1' : '0'}
          onClick={() => void onConfirm()}
          className={purgeConversations ? 'ring-2 ring-rose-500/30' : undefined}
        >
          <span>{deleteButtonText(purgeConversations)}</span>
        </Button>
      </>
    }
  >
    <p>{t('dialogs.botData.deleteConfirmDesc')}</p>

    <label data-testid="bot-delete-purge" className="mt-3 flex items-start gap-2 cursor-pointer select-none">
      <input
        type="checkbox"
        checked={purgeConversations}
        onChange={(event) => onPurgeChange(event.target.checked)}
        disabled={busy}
        className="mt-0.5 w-3.5 h-3.5 flex-shrink-0 rounded border-[var(--border-strong)] accent-rose-600 cursor-pointer"
      />
      <span className="text-[var(--text-primary)]">{getPurgeLabel()}</span>
    </label>

    {/* 危险说明**只有勾了才出现**（D209 §3）：默认态多一个字都会让人以为默认就会删对话 */}
    {purgeConversations ? (
      <Surface
        variant="inset"
        data-testid="bot-delete-purge-warning"
        className="mt-3 flex items-start gap-1.5 rounded-[var(--radius-md)] border-rose-500/25 bg-rose-500/10 px-3 py-2 text-rose-600 dark:text-rose-400"
      >
        <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
        <span>{getPurgeHint()}</span>
      </Surface>
    ) : null}

    {error ? (
      <p data-testid="bot-delete-error" role="alert" className="mt-2.5 text-rose-600 dark:text-rose-400">
        {error}
      </p>
    ) : null}
  </Shell>
  );
};

export interface DeleteBotDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bot: { id: string; name: string } | null;
  /** 真正执行删除（`App.handleDeleteBot`）。失败必须**抛**，否则这里没法显示原因。 */
  onDelete: (botId: string, options: { purgeConversations: boolean }) => Promise<void>;
}

export const DeleteBotDialog: React.FC<DeleteBotDialogProps> = ({ open, onOpenChange, bot, onDelete }) => {
  // 铁律：默认不勾。**只有这里**能决定默认值，调用方没有口子传 defaultPurge。
  const { t } = useI18n();
  const [purgeConversations, setPurgeConversations] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // 关掉就复位：下次打开还是「默认不勾」，不会记住上一次的勾。
  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setPurgeConversations(false);
      setError('');
      setBusy(false);
    }
    onOpenChange(next);
  };

  const handleConfirm = async () => {
    if (!bot || busy) return;
    setBusy(true);
    setError('');
    try {
      await onDelete(bot.id, { purgeConversations });
      handleOpenChange(false);
    } catch (err) {
      // 失败留在弹窗里：Bot 还在原地，关掉会让人以为删掉了。
      setError(err instanceof Error && err.message ? err.message : t('dialogs.botData.deleteFailed'));
      setBusy(false);
    }
  };

  return (
    <DeleteBotView
      open={open}
      onOpenChange={handleOpenChange}
      botName={bot?.name ?? ''}
      purgeConversations={purgeConversations}
      onPurgeChange={setPurgeConversations}
      onConfirm={handleConfirm}
      busy={busy}
      error={error}
    />
  );
};

// ------------------------------------------------------------------ 导出

export type ExportStatus = 'idle' | 'busy' | 'error';

export interface ExportBotViewProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  botName: string;
  status: ExportStatus;
  /** 上一次导出的**实际文件名**（来自响应头）与来源：界面上也看得见「名字不是前端拼的」。 */
  saved?: BotExportFile | null;
  error?: string;
  onExport: () => void | Promise<void>;
}

export const ExportBotView: React.FC<ExportBotViewProps> = ({
  open,
  onOpenChange,
  botName,
  status,
  saved = null,
  error = '',
  onExport,
}) => {
  const { t } = useI18n();
  const busy = status === 'busy';
  return (
    <Shell
      open={open}
      onOpenChange={onOpenChange}
      tone="neutral"
      icon={<Download className="w-4 h-4" />}
      title={t('dialogs.botData.exportTitle', { name: botName })}
      footer={
        <>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <button
            type="button"
            data-testid="bot-export-start"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => void onExport()}
            className="inline-flex items-center justify-center font-medium select-none whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-canvas)] disabled:opacity-50 disabled:pointer-events-none cursor-pointer bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] border border-transparent shadow-xs hover:brightness-110 active:brightness-95 h-8 px-3 text-xs rounded-[var(--radius-sm)] gap-1.5"
          >
            {busy ? (
              <span
                className="size-3.5 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent opacity-80"
                aria-hidden="true"
              />
            ) : null}
            <span>{busy ? t('dialogs.botData.exporting') : t('dialogs.botData.exportBtn')}</span>
          </button>
        </>
      }
    >
      <p>{t('dialogs.botData.exportDesc1')}</p>
      <p className="mt-1.5 text-[var(--text-muted)]">{t('dialogs.botData.exportDesc2')}</p>

      {saved ? (
        <Surface
          variant="inset"
          data-testid="bot-export-saved"
          className="mt-3 rounded-[var(--radius-md)] border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-emerald-700 dark:text-emerald-300"
        >
          {t('dialogs.botData.exportStarted', { filename: saved.filename })}
          {saved.fromHeader ? '' : t('dialogs.botData.exportFallbackName')}
        </Surface>
      ) : null}

      {status === 'error' && error ? (
        <p data-testid="bot-export-error" role="alert" className="mt-2.5 text-rose-600 dark:text-rose-400">
          {error}
        </p>
      ) : null}
    </Shell>
  );
};

export interface ExportBotDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bot: { id: string; name: string } | null;
}

export const ExportBotDialog: React.FC<ExportBotDialogProps> = ({ open, onOpenChange, bot }) => {
  const { t } = useI18n();
  const [status, setStatus] = useState<ExportStatus>('idle');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<BotExportFile | null>(null);

  const handleExport = async () => {
    if (!bot || status === 'busy') return;
    setStatus('busy');
    setError('');
    setSaved(null);
    try {
      setSaved(await exportBotZip(bot.id));
      setStatus('idle');
    } catch (err) {
      // 500 / 404 / 断网都要有一行：导出失败时用户手里什么都没有，静默关掉就是「点了没反应」。
      setError(err instanceof Error && err.message ? err.message : t('dialogs.botData.exportFailed'));
      setStatus('error');
    }
  };

  return (
    <ExportBotView
      open={open}
      onOpenChange={onOpenChange}
      botName={bot?.name ?? ''}
      status={status}
      saved={saved}
      error={error}
      onExport={handleExport}
    />
  );
};

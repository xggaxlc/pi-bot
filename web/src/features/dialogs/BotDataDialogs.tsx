/**
 * Bot 数据的两条危险动作的弹窗（R-17 段 3 / D209）：**删除**（勾不勾「连对话一起删」）与**导出 zip**。
 *
 * 为什么单独一个文件、并且走懒加载：这两颗入口都藏在侧栏的 Bot 菜单里，只有点了菜单才会出现；首屏 JS 只剩
 * 30.4 KiB 余量（`web/budget.json` 一个数没动），所以与 `EditBotModal` 同一个做法 —— `Sidebar.tsx` 里
 * `lazy(() => import(…))` + `Suspense` + `ModalSkeleton`，只在 `open` 时挂载。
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
import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle, Download, Trash2, X } from 'lucide-react';
import {
  PURGE_LABEL,
  PURGE_WARNING,
  deleteButtonText,
  exportBotZip,
  type BotExportFile,
} from '../../lib/botData';

/** 弹窗外壳：与 `ConfirmDialog` 同一套样式（两个弹窗都是危险动作，形态保持一致）。 */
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
  <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in duration-150" />
      <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[92vw] max-w-sm bg-white rounded-2xl p-4 sm:p-5 shadow-2xl border border-zinc-200/90 z-50 animate-in zoom-in-95 duration-150 focus:outline-none">
        <div className="flex items-start gap-3.5">
          <div
            className={`w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 ${
              tone === 'danger'
                ? 'bg-rose-50 text-rose-600 border border-rose-100'
                : 'bg-zinc-100 text-zinc-600 border border-zinc-200'
            }`}
          >
            {icon}
          </div>

          <div className="flex-1 min-w-0 pt-0.5">
            <Dialog.Title className="text-sm font-semibold text-zinc-900 tracking-tight">{title}</Dialog.Title>
            {/* asChild + div：正文里有块级元素（勾选框那一行、错误行），不要塞进 Radix 默认的 <p> 里 */}
            <Dialog.Description asChild>
              <div className="text-xs text-zinc-500 mt-1.5 leading-relaxed">{children}</div>
            </Dialog.Description>
          </div>

          <Dialog.Close asChild>
            <button
              type="button"
              className="w-6 h-6 rounded-full flex items-center justify-center text-zinc-400 hover:text-zinc-600 hover:bg-zinc-100 transition-colors -mr-1 -mt-1"
              aria-label="关闭"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </Dialog.Close>
        </div>

        <div className="flex items-center justify-end gap-2 mt-5 pt-3 border-t border-zinc-100">{footer}</div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
);

const CancelButton: React.FC<{ onClick: () => void; disabled?: boolean }> = ({ onClick, disabled }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    className="px-3.5 py-1.5 rounded-xl text-xs font-medium text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 border border-zinc-200 transition-colors"
  >
    取消
  </button>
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
}) => (
  <Shell
    open={open}
    onOpenChange={onOpenChange}
    tone="danger"
    icon={<Trash2 className="w-4 h-4" />}
    title={`删除智能体「${botName}」`}
    footer={
      <>
        <CancelButton onClick={() => onOpenChange(false)} disabled={busy} />
        <button
          type="button"
          data-testid="bot-delete-confirm"
          data-purge-intent={purgeConversations ? '1' : '0'}
          onClick={() => void onConfirm()}
          disabled={busy}
          className={`px-3.5 py-1.5 rounded-xl text-xs font-medium text-white transition-all shadow-xs flex items-center gap-1.5 ${
            purgeConversations
              ? 'bg-rose-700 hover:bg-rose-800 active:bg-rose-900 ring-1 ring-rose-300'
              : 'bg-rose-600 hover:bg-rose-700 active:bg-rose-800'
          } ${busy ? 'opacity-70 cursor-not-allowed' : ''}`}
        >
          {busy && <span className="w-3 h-3 border-2 border-white/40 border-t-white rounded-full animate-spin" />}
          <span>{deleteButtonText(purgeConversations)}</span>
        </button>
      </>
    }
  >
    <p>确定要删除该智能体吗？此操作将彻底移除该智能体配置，无法撤销。</p>

    <label data-testid="bot-delete-purge" className="mt-3 flex items-start gap-2 cursor-pointer select-none">
      <input
        type="checkbox"
        checked={purgeConversations}
        onChange={(event) => onPurgeChange(event.target.checked)}
        disabled={busy}
        className="mt-0.5 w-3.5 h-3.5 flex-shrink-0 rounded border-zinc-300 accent-rose-600 cursor-pointer"
      />
      <span className="text-zinc-700">{PURGE_LABEL}</span>
    </label>

    {/* 危险说明**只有勾了才出现**（D209 §3）：默认态多一个字都会让人以为默认就会删对话 */}
    {purgeConversations ? (
      <p data-testid="bot-delete-purge-warning" className="mt-2 flex items-start gap-1.5 text-rose-600">
        <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
        <span>{PURGE_WARNING}</span>
      </p>
    ) : null}

    {error ? (
      <p data-testid="bot-delete-error" className="mt-2 text-rose-600">
        {error}
      </p>
    ) : null}
  </Shell>
);

export interface DeleteBotDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bot: { id: string; name: string } | null;
  /** 真正执行删除（`App.handleDeleteBot`）。失败必须**抛**，否则这里没法显示原因。 */
  onDelete: (botId: string, options: { purgeConversations: boolean }) => Promise<void>;
}

export const DeleteBotDialog: React.FC<DeleteBotDialogProps> = ({ open, onOpenChange, bot, onDelete }) => {
  // 铁律：默认不勾。**只有这里**能决定默认值，调用方没有口子传 defaultPurge。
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
      setError(err instanceof Error && err.message ? err.message : '删除失败');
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
  const busy = status === 'busy';
  return (
    <Shell
      open={open}
      onOpenChange={onOpenChange}
      tone="neutral"
      icon={<Download className="w-4 h-4" />}
      title={`导出智能体「${botName}」`}
      footer={
        <>
          <CancelButton onClick={() => onOpenChange(false)} disabled={busy} />
          <button
            type="button"
            data-testid="bot-export-start"
            onClick={() => void onExport()}
            disabled={busy}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-medium text-white transition-all shadow-xs flex items-center gap-1.5 bg-zinc-900 hover:bg-zinc-800 ${
              busy ? 'opacity-70 cursor-not-allowed' : ''
            }`}
          >
            {busy && <span className="w-3 h-3 border-2 border-white/40 border-t-white rounded-full animate-spin" />}
            <span>{busy ? '正在打包…' : '导出（下载 zip）'}</span>
          </button>
        </>
      }
    >
      <p>会把 SOUL、记忆、技能与全部会话 Markdown 打成一个 zip，浏览器直接下载。</p>
      <p className="mt-1.5">不含密钥：任何 apiKey / token / password 都在服务端剔除了。</p>

      {saved ? (
        <p data-testid="bot-export-saved" className="mt-2 text-emerald-700">
          已开始下载：{saved.filename}
          {saved.fromHeader ? '' : '（服务端没给文件名，用的是兜底名字）'}
        </p>
      ) : null}

      {status === 'error' && error ? (
        <p data-testid="bot-export-error" className="mt-2 text-rose-600">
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
      setError(err instanceof Error && err.message ? err.message : '导出失败');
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

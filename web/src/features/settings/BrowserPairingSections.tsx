import React from 'react';
import { AlertCircle, ChevronDown, ChevronRight } from 'lucide-react';
import { useI18n } from '../../lib/i18n';

/**
 * 设置 → 浏览器：本机浏览器区块的两段展示（手动连接折叠、未连接记录清理）。
 * 单独成文件是为了让 BrowserPairingCard 保持可维护的体量（架构门禁 800 行上限）。
 */

export const btnClass =
  'px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default';

export const badgeBase = 'px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0';
export const badgeTone = {
  ok: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  info: 'bg-sky-500/10 text-sky-700 dark:text-sky-300',
  warn: 'bg-amber-500/10 text-amber-700 dark:text-amber-300',
  err: 'bg-rose-500/10 text-rose-700 dark:text-rose-300',
  idle: 'bg-[var(--bg-subtle)] text-[var(--text-muted)]',
} as const;

interface BrowserAssetLike {
  connected: boolean;
  machineId?: string;
  revoked?: boolean;
}

/**
 * 「手动连接」默认是否折叠：只要已有一台已连接的本机浏览器（非远程资产）就折叠，
 * 没有才展开，保证未配对的首屏仍能看到手动入口。折叠状态只存在页面内，不持久化。
 */
export function isManualSectionCollapsed(assets: BrowserAssetLike[]): boolean {
  return assets.some((a) => !a.machineId && !a.revoked && a.connected);
}

export interface ManualConnectionSectionProps {
  expanded: boolean;
  token: string;
  busy: boolean;
  onToggle: () => void;
  onGenerate: () => void;
}

/** 「手动连接」小节：标题行可点击折叠/展开，展开后内容与之前一致。 */
export function ManualConnectionSection({
  expanded,
  token,
  busy,
  onToggle,
  onGenerate,
}: ManualConnectionSectionProps) {
  const { t } = useI18n();
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <div
      className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-1.5"
      data-testid="browser-manual-section"
      data-expanded={expanded ? 'true' : 'false'}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 flex-wrap text-left cursor-pointer"
        data-testid="browser-manual-toggle"
      >
        <Chevron className="size-3.5 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
        <span className="text-xs font-medium text-[var(--text-secondary)]">{t('settings.browser.manualTitle')}</span>
        <span className={`${badgeBase} ${badgeTone.idle}`}>{t('settings.browser.manualLocalOnly')}</span>
      </button>
      {expanded && (
        <>
          <p className="text-xs text-[var(--text-muted)] leading-relaxed">{t('settings.browser.manualDesc')}</p>
          <div className="flex items-center gap-2">
            <input
              type="text"
              readOnly
              value={token}
              placeholder="pbt_…"
              className="flex-1 min-w-0 px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] font-mono"
              data-testid="browser-manual-token"
            />
            <button type="button" disabled={busy} onClick={onGenerate} className={btnClass}>
              {t('settings.browser.generate')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export interface DisconnectedCleanupSectionProps {
  open: boolean;
  busy: boolean;
  error: string;
  onOpen: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}

/** 存量孤儿记录清理：入口 → 二次确认 → 撤销未连接的本机资产（只由用户点击触发）。 */
export function DisconnectedCleanupSection({
  open,
  busy,
  error,
  onOpen,
  onConfirm,
  onCancel,
}: DisconnectedCleanupSectionProps) {
  const { t } = useI18n();
  return (
    <div className="flex items-center gap-2 flex-wrap" data-testid="browser-cleanup">
      {open ? (
        <>
          <span className="text-[11px] text-[var(--text-muted)]">{t('settings.browser.cleanupHint')}</span>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className={btnClass}
            data-testid="browser-cleanup-confirm"
          >
            {busy ? t('settings.browser.working') : t('settings.browser.cleanupConfirm')}
          </button>
          <button type="button" disabled={busy} onClick={onCancel} className={btnClass}>
            {t('settings.browser.cancel')}
          </button>
        </>
      ) : (
        <button type="button" onClick={onOpen} className={btnClass} data-testid="browser-cleanup-open">
          {t('settings.browser.cleanupDisconnected')}
        </button>
      )}
      {error && (
        <span className="flex items-center gap-1.5 text-[11px] text-rose-600 dark:text-rose-400">
          <AlertCircle className="size-3" />
          {error}
        </span>
      )}
    </div>
  );
}

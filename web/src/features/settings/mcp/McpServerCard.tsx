import React from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronRight,
  Globe,
  KeyRound,
  Loader2,
  LogOut,
  Pencil,
  RefreshCw,
  Terminal,
  Trash2,
  Wrench,
} from 'lucide-react';
import { useI18n } from '../../../lib/i18n';
import type { McpServerStatus } from '../../../types';
import { Switch } from '../../../ui/Switch';

export interface McpTestResult {
  ok: boolean;
  msg: string;
}

export interface McpServerCardProps {
  server: McpServerStatus;
  isToolsExpanded: boolean;
  testMsg?: McpTestResult;
  isTesting: boolean;
  isToggling?: boolean;
  oauthLogoutName?: string | null;
  onEdit: (server: McpServerStatus) => void;
  onDelete: (server: McpServerStatus) => void;
  onTest: (server: McpServerStatus) => void;
  onToggleTools: (name: string) => void;
  onToggleEnabled?: (server: McpServerStatus) => void;
  onOAuthLogin?: (server: McpServerStatus) => void;
  onOAuthLogout?: (server: McpServerStatus) => void;
}

export const McpServerCard: React.FC<McpServerCardProps> = ({
  server: s,
  isToolsExpanded,
  testMsg,
  isTesting,
  isToggling = false,
  oauthLogoutName,
  onEdit,
  onDelete,
  onTest,
  onToggleTools,
  onToggleEnabled,
  onOAuthLogin,
  onOAuthLogout,
}) => {
  const { t: tr } = useI18n();
  const enabled = s.enabled !== false;
  const isStdio = s.type === 'stdio';
  const tools = s.tools || [];
  const endpoint = isStdio
    ? `${s.command || ''} ${(s.args || []).join(' ')}`.trim()
    : s.url || '';

  return (
    <article
      className={`rounded-[var(--radius-lg)] border border-[var(--border-subtle)] px-3 py-2.5 shadow-[var(--shadow-xs)] transition-colors ${
        enabled
          ? 'bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
          : 'bg-[var(--bg-surface-2)] opacity-80'
      }`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            {isStdio ? (
              <Terminal className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
            ) : (
              <Globe className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
            )}
            <span className="font-semibold text-xs text-[var(--text-primary)] truncate">
              {s.name}
            </span>
            <span
              className="px-1.5 py-0.5 rounded bg-[var(--bg-surface-2)] text-[10px] font-mono text-[var(--text-secondary)] shrink-0"
              title={tr(isStdio ? 'mcp.card.stdioTitle' : 'mcp.card.sseTitle')}
            >
              {isStdio ? 'stdio' : 'sse'}
            </span>

            {s.protocol === '2026-07-28' && (
              <span
                className="px-1.5 py-0.5 rounded bg-[var(--bg-surface-2)] text-[10px] font-mono text-[var(--text-muted)] whitespace-nowrap shrink-0"
                title={tr('mcp.card.statelessTitle')}
              >
                2026-07-28
              </span>
            )}

            {s.callTimeoutMs !== undefined && (
              <span
                className="px-1.5 py-0.5 rounded bg-[var(--bg-surface-2)] text-[10px] font-mono text-[var(--text-muted)] whitespace-nowrap shrink-0"
                title={tr('mcp.card.timeoutTitle', { ms: s.callTimeoutMs })}
              >
                {tr('mcp.card.timeoutBadge')}
                {s.callTimeoutMs >= 1000 && s.callTimeoutMs % 1000 === 0
                  ? `${s.callTimeoutMs / 1000}s`
                  : `${s.callTimeoutMs}ms`}
              </span>
            )}

            {!enabled ? (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-muted)] border border-[var(--border-subtle)] whitespace-nowrap shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--border-strong)]" />
                <span>{tr('mcp.card.disabled')}</span>
              </span>
            ) : s.connected ? (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/70 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60 whitespace-nowrap shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                <span>{tr('mcp.card.connected')}</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-rose-50 text-rose-700 border border-rose-200/70 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800/60 whitespace-nowrap shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                <span>{tr('mcp.card.disconnected')}</span>
              </span>
            )}

            {s.type === 'sse' &&
              (s.oauth || s.oauthStatus?.enabled || s.oauthStatus?.authorized || s.oauthStatus?.needsSignIn) && (
                s.oauthStatus?.authorized && !s.oauthStatus?.needsSignIn ? (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-sky-50 text-sky-700 border border-sky-200/70 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800/60 whitespace-nowrap shrink-0">
                    <KeyRound className="w-2.5 h-2.5" />
                    <span>{tr('mcp.card.oauthAuthed')}</span>
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-amber-50 text-amber-700 border border-amber-200/70 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800/60 whitespace-nowrap shrink-0">
                    <KeyRound className="w-2.5 h-2.5" />
                    <span>{tr('mcp.card.oauthNeeded')}</span>
                  </span>
                )
              )}

            {tools.length > 0 && (
              <button
                type="button"
                onClick={() => onToggleTools(s.name)}
                aria-expanded={isToolsExpanded}
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[var(--radius-sm)] text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                title={tr(isToolsExpanded ? 'mcp.card.collapseTools' : 'mcp.card.expandTools')}
              >
                <ChevronRight
                  className={`w-3 h-3 text-[var(--text-muted)] transition-transform ${
                    isToolsExpanded ? 'rotate-90' : ''
                  }`}
                  aria-hidden="true"
                />
                <span>{tr('mcp.card.toolsCount', { count: tools.length })}</span>
              </button>
            )}
          </div>

          {endpoint && (
            <div className="mt-1 flex items-center gap-1.5 text-[11px] font-mono text-[var(--text-muted)] min-w-0">
              {isStdio && <span className="select-none shrink-0">$</span>}
              <span className="truncate select-all" title={endpoint}>
                {endpoint}
              </span>
            </div>
          )}
        </div>

        {/* Inline Actions */}
        <div className="flex items-center gap-1 shrink-0 self-end sm:self-center flex-wrap justify-end">
          {s.type === 'sse' &&
            onOAuthLogin &&
            (s.oauth || s.oauthStatus?.enabled || s.oauthStatus?.authorized || s.oauthStatus?.needsSignIn) && (
              <>
                <button
                  type="button"
                  onClick={() => onOAuthLogin(s)}
                  disabled={!enabled}
                  title={enabled ? undefined : tr('mcp.card.serverDisabled')}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  <KeyRound className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                  <span>{tr(s.oauthStatus?.authorized ? 'mcp.card.reauth' : 'mcp.card.oauthLogin')}</span>
                </button>
                {s.oauthStatus?.authorized && onOAuthLogout && (
                  <button
                    type="button"
                    onClick={() => onOAuthLogout(s)}
                    disabled={oauthLogoutName === s.name}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
                    title={tr('mcp.card.revokeTitle')}
                  >
                    {oauthLogoutName === s.name ? (
                      <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                    ) : (
                      <LogOut className="w-3 h-3 shrink-0" />
                    )}
                    <span>{tr('mcp.card.revokeBtn')}</span>
                  </button>
                )}
              </>
            )}

          <button
            type="button"
            onClick={() => onTest(s)}
            disabled={isTesting || !enabled}
            title={tr(enabled ? 'mcp.card.testConn' : 'mcp.card.serverDisabled')}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            {isTesting ? (
              <Loader2 className="w-3 h-3 animate-spin text-[var(--text-muted)] shrink-0" />
            ) : (
              <RefreshCw className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
            )}
            <span>{tr('mcp.card.testConn')}</span>
          </button>

          <button
            type="button"
            onClick={() => onEdit(s)}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Pencil className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
            <span>{tr('mcp.card.edit')}</span>
          </button>

          <button
            type="button"
            onClick={() => onDelete(s)}
            className="p-1.5 rounded-[var(--radius-md)] text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors shrink-0 cursor-pointer"
            title={tr('mcp.card.delete')}
            aria-label={tr('mcp.card.deleteAria', { name: s.name })}
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>

          {onToggleEnabled && (
            <div className="flex items-center pl-1 border-l border-[var(--border-subtle)] ml-0.5">
              <Switch
                checked={enabled}
                aria-label={tr(enabled ? 'acp.toggleDisable' : 'acp.toggleEnable', { name: s.name })}
                disabled={isToggling}
                pending={isToggling}
                onClick={() => onToggleEnabled(s)}
                title={tr(enabled ? 'mcp.card.disableTip' : 'mcp.card.enableTip')}
              />
            </div>
          )}
        </div>
      </div>

      {/* Error Banner if any */}
      {enabled && s.error && !s.connected && (
        <div className="mt-2 px-2.5 py-1.5 bg-rose-50/70 dark:bg-rose-950/40 border border-rose-200/70 dark:border-rose-900/60 rounded-[var(--radius-md)] flex items-start gap-1.5 text-rose-700 dark:text-rose-300 text-[11px]">
          <AlertTriangle className="w-3.5 h-3.5 text-rose-500 dark:text-rose-400 shrink-0 mt-0.5" />
          <span className="break-all">{s.error}</span>
        </div>
      )}

      {/* Dynamic Test Result Message */}
      {testMsg && (
        <div
          role={testMsg.ok ? 'status' : 'alert'}
          className={`mt-2 px-2.5 py-1.5 rounded-[var(--radius-md)] border flex items-start gap-1.5 text-[11px] ${
            testMsg.ok
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/50 dark:border-emerald-800/60 dark:text-emerald-300'
              : 'bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/50 dark:border-rose-800/60 dark:text-rose-300'
          }`}
        >
          {testMsg.ok ? (
            <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
          ) : (
            <AlertCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
          )}
          <span className="break-all">{testMsg.msg}</span>
        </div>
      )}

      {/* Expanded Tools Drawer */}
      {tools.length > 0 && isToolsExpanded && (
        <div className="mt-2 flex flex-wrap gap-1.5 p-2 bg-[var(--bg-surface-2)] rounded-[var(--radius-md)] border border-[var(--border-subtle)] text-[11px] max-h-48 overflow-y-auto overscroll-contain">
          {tools.map((t) => (
            <div
              key={t.name}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] hover:border-[var(--border-strong)] transition-colors"
              title={t.description || t.name}
            >
              <Wrench className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
              <span className="font-mono text-[10.5px] font-medium text-[var(--text-primary)]">
                {t.name}
              </span>
              {t.description && (
                <span className="text-[var(--text-muted)] text-[10px] max-w-[140px] truncate hidden sm:inline">
                  · {t.description}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </article>
  );
};

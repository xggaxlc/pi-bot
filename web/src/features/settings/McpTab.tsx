import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Boxes,
  Check,
  ChevronRight,
  Globe,
  KeyRound,
  Loader2,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Trash2,
  Wrench,
} from 'lucide-react';
import {
  deleteMcpSecret,
  deleteMcpServer,
  listMcpSecrets,
  listMcpServers,
  logoutMcpOAuth,
  testMcpServer,
  upsertMcpSecret,
} from '../../lib/api';
import type { McpServerStatus, SecretMeta } from '../../types';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { EditMcpModal } from './EditMcpModal';
import { McpOAuthModal } from './McpOAuthModal';

export interface McpTestResult {
  ok: boolean;
  msg: string;
}

export interface McpTabViewProps {
  servers: McpServerStatus[];
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  testingName: string | null;
  testResultMsg: Record<string, McpTestResult | undefined>;
  expandedTools: Record<string, boolean>;
  onRefresh: () => void;
  onAdd: () => void;
  onEdit: (server: McpServerStatus) => void;
  onDelete: (server: McpServerStatus) => void;
  onTest: (server: McpServerStatus) => void;
  onToggleTools: (name: string) => void;
  onOAuthLogin?: (server: McpServerStatus) => void;
  onOAuthLogout?: (server: McpServerStatus) => void;
  oauthLogoutName?: string | null;
  secrets?: SecretMeta[];
  secretsLoading?: boolean;
  onSaveSecret?: (input: { name: string; value: string; label?: string }) => Promise<void>;
  onDeleteSecret?: (name: string) => Promise<void>;
}

const McpSecretsSection: React.FC<{
  secrets: SecretMeta[];
  loading: boolean;
  onSaveSecret?: (input: { name: string; value: string; label?: string }) => Promise<void>;
  onDeleteSecret?: (name: string) => Promise<void>;
}> = ({ secrets, loading, onSaveSecret, onDeleteSecret }) => {
  const [varName, setVarName] = useState('');
  const [varValue, setVarValue] = useState('');
  const [varLabel, setVarLabel] = useState('');
  const [saving, setSaving] = useState(false);
  const [deletingName, setDeletingName] = useState<string | null>(null);
  const [secretError, setSecretError] = useState<string | null>(null);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSaveSecret) return;
    const trimmedName = varName.trim().toUpperCase();
    if (!trimmedName || !varValue) return;
    setSaving(true);
    setSecretError(null);
    try {
      await onSaveSecret({
        name: trimmedName,
        value: varValue,
        ...(varLabel.trim() ? { label: varLabel.trim() } : {}),
      });
      setVarName('');
      setVarValue('');
      setVarLabel('');
    } catch (err) {
      setSecretError(err instanceof Error ? err.message : '保存凭据变量失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (name: string) => {
    if (!onDeleteSecret) return;
    setDeletingName(name);
    setSecretError(null);
    try {
      await onDeleteSecret(name);
    } catch (err) {
      setSecretError(err instanceof Error ? err.message : '删除凭据变量失败');
    } finally {
      setDeletingName(null);
    }
  };

  return (
    <section className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 space-y-2.5">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
            <span>MCP 凭据变量（隔离存储）</span>
          </h3>
          <p className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-relaxed">
            在 MCP 的请求头 / 环境变量 / OAuth 配置中写 <code className="px-1 py-0.5 rounded bg-[var(--bg-surface-2)] text-[var(--text-primary)]">{'${变量名}'}</code> 即可引用；明文保存在隔离区，Bot 无法直接读取。
          </p>
        </div>
      </div>

      {secretError && (
        <div
          role="alert"
          className="px-2.5 py-1.5 rounded-[var(--radius-md)] bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300 text-[11px] flex items-center gap-1.5"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span className="break-all">{secretError}</span>
        </div>
      )}

      {onSaveSecret && (
        <form onSubmit={handleSave} className="grid grid-cols-1 sm:grid-cols-12 gap-1.5 items-center">
          <input
            type="text"
            value={varName}
            onChange={(e) => setVarName(e.target.value)}
            placeholder="变量名，如 EXA_API_KEY"
            className="sm:col-span-4 h-7 px-2 text-[11px] font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-md focus:outline-none focus:border-[var(--border-strong)]"
          />
          <input
            type="password"
            value={varValue}
            onChange={(e) => setVarValue(e.target.value)}
            placeholder="凭据值（保存后不回显）"
            className="sm:col-span-4 h-7 px-2 text-[11px] font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-md focus:outline-none focus:border-[var(--border-strong)]"
          />
          <input
            type="text"
            value={varLabel}
            onChange={(e) => setVarLabel(e.target.value)}
            placeholder="备注（可选）"
            className="sm:col-span-2 h-7 px-2 text-[11px] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-md focus:outline-none focus:border-[var(--border-strong)]"
          />
          <button
            type="submit"
            disabled={saving || !varName.trim() || !varValue}
            className="sm:col-span-2 h-7 px-2.5 rounded-md bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-[11px] font-medium hover:opacity-90 disabled:opacity-50 whitespace-nowrap cursor-pointer"
          >
            {saving ? '保存中…' : '保存变量'}
          </button>
        </form>
      )}

      {loading ? (
        <div className="text-[11px] text-[var(--text-muted)]">加载凭据变量中…</div>
      ) : secrets.length === 0 ? (
        <div className="text-[11px] text-[var(--text-muted)]">暂未保存 MCP 凭据变量（也可直接引用进程环境变量）。</div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {secrets.map((sec) => (
            <div
              key={sec.name}
              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[11px]"
              title={sec.label || sec.name}
            >
              <code className="font-mono font-medium text-[var(--text-primary)]">{`\${${sec.name}}`}</code>
              {sec.label && <span className="text-[var(--text-muted)] truncate max-w-[140px]">· {sec.label}</span>}
              {onDeleteSecret && (
                <button
                  type="button"
                  onClick={() => void handleDelete(sec.name)}
                  disabled={deletingName === sec.name}
                  className="text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer disabled:opacity-50"
                  aria-label={`删除变量 ${sec.name}`}
                  title="删除变量"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
};

export const McpTabView: React.FC<McpTabViewProps> = ({
  servers,
  loading,
  refreshing,
  error,
  testingName,
  testResultMsg,
  expandedTools,
  onRefresh,
  onAdd,
  onEdit,
  onDelete,
  onTest,
  onToggleTools,
  onOAuthLogin,
  onOAuthLogout,
  oauthLogoutName,
  secrets = [],
  secretsLoading = false,
  onSaveSecret,
  onDeleteSecret,
}) => (
  <div className="space-y-3">
    {/* Top Description & Action Header */}
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2.5 border-b border-[var(--border-subtle)]">
      <div>
        <h2 className="text-sm font-semibold text-[var(--text-primary)] tracking-tight flex items-center gap-1.5">
          <Boxes className="w-4 h-4 text-[var(--text-secondary)]" />
          <span>模型上下文协议 (MCP) 服务</span>
        </h2>
        <p className="text-[11.5px] text-[var(--text-muted)] mt-0.5 leading-relaxed">
          挂载外部任意 MCP Server（本地 Stdio 或远程 SSE 端点），自动将其暴露的工具注册为 Bot 原生能力。
        </p>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing || loading}
          className="p-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          title="刷新服务列表"
          aria-label="刷新服务列表"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
        </button>
        <button
          type="button"
          onClick={onAdd}
          className="px-3 py-1.5 rounded-lg bg-[var(--accent-brand)] hover:opacity-90 text-[var(--accent-brand-fg)] text-xs font-medium flex items-center gap-1.5 shadow-[var(--shadow-xs)] transition-opacity whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>添加 MCP 服务</span>
        </button>
      </div>
    </div>

    {/* Error alert */}
    {error && (
      <div
        role="alert"
        className="p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-[var(--radius-lg)] flex items-center justify-between gap-2 text-red-700 dark:text-red-300 text-xs"
      >
        <div className="flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-red-500 dark:text-red-400 shrink-0" />
          <span>{error}</span>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          className="underline hover:no-underline font-medium text-xs shrink-0 cursor-pointer"
        >
          重试
        </button>
      </div>
    )}

    {/* Loading state */}
    {loading ? (
      <div className="py-10 flex flex-col items-center justify-center gap-2 text-[var(--text-muted)]">
        <Loader2 className="w-5 h-5 animate-spin" />
        <span className="text-xs">加载 MCP 服务中…</span>
      </div>
    ) : servers.length === 0 ? (
      /* Empty State */
      <div className="py-8 px-4 border border-dashed border-[var(--border-subtle)] rounded-[var(--radius-lg)] flex flex-col items-center justify-center text-center bg-[var(--bg-surface-2)]">
        <div className="w-9 h-9 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--text-muted)] mb-2.5">
          <Boxes className="w-4 h-4" />
        </div>
        <h3 className="text-xs font-medium text-[var(--text-primary)]">暂未配置 MCP 服务</h3>
        <p className="text-[11px] text-[var(--text-muted)] max-w-sm mt-1 mb-3 leading-relaxed">
          点击上方按钮添加你的第一个 MCP 服务，或直接在对话中让 Bot 帮你修改{' '}
          <code className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-1 py-0.5 rounded text-[var(--text-primary)]">
            ~/.pi-bot/mcp.json
          </code>{' '}
          代配。
        </p>
        <button
          type="button"
          onClick={onAdd}
          className="px-3.5 py-1.5 rounded-lg bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 transition-opacity shadow-[var(--shadow-xs)] cursor-pointer"
        >
          立即添加
        </button>
      </div>
    ) : (
      /* Server Compact List */
      <div className="space-y-2">
        {servers.map((s) => {
          const isStdio = s.type === 'stdio';
          const tools = s.tools || [];
          const isToolsExpanded = Boolean(expandedTools[s.name]);
          const testMsg = testResultMsg[s.name];
          const isTesting = testingName === s.name;
          const endpoint = isStdio
            ? `${s.command || ''} ${(s.args || []).join(' ')}`.trim()
            : s.url || '';

          return (
            <article
              key={s.name}
              className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 shadow-[var(--shadow-xs)] hover:border-[var(--border-strong)] transition-colors"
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
                      title={isStdio ? 'stdio 命令行' : 'sse 远程端点'}
                    >
                      {isStdio ? 'stdio' : 'sse'}
                    </span>

                    {s.connected ? (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/70 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60 whitespace-nowrap shrink-0">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                        <span>已连接</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-rose-50 text-rose-700 border border-rose-200/70 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800/60 whitespace-nowrap shrink-0">
                        <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                        <span>未连接</span>
                      </span>
                    )}

                    {s.type === 'sse' &&
                      (s.oauth || s.oauthStatus?.enabled || s.oauthStatus?.authorized || s.oauthStatus?.needsSignIn) && (
                        s.oauthStatus?.authorized && !s.oauthStatus?.needsSignIn ? (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-sky-50 text-sky-700 border border-sky-200/70 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800/60 whitespace-nowrap shrink-0">
                            <KeyRound className="w-2.5 h-2.5" />
                            <span>OAuth 已授权</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-amber-50 text-amber-700 border border-amber-200/70 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800/60 whitespace-nowrap shrink-0">
                            <KeyRound className="w-2.5 h-2.5" />
                            <span>需要 OAuth 授权</span>
                          </span>
                        )
                      )}

                    {tools.length > 0 && (
                      <button
                        type="button"
                        onClick={() => onToggleTools(s.name)}
                        aria-expanded={isToolsExpanded}
                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[var(--radius-sm)] text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        title={isToolsExpanded ? '收起已注册的原生工具' : '展开已注册的原生工具'}
                      >
                        <ChevronRight
                          className={`w-3 h-3 text-[var(--text-muted)] transition-transform ${
                            isToolsExpanded ? 'rotate-90' : ''
                          }`}
                          aria-hidden="true"
                        />
                        <span>{tools.length} 个工具</span>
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
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <KeyRound className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                          <span>{s.oauthStatus?.authorized ? '重新授权' : 'OAuth 登录'}</span>
                        </button>
                        {s.oauthStatus?.authorized && onOAuthLogout && (
                          <button
                            type="button"
                            onClick={() => onOAuthLogout(s)}
                            disabled={oauthLogoutName === s.name}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
                            title="注销 OAuth 授权并清理令牌"
                          >
                            {oauthLogoutName === s.name ? (
                              <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                            ) : (
                              <LogOut className="w-3 h-3 shrink-0" />
                            )}
                            <span>注销</span>
                          </button>
                        )}
                      </>
                    )}

                  <button
                    type="button"
                    onClick={() => onTest(s)}
                    disabled={isTesting}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
                  >
                    {isTesting ? (
                      <Loader2 className="w-3 h-3 animate-spin text-[var(--text-muted)] shrink-0" />
                    ) : (
                      <RefreshCw className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                    )}
                    <span>测试连接</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => onEdit(s)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Pencil className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                    <span>编辑</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => onDelete(s)}
                    className="p-1.5 rounded-[var(--radius-md)] text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors shrink-0 cursor-pointer"
                    title="删除"
                    aria-label={`删除 ${s.name}`}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Error Banner if any */}
              {s.error && !s.connected && (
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
        })}
      </div>
    )}

    <McpSecretsSection
      secrets={secrets}
      loading={secretsLoading}
      onSaveSecret={onSaveSecret}
      onDeleteSecret={onDeleteSecret}
    />
  </div>
);

export const McpTab: React.FC = () => {
  const [servers, setServers] = useState<McpServerStatus[]>([]);
  const [secrets, setSecrets] = useState<SecretMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [secretsLoading, setSecretsLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Edit/Add modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingServer, setEditingServer] = useState<McpServerStatus | null>(null);

  // OAuth sign-in modal
  const [oauthModalOpen, setOauthModalOpen] = useState(false);
  const [oauthServer, setOauthServer] = useState<McpServerStatus | null>(null);
  const [oauthLogoutName, setOauthLogoutName] = useState<string | null>(null);

  // Delete confirm dialog
  const [confirmDeleteState, setConfirmDeleteState] = useState<{
    open: boolean;
    server: McpServerStatus | null;
    loading: boolean;
  }>({
    open: false,
    server: null,
    loading: false,
  });

  // Re-testing state
  const [testingName, setTestingName] = useState<string | null>(null);
  const [testResultMsg, setTestResultMsg] = useState<Record<string, McpTestResult | undefined>>({});

  // Expanded tool list state for cards
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});

  const loadList = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else {
      setLoading(true);
      setSecretsLoading(true);
    }
    setError(null);
    try {
      const [data, secRes] = await Promise.all([
        listMcpServers(),
        listMcpSecrets().catch(() => ({ secrets: [] as SecretMeta[] })),
      ]);
      setServers(Array.isArray(data) ? data : []);
      setSecrets(Array.isArray(secRes?.secrets) ? secRes.secrets : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '获取 MCP 服务列表失败');
    } finally {
      setLoading(false);
      setSecretsLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadList();
  }, [loadList]);

  const handleTest = async (server: McpServerStatus) => {
    setTestingName(server.name);
    setTestResultMsg((prev) => ({ ...prev, [server.name]: undefined }));
    try {
      const res = await testMcpServer(server.name);
      if (res.ok) {
        const toolCount = res.status?.tools?.length ?? 0;
        setTestResultMsg((prev) => ({
          ...prev,
          [server.name]: { ok: true, msg: `连接正常，已同步 ${toolCount} 个工具` },
        }));
        await loadList(true);
      } else {
        setTestResultMsg((prev) => ({
          ...prev,
          [server.name]: { ok: false, msg: res.error || '连接失败' },
        }));
        await loadList(true);
      }
    } catch (err) {
      setTestResultMsg((prev) => ({
        ...prev,
        [server.name]: {
          ok: false,
          msg: err instanceof Error ? err.message : '连接请求发生异常',
        },
      }));
    } finally {
      setTestingName(null);
    }
  };

  const handleOAuthLogout = async (server: McpServerStatus) => {
    setOauthLogoutName(server.name);
    setError(null);
    try {
      await logoutMcpOAuth(server.name);
      setTestResultMsg((prev) => ({ ...prev, [server.name]: undefined }));
      await loadList(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : '注销 OAuth 授权失败');
    } finally {
      setOauthLogoutName(null);
    }
  };

  const handleOAuthAuthorized = useCallback(async () => {
    await loadList(true);
  }, [loadList]);

  const handleSaveSecret = async (input: { name: string; value: string; label?: string }) => {
    await upsertMcpSecret(input.name, { value: input.value, label: input.label });
    await loadList(true);
  };

  const handleDeleteSecret = async (name: string) => {
    await deleteMcpSecret(name);
    await loadList(true);
  };

  const handleDeleteConfirm = async () => {
    const s = confirmDeleteState.server;
    if (!s) return;
    setConfirmDeleteState((prev) => ({ ...prev, loading: true }));
    setError(null);
    try {
      await deleteMcpServer(s.name);
      setConfirmDeleteState({ open: false, server: null, loading: false });
      await loadList(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败');
      setConfirmDeleteState((prev) => ({ ...prev, loading: false }));
    }
  };

  const toggleToolsExpand = (name: string) => {
    setExpandedTools((prev) => ({ ...prev, [name]: !prev[name] }));
  };

  return (
    <>
      <McpTabView
        servers={servers}
        loading={loading}
        refreshing={refreshing}
        error={error}
        testingName={testingName}
        testResultMsg={testResultMsg}
        expandedTools={expandedTools}
        onRefresh={() => loadList(true)}
        onAdd={() => {
          setEditingServer(null);
          setModalOpen(true);
        }}
        onEdit={(s) => {
          setEditingServer(s);
          setModalOpen(true);
        }}
        onDelete={(s) => {
          setConfirmDeleteState({
            open: true,
            server: s,
            loading: false,
          });
        }}
        onTest={handleTest}
        onToggleTools={toggleToolsExpand}
        onOAuthLogin={(s) => {
          setOauthServer(s);
          setOauthModalOpen(true);
        }}
        onOAuthLogout={handleOAuthLogout}
        oauthLogoutName={oauthLogoutName}
        secrets={secrets}
        secretsLoading={secretsLoading}
        onSaveSecret={handleSaveSecret}
        onDeleteSecret={handleDeleteSecret}
      />

      {/* Edit/Create Modal */}
      <EditMcpModal
        open={modalOpen}
        onOpenChange={setModalOpen}
        server={editingServer}
        onSaved={async () => {
          await loadList(true);
        }}
      />

      {/* OAuth Login Modal */}
      <McpOAuthModal
        open={oauthModalOpen}
        onOpenChange={setOauthModalOpen}
        server={oauthServer}
        onAuthorized={handleOAuthAuthorized}
      />

      {/* Delete Confirmation Dialog */}
      <ConfirmDialog
        open={confirmDeleteState.open}
        onOpenChange={(open) => {
          if (!open) {
            setConfirmDeleteState({ open: false, server: null, loading: false });
          }
        }}
        title={`删除 MCP 服务「${confirmDeleteState.server?.name ?? ''}」`}
        description="确定要删除此 MCP 服务吗？相关的工具连接将断开并从所有 Bot 中解绑。"
        confirmText="确认删除"
        variant="danger"
        loading={confirmDeleteState.loading}
        onConfirm={handleDeleteConfirm}
      />
    </>
  );
};

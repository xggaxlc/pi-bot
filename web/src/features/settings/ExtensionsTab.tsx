import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  GitBranch,
  History,
  Loader2,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Shield,
  Terminal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { setExtensions as setStoreExtensions } from '../../app/appStore';
import { EXTENSION_LOGS_POLL_MS, extensionLogsPollMs } from '../../lib/pollSchedule';
import {
  deleteExtension,
  exportExtensionUrl,
  fetchExtensionBackups,
  fetchExtensionLogs,
  fetchExtensions,
  importExtensionGit,
  importExtensionZip,
  reloadExtensions,
  rollbackExtension,
  updateExtensionState,
  type ExtensionBackupEntry,
} from '../../lib/api';
import type {
  BotConfig,
  ExtensionConfigField,
  ExtensionScope,
  ExtensionStatus,
  ExtensionView,
} from '../../types';

const STATUS_BADGE: Record<ExtensionStatus, { label: string; cls: string }> = {
  running: {
    label: '运行中',
    cls: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
  },
  starting: {
    label: '启动中',
    cls: 'bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-500/25',
  },
  idle: {
    label: '待命',
    cls: 'bg-[var(--bg-hover)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
  },
  disabled: {
    label: '已停用',
    cls: 'bg-[var(--bg-hover)] text-[var(--text-muted)] border-[var(--border-subtle)]',
  },
  crashed: {
    label: '异常退出',
    cls: 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25',
  },
  tripped: {
    label: '已熔断',
    cls: 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/25',
  },
  error: {
    label: '加载错误',
    cls: 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/25',
  },
};

function runtimeLabel(ext: ExtensionView): string {
  if (ext.runtime === 'none') return '声明式';
  return ext.daemon ? 'Node · 常驻' : 'Node · 按需';
}

function scopeSummary(scope: ExtensionScope): string {
  if (scope.scope === 'off') return '已关闭（无智能体生效）';
  if (scope.scope === 'selected') {
    const count = scope.bots?.length ?? 0;
    return count > 0 ? `仅指定 ${count} 个智能体` : '仅指定智能体（尚未勾选）';
  }
  const denyCount = scope.deny?.length ?? 0;
  return denyCount > 0 ? `全部智能体（排除 ${denyCount} 个）` : '全部智能体';
}

function mergeConfigWithSchema(
  schema: ExtensionConfigField[] | undefined,
  current: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...current };
  for (const field of schema ?? []) {
    if (out[field.key] === undefined && field.default !== undefined) {
      out[field.key] = field.default;
    }
  }
  return out;
}

export interface ExtensionsTabViewProps {
  extensions: ExtensionView[];
  bots: BotConfig[];
  safeMode: boolean;
  loading: boolean;
  reloading: boolean;
  importing: boolean;
  importingSource?: 'zip' | 'git' | null;
  gitImportOpen?: boolean;
  gitImportError?: string | null;
  busyExtId: string | null;
  error: string | null;
  notice: string | null;
  expandedIds: Record<string, boolean>;
  logsByExtId: Record<string, string[] | undefined>;
  logsLoadingId: string | null;
  backupsByExtId: Record<string, ExtensionBackupEntry[] | undefined>;
  backupsLoadingId: string | null;
  confirmDeleteId: string | null;
  onReload: () => void;
  onTriggerImport: () => void;
  onToggleGitImport?: () => void;
  onImportGit?: (input: { url: string; ref?: string; subpath?: string }) => void;
  onDismissGitError?: () => void;
  onToggleExpand: (extId: string) => void;
  onToggleEnabled: (ext: ExtensionView) => void;
  onSaveScope: (extId: string, scope: ExtensionScope) => void;
  onSaveConfig: (extId: string, config: Record<string, unknown>) => void;
  onLoadLogs: (extId: string) => void;
  onLoadBackups: (extId: string) => void;
  onRollback: (extId: string, stamp?: string) => void;
  onRequestDelete: (extId: string | null) => void;
  onConfirmDelete: (extId: string) => void;
}

interface ExtensionCardProps {
  ext: ExtensionView;
  bots: BotConfig[];
  busy: boolean;
  expanded: boolean;
  logs: string[] | undefined;
  logsLoading: boolean;
  backups: ExtensionBackupEntry[] | undefined;
  backupsLoading: boolean;
  confirmingDelete: boolean;
  onToggleExpand: () => void;
  onToggleEnabled: () => void;
  onSaveScope: (scope: ExtensionScope) => void;
  onSaveConfig: (config: Record<string, unknown>) => void;
  onLoadLogs: () => void;
  onLoadBackups: () => void;
  onRollback: (stamp?: string) => void;
  onRequestDelete: (confirm: boolean) => void;
  onConfirmDelete: () => void;
}

const ExtensionCard: React.FC<ExtensionCardProps> = ({
  ext,
  bots,
  busy,
  expanded,
  logs,
  logsLoading,
  backups,
  backupsLoading,
  confirmingDelete,
  onToggleExpand,
  onToggleEnabled,
  onSaveScope,
  onSaveConfig,
  onLoadLogs,
  onLoadBackups,
  onRollback,
  onRequestDelete,
  onConfirmDelete,
}) => {
  const [scopeDraft, setScopeDraft] = useState<ExtensionScope>(() => ({
    scope: ext.scope.scope,
    bots: [...(ext.scope.bots ?? [])],
    deny: [...(ext.scope.deny ?? [])],
  }));
  const [configDraft, setConfigDraft] = useState<Record<string, unknown>>(() =>
    mergeConfigWithSchema(ext.configSchema, ext.config),
  );
  const [showLogs, setShowLogs] = useState(false);
  const [showBackups, setShowBackups] = useState(false);

  useEffect(() => {
    setScopeDraft({
      scope: ext.scope.scope,
      bots: [...(ext.scope.bots ?? [])],
      deny: [...(ext.scope.deny ?? [])],
    });
  }, [ext.scope]);

  useEffect(() => {
    setConfigDraft(mergeConfigWithSchema(ext.configSchema, ext.config));
  }, [ext.config, ext.configSchema]);

  // 「运行日志」不是一次性快照：面板展开期间按 EXTENSION_LOGS_POLL_MS 轮询，收起即停。
  // 回调用 ref 转一手 —— 上层传下来的是内联箭头（`() => onLoadLogs(ext.id)`），把它当依赖会让定时器
  // 在每次父组件重渲染时重建，轮询就变成「每渲染一次打一次」。
  const onLoadLogsRef = useRef(onLoadLogs);
  onLoadLogsRef.current = onLoadLogs;
  useEffect(() => {
    const visible = typeof document === 'undefined' ? undefined : document.visibilityState === 'visible';
    if (extensionLogsPollMs({ open: showLogs, visible }) === 0) return;
    onLoadLogsRef.current();
    const timer = window.setInterval(() => {
      const stillVisible = typeof document === 'undefined' ? undefined : document.visibilityState === 'visible';
      if (extensionLogsPollMs({ open: true, visible: stillVisible }) === 0) return;
      onLoadLogsRef.current();
    }, EXTENSION_LOGS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [showLogs]);

  const statusMeta = STATUS_BADGE[ext.status] ?? STATUS_BADGE.idle;

  const toggleBotInList = (field: 'bots' | 'deny', botId: string) => {
    setScopeDraft((prev) => {
      const current = new Set(prev[field] ?? []);
      if (current.has(botId)) current.delete(botId);
      else current.add(botId);
      return { ...prev, [field]: Array.from(current) };
    });
  };

  const handleToggleLogs = () => {
    setShowLogs((prev) => !prev);
  };

  const handleToggleBackups = () => {
    const next = !showBackups;
    setShowBackups(next);
    if (next && backups === undefined) onLoadBackups();
  };

  return (
    <div
      data-extension-card={ext.id}
      className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden"
    >
      {/* Summary row */}
      <div className="p-3 flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={onToggleExpand}
              className="flex items-center gap-1 text-left font-medium text-[13px] text-[var(--text-primary)] hover:underline cursor-pointer"
              aria-expanded={expanded}
            >
              {expanded ? (
                <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
              )}
              <span>{ext.name}</span>
            </button>
            <span className="font-mono text-[10.5px] px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-muted)]">
              {ext.id}@{ext.version}
            </span>
            {ext.builtin && (
              <span className="text-[10.5px] px-1.5 py-0.5 rounded border bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-500/25">
                内置
              </span>
            )}
            <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-secondary)]">
              {runtimeLabel(ext)}
            </span>
            <span className={`text-[10.5px] px-1.5 py-0.5 rounded border ${statusMeta.cls}`}>
              {statusMeta.label}
            </span>
          </div>

          {ext.description && (
            <p className="text-[11.5px] text-[var(--text-secondary)] leading-relaxed">{ext.description}</p>
          )}

          {/* Capability chips */}
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[10.5px] text-[var(--text-muted)]">
            <span>范围：{scopeSummary(ext.scope)}</span>
            {ext.tools.length > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
                工具 {ext.tools.length} 个
              </span>
            )}
            {ext.ui?.runtimeMetrics && (
              <span className="px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
                运行指标卡
              </span>
            )}
            {ext.ui?.messageFooter && (
              <span className="px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
                消息底栏
              </span>
            )}
            {ext.ui?.inspectorPanel && (
              <span className="px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
                工作台面板：{ext.ui.inspectorPanel.title}
              </span>
            )}
          </div>

          {ext.error && (
            <div
              role="alert"
              className="mt-1.5 px-2.5 py-1.5 rounded-md bg-rose-500/10 border border-rose-500/25 text-[11px] text-rose-700 dark:text-rose-300 font-mono break-all"
            >
              {ext.error}
            </div>
          )}
        </div>

        {/* Right controls */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={busy}
            onClick={onToggleEnabled}
            className={`px-2.5 py-1 rounded-md border text-[11.5px] font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
              ext.enabled
                ? 'border-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)] bg-[var(--accent-brand-soft)] text-[var(--text-primary)] hover:bg-[color-mix(in_srgb,var(--accent-brand)_18%,transparent)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
            }`}
          >
            {ext.enabled ? '已启用' : '启用'}
          </button>
          <button
            type="button"
            onClick={onToggleExpand}
            className="px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] whitespace-nowrap shrink-0 cursor-pointer transition-colors"
          >
            {expanded ? '收起' : '配置与日志'}
          </button>
        </div>
      </div>

      {/* Expanded management panel */}
      {expanded && (
        <div className="border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-elevated)_40%,transparent)] p-3 space-y-3.5 text-xs">
          {/* Tools list */}
          {ext.tools.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-[var(--text-secondary)]">暴露工具</div>
              <div className="grid gap-1.5">
                {ext.tools.map((tool) => (
                  <div
                    key={tool.fullName}
                    className="flex items-start justify-between gap-2 px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                  >
                    <div className="min-w-0">
                      <div className="font-mono text-[11px] text-[var(--text-primary)]">{tool.fullName}</div>
                      {tool.description && (
                        <div className="text-[11px] text-[var(--text-muted)] mt-0.5">{tool.description}</div>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {tool.deferred === false && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded border bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-500/25">
                          常驻
                        </span>
                      )}
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded border ${
                          tool.risk === 'write'
                            ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25'
                            : 'bg-[var(--bg-hover)] text-[var(--text-muted)] border-[var(--border-subtle)]'
                        }`}
                      >
                        {tool.risk === 'write' ? '写操作' : '只读'}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Scope editor */}
          <div className="space-y-2">
            <div className="text-[11px] font-medium text-[var(--text-secondary)]">生效范围</div>
            <div className="flex flex-wrap items-center gap-2">
              {(
                [
                  { value: 'global', label: '全部智能体' },
                  { value: 'selected', label: '仅指定智能体' },
                  { value: 'off', label: '关闭' },
                ] as const
              ).map((opt) => (
                <label
                  key={opt.value}
                  className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11.5px] text-[var(--text-primary)] cursor-pointer"
                >
                  <input
                    type="radio"
                    name={`ext-scope-${ext.id}`}
                    checked={scopeDraft.scope === opt.value}
                    onChange={() => setScopeDraft((prev) => ({ ...prev, scope: opt.value }))}
                    className="accent-[var(--accent-brand)]"
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>

            {scopeDraft.scope === 'selected' && bots.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {bots.map((bot) => {
                  const checked = (scopeDraft.bots ?? []).includes(bot.id);
                  return (
                    <label
                      key={bot.id}
                      className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleBotInList('bots', bot.id)}
                        className="rounded border-[var(--border-strong)] accent-[var(--accent-brand)]"
                      />
                      <span>{bot.name}</span>
                    </label>
                  );
                })}
              </div>
            )}

            {scopeDraft.scope === 'global' && bots.length > 0 && (
              <div className="space-y-1">
                <div className="text-[10.5px] text-[var(--text-muted)]">可选排除的智能体：</div>
                <div className="flex flex-wrap gap-1.5">
                  {bots.map((bot) => {
                    const excluded = (scopeDraft.deny ?? []).includes(bot.id);
                    return (
                      <label
                        key={bot.id}
                        className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={excluded}
                          onChange={() => toggleBotInList('deny', bot.id)}
                          className="rounded border-[var(--border-strong)] accent-[var(--accent-brand)]"
                        />
                        <span>排除 {bot.name}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            <div>
              <button
                type="button"
                disabled={busy}
                onClick={() => onSaveScope(scopeDraft)}
                className="px-2.5 py-1 rounded-md bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-[11px] font-medium hover:opacity-90 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                保存范围
              </button>
            </div>
          </div>

          {/* Dynamic configSchema editor */}
          {ext.configSchema && ext.configSchema.length > 0 && (
            <div className="space-y-2 pt-2 border-t border-[var(--border-subtle)]">
              <div className="text-[11px] font-medium text-[var(--text-secondary)]">扩展配置</div>
              <div className="space-y-2">
                {ext.configSchema.map((field) => {
                  const val = configDraft[field.key];
                  return (
                    <div key={field.key} className="space-y-1">
                      <label className="block text-[11.5px] font-medium text-[var(--text-primary)]">
                        {field.label}
                      </label>
                      {field.description && (
                        <p className="text-[10.5px] text-[var(--text-muted)]">{field.description}</p>
                      )}
                      {field.type === 'boolean' ? (
                        <label className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={Boolean(val)}
                            onChange={(e) =>
                              setConfigDraft((prev) => ({ ...prev, [field.key]: e.target.checked }))
                            }
                            className="rounded border-[var(--border-strong)] accent-[var(--accent-brand)]"
                          />
                          <span>{val ? '开启' : '关闭'}</span>
                        </label>
                      ) : field.type === 'select' ? (
                        <select
                          value={typeof val === 'string' ? val : String(field.default ?? '')}
                          onChange={(e) =>
                            setConfigDraft((prev) => ({ ...prev, [field.key]: e.target.value }))
                          }
                          className="w-full max-w-xs px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11.5px] text-[var(--text-primary)]"
                        >
                          {(field.options ?? []).map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      ) : field.type === 'number' ? (
                        <input
                          type="number"
                          value={typeof val === 'number' ? val : Number(field.default ?? 0)}
                          onChange={(e) =>
                            setConfigDraft((prev) => ({
                              ...prev,
                              [field.key]: e.target.value === '' ? 0 : Number(e.target.value),
                            }))
                          }
                          className="w-full max-w-xs px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11.5px] text-[var(--text-primary)]"
                        />
                      ) : (
                        <input
                          type="text"
                          value={typeof val === 'string' ? val : String(val ?? '')}
                          onChange={(e) =>
                            setConfigDraft((prev) => ({ ...prev, [field.key]: e.target.value }))
                          }
                          className="w-full max-w-md px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11.5px] text-[var(--text-primary)]"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => onSaveConfig(configDraft)}
                className="px-2.5 py-1 rounded-md bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-[11px] font-medium hover:opacity-90 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                保存配置
              </button>
            </div>
          )}

          {/* Action bar: logs, backups/rollback, export zip, soft-delete */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-subtle)]">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={handleToggleLogs}
                className="px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Terminal className="w-3 h-3" />
                <span>{showLogs ? '隐藏日志' : '运行日志'}</span>
              </button>
              <button
                type="button"
                onClick={handleToggleBackups}
                className="px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <History className="w-3 h-3" />
                <span>{showBackups ? '隐藏历史版本' : '历史备份与回滚'}</span>
              </button>
              <a
                href={exportExtensionUrl(ext.id)}
                download={`${ext.id}.zip`}
                className="px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] flex items-center gap-1 whitespace-nowrap shrink-0"
              >
                <Download className="w-3 h-3" />
                <span>导出 .zip</span>
              </a>
            </div>

            {ext.builtin ? (
              <span className="text-[11px] text-[var(--text-muted)]">
                内置扩展（可停用或配置，不可移除）
              </span>
            ) : confirmingDelete ? (
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-rose-600 dark:text-rose-400">
                  移入回收站（保留 7 天）？
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={onConfirmDelete}
                  className="px-2 py-1 rounded-md bg-rose-600 text-white text-[11px] font-medium hover:bg-rose-700 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  确认移除
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onRequestDelete(false)}
                  className="px-2 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] whitespace-nowrap shrink-0 cursor-pointer"
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => onRequestDelete(true)}
                className="px-2.5 py-1 rounded-md border border-rose-500/30 bg-rose-500/5 text-[11px] text-rose-600 dark:text-rose-400 hover:bg-rose-500/15 flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                <Trash2 className="w-3 h-3" />
                <span>移除</span>
              </button>
            )}
          </div>

          {/* Logs panel */}
          {showLogs && (
            <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">最近运行日志</span>
                <button
                  type="button"
                  disabled={logsLoading}
                  onClick={onLoadLogs}
                  className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${logsLoading ? 'animate-spin' : ''}`} />
                  <span>刷新</span>
                </button>
              </div>
              {logsLoading && !logs ? (
                <div className="text-[11px] text-[var(--text-muted)] py-2">读取日志中…</div>
              ) : !logs || logs.length === 0 ? (
                <div className="text-[11px] text-[var(--text-muted)] py-2">暂无日志输出。</div>
              ) : (
                <pre className="max-h-44 overflow-auto text-[10.5px] leading-relaxed font-mono text-[var(--text-secondary)] whitespace-pre-wrap break-all bg-[var(--bg-elevated)] p-2 rounded">
                  {logs.join('\n')}
                </pre>
              )}
            </div>
          )}

          {/* Backups & Rollback panel */}
          {showBackups && (
            <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                  历史备份（最多保留 3 份）
                </span>
                <button
                  type="button"
                  disabled={backupsLoading}
                  onClick={onLoadBackups}
                  className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${backupsLoading ? 'animate-spin' : ''}`} />
                  <span>刷新</span>
                </button>
              </div>
              {backupsLoading && !backups ? (
                <div className="text-[11px] text-[var(--text-muted)] py-2">读取备份列表中…</div>
              ) : !backups || backups.length === 0 ? (
                <div className="text-[11px] text-[var(--text-muted)] py-2">
                  暂无历史备份（升级或覆盖安装扩展后会自动留存上一版本）。
                </div>
              ) : (
                <div className="space-y-1.5">
                  {backups.map((b) => (
                    <div
                      key={b.stamp}
                      className="flex items-center justify-between gap-2 px-2 py-1.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)]"
                    >
                      <div className="min-w-0 font-mono text-[11px] text-[var(--text-secondary)]">
                        <span>{b.stamp}</span>
                        {b.version && (
                          <span className="ml-2 text-[var(--text-muted)]">v{b.version}</span>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onRollback(b.stamp)}
                        className="px-2 py-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>回滚到此版本</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

interface GitImportFormProps {
  importing: boolean;
  error?: string | null;
  onDismissError?: () => void;
  onSubmit: (input: { url: string; ref?: string; subpath?: string }) => void;
  onCancel: () => void;
}

const GitImportForm: React.FC<GitImportFormProps> = ({
  importing,
  error,
  onDismissError,
  onSubmit,
  onCancel,
}) => {
  const [url, setUrl] = useState('');
  const [ref, setRef] = useState('');
  const [subpath, setSubpath] = useState('');

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedUrl = url.trim();
    if (!trimmedUrl || importing) return;
    const trimmedRef = ref.trim();
    const trimmedSubpath = subpath.trim();
    onSubmit({
      url: trimmedUrl,
      ...(trimmedRef ? { ref: trimmedRef } : {}),
      ...(trimmedSubpath ? { subpath: trimmedSubpath } : {}),
    });
  };

  return (
    <form
      onSubmit={handleSubmit}
      data-git-import-form
      className="p-3 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] space-y-2.5 shadow-[var(--shadow-xs)]"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-medium text-[var(--text-primary)] flex items-center gap-1.5">
          <GitBranch className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
          <span>从 Git 仓库导入扩展</span>
        </div>
        <span className="text-[11px] text-[var(--text-muted)]">仅支持公开 https:// / http:// 地址（浅克隆）</span>
      </div>

      {error && (
        <div
          role="alert"
          data-git-import-error
          className="px-2.5 py-1.5 rounded-md border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300 text-[11px] flex items-center justify-between gap-2"
        >
          <span className="min-w-0 break-words">{error}</span>
          {onDismissError && (
            <button
              type="button"
              onClick={onDismissError}
              aria-label="关闭 Git 导入错误提示"
              className="shrink-0 rounded p-0.5 hover:bg-rose-500/15 cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      )}

      <div className="space-y-2">
        <div className="space-y-1">
          <label htmlFor="ext-git-url" className="block text-[11px] font-medium text-[var(--text-secondary)]">
            Git 仓库地址
          </label>
          <input
            id="ext-git-url"
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://github.com/owner/repo.git"
            disabled={importing}
            required
            className="w-full px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)] disabled:opacity-50"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div className="space-y-1">
            <label htmlFor="ext-git-ref" className="block text-[11px] font-medium text-[var(--text-secondary)]">
              分支 / Tag（可选）
            </label>
            <input
              id="ext-git-ref"
              type="text"
              value={ref}
              onChange={(e) => setRef(e.target.value)}
              placeholder="main"
              disabled={importing}
              className="w-full px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)] disabled:opacity-50"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="ext-git-subpath" className="block text-[11px] font-medium text-[var(--text-secondary)]">
              子目录（可选）
            </label>
            <input
              id="ext-git-subpath"
              type="text"
              value={subpath}
              onChange={(e) => setSubpath(e.target.value)}
              placeholder="extensions/my-ext"
              disabled={importing}
              className="w-full px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)] disabled:opacity-50"
            />
          </div>
        </div>
      </div>

      <div className="flex items-center justify-end gap-2 pt-0.5">
        <button
          type="button"
          onClick={onCancel}
          disabled={importing}
          className="px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
        >
          取消
        </button>
        <button
          type="submit"
          disabled={importing || !url.trim()}
          className="px-3 py-1 rounded-md bg-[var(--accent-brand)] hover:opacity-90 text-[var(--accent-brand-fg)] text-xs font-medium flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
        >
          {importing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          <span>{importing ? '导入中…' : '开始导入'}</span>
        </button>
      </div>
    </form>
  );
};

export const ExtensionsTabView: React.FC<ExtensionsTabViewProps> = ({
  extensions,
  bots,
  safeMode,
  loading,
  reloading,
  importing,
  importingSource = null,
  gitImportOpen = false,
  gitImportError = null,
  busyExtId,
  error,
  notice,
  expandedIds,
  logsByExtId,
  logsLoadingId,
  backupsByExtId,
  backupsLoadingId,
  confirmDeleteId,
  onReload,
  onTriggerImport,
  onToggleGitImport,
  onImportGit,
  onDismissGitError,
  onToggleExpand,
  onToggleEnabled,
  onSaveScope,
  onSaveConfig,
  onLoadLogs,
  onLoadBackups,
  onRollback,
  onRequestDelete,
  onConfirmDelete,
}) => {
  const anyImporting = importing || importingSource !== null;
  const importingZip = importingSource ? importingSource === 'zip' : importing;
  const importingGit = importingSource ? importingSource === 'git' : importing;

  return (
  <div className="space-y-3" data-extensions-tab>
    {/* Top Description & Action Header */}
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2.5 border-b border-[var(--border-subtle)]">
      <div>
        <h2 className="text-sm font-semibold text-[var(--text-primary)] tracking-tight flex items-center gap-1.5">
          <Puzzle className="w-4 h-4 text-[var(--text-secondary)]" />
          <span>功能扩展</span>
        </h2>
        <p className="text-[11.5px] text-[var(--text-muted)] mt-0.5 leading-relaxed">
          安装外部扩展包或让智能体为你定制新扩展：支持消息底栏指标、交互卡片、工作台面板与自定义工具。
        </p>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onReload}
          disabled={reloading || loading}
          className="p-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          title="重新扫描扩展目录"
          aria-label="重新扫描扩展目录"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${reloading ? 'animate-spin' : ''}`} />
        </button>
        {onToggleGitImport && (
          <button
            type="button"
            onClick={onToggleGitImport}
            disabled={anyImporting}
            aria-expanded={gitImportOpen}
            className="px-3 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] text-xs font-medium flex items-center gap-1.5 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {importingGit ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <GitBranch className="w-3.5 h-3.5" />}
            <span>{importingGit ? '导入中…' : '从 Git 导入'}</span>
          </button>
        )}
        <button
          type="button"
          onClick={onTriggerImport}
          disabled={anyImporting}
          className="px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] hover:opacity-90 text-[var(--accent-brand-fg)] text-xs font-medium flex items-center gap-1.5 shadow-[var(--shadow-xs)] transition-opacity disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
        >
          {importingZip ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
          <span>{importingZip ? '导入中…' : '导入 .zip'}</span>
        </button>
      </div>
    </div>

    {/* Collapsible Git URL import form */}
    {gitImportOpen && onImportGit && onToggleGitImport && (
      <GitImportForm
        importing={importingGit}
        error={gitImportError}
        onDismissError={onDismissGitError}
        onSubmit={onImportGit}
        onCancel={onToggleGitImport}
      />
    )}

    {/* Safe mode warning */}
    {safeMode && (
      <div
        role="status"
        data-extensions-safe-mode
        className="p-2.5 rounded-[var(--radius-lg)] bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/60 flex items-start gap-2 text-amber-800 dark:text-amber-300 text-xs"
      >
        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
        <div>
          <div className="font-medium">安全模式已开启（PI_BOT_SAFE_MODE=1）</div>
          <div className="text-[11px] opacity-90 mt-0.5">
            当前已跳过加载所有用户功能扩展，平台核心不受影响。排查完异常扩展后取消该环境变量重启即可恢复。
          </div>
        </div>
      </div>
    )}

    {/* Security & Approval boundary note */}
    <div className="px-3 py-2 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-elevated)_60%,transparent)] flex items-start gap-2 text-[11px] text-[var(--text-muted)] leading-relaxed">
      <Shield className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[var(--text-secondary)]" />
      <span>
        扩展在独立子进程中运行以保证平台稳定；Node 扩展代码以当前用户权限执行，请只安装信任来源或由你确认的扩展。扩展工具的审批行为遵循「安全」页签的全局预设（严格 / 标准 / 放行）。
      </span>
    </div>

    {/* Error & Notice alerts */}
    {error && (
      <div
        role="alert"
        className="p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-[var(--radius-lg)] flex items-center justify-between gap-2 text-red-700 dark:text-red-300 text-xs"
      >
        <div className="flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
        <button
          type="button"
          onClick={onReload}
          className="underline hover:no-underline font-medium text-xs shrink-0 cursor-pointer"
        >
          重试
        </button>
      </div>
    )}

    {notice && (
      <div
        role="status"
        className="p-2.5 bg-emerald-50 dark:bg-emerald-950/35 border border-emerald-200 dark:border-emerald-900/60 rounded-[var(--radius-lg)] flex items-center gap-2 text-emerald-700 dark:text-emerald-300 text-xs"
      >
        <CheckCircle2 className="w-4 h-4 shrink-0" />
        <span>{notice}</span>
      </div>
    )}

    {/* List / Loading / Empty */}
    {loading && extensions.length === 0 ? (
      <div className="py-10 flex items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
        <Loader2 className="w-4 h-4 animate-spin" />
        <span>正在读取功能扩展…</span>
      </div>
    ) : extensions.length === 0 ? (
      <div
        data-extensions-empty
        className="py-10 px-4 rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] text-center space-y-2"
      >
        <Puzzle className="w-6 h-6 mx-auto text-[var(--text-muted)] opacity-70" />
        <div className="text-xs font-medium text-[var(--text-primary)]">尚未安装任何功能扩展</div>
        <p className="text-[11.5px] text-[var(--text-muted)] max-w-md mx-auto leading-relaxed">
          你可以点击右上角「导入 .zip」或「从 Git 导入」安装外部扩展，也可以直接在对话中让智能体按你的想法编写并启用新扩展。
        </p>
      </div>
    ) : (
      <div className="space-y-2.5">
        {extensions.map((ext) => (
          <ExtensionCard
            key={ext.id}
            ext={ext}
            bots={bots}
            busy={busyExtId === ext.id}
            expanded={Boolean(expandedIds[ext.id])}
            logs={logsByExtId[ext.id]}
            logsLoading={logsLoadingId === ext.id}
            backups={backupsByExtId[ext.id]}
            backupsLoading={backupsLoadingId === ext.id}
            confirmingDelete={confirmDeleteId === ext.id}
            onToggleExpand={() => onToggleExpand(ext.id)}
            onToggleEnabled={() => onToggleEnabled(ext)}
            onSaveScope={(scope) => onSaveScope(ext.id, scope)}
            onSaveConfig={(config) => onSaveConfig(ext.id, config)}
            onLoadLogs={() => onLoadLogs(ext.id)}
            onLoadBackups={() => onLoadBackups(ext.id)}
            onRollback={(stamp) => onRollback(ext.id, stamp)}
            onRequestDelete={(confirm) => onRequestDelete(confirm ? ext.id : null)}
            onConfirmDelete={() => onConfirmDelete(ext.id)}
          />
        ))}
      </div>
    )}
  </div>
  );
};

export interface ExtensionsTabProps {
  bots?: BotConfig[];
}

export const ExtensionsTab: React.FC<ExtensionsTabProps> = ({ bots = [] }) => {
  const [extensions, setExtensionsState] = useState<ExtensionView[]>([]);
  const [safeMode, setSafeMode] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reloading, setReloading] = useState(false);
  const [importingSource, setImportingSource] = useState<'zip' | 'git' | null>(null);
  const [gitImportOpen, setGitImportOpen] = useState(false);
  const [gitImportError, setGitImportError] = useState<string | null>(null);
  const [busyExtId, setBusyExtId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [logsByExtId, setLogsByExtId] = useState<Record<string, string[] | undefined>>({});
  const [logsLoadingId, setLogsLoadingId] = useState<string | null>(null);
  const [backupsByExtId, setBackupsByExtId] = useState<Record<string, ExtensionBackupEntry[] | undefined>>({});
  const [backupsLoadingId, setBackupsLoadingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const syncList = useCallback((list: ExtensionView[]) => {
    setExtensionsState(list);
    setStoreExtensions(list);
  }, []);

  const load = useCallback(async () => {
    setError(null);
    try {
      const data = await fetchExtensions();
      syncList(data.extensions ?? []);
      setSafeMode(Boolean(data.safeMode));
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取功能扩展失败');
    } finally {
      setLoading(false);
    }
  }, [syncList]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleReload = useCallback(async () => {
    setReloading(true);
    setError(null);
    setNotice(null);
    try {
      const data = await reloadExtensions();
      syncList(data.extensions ?? []);
      setNotice('已重新扫描并同步功能扩展。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '重载扩展失败');
    } finally {
      setReloading(false);
    }
  }, [syncList]);

  const handleFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      setImportingSource('zip');
      setError(null);
      setNotice(null);
      try {
        const res = await importExtensionZip(file);
        const latest = await fetchExtensions();
        syncList(latest.extensions ?? []);
        setNotice(
          res.backupId
            ? `扩展「${res.id}」已更新安装（原版本已备份为 ${res.backupId}）。`
            : `扩展「${res.id}」已导入安装。`,
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : '导入扩展失败');
      } finally {
        setImportingSource(null);
      }
    },
    [syncList],
  );

  const handleImportGit = useCallback(
    async (input: { url: string; ref?: string; subpath?: string }) => {
      setImportingSource('git');
      setGitImportError(null);
      setNotice(null);
      try {
        const res = await importExtensionGit(input);
        const latest = await fetchExtensions();
        syncList(latest.extensions ?? []);
        setGitImportOpen(false);
        setNotice(
          res.backupId
            ? `扩展「${res.id}」已从 Git 更新安装（原版本已备份为 ${res.backupId}）。`
            : `扩展「${res.id}」已从 Git 仓库导入安装。`,
        );
      } catch (err) {
        setGitImportError(err instanceof Error ? err.message : '从 Git 导入扩展失败');
      } finally {
        setImportingSource(null);
      }
    },
    [syncList],
  );

  const handleToggleEnabled = useCallback(
    async (ext: ExtensionView) => {
      setBusyExtId(ext.id);
      setError(null);
      setNotice(null);
      try {
        const res = await updateExtensionState(ext.id, { enabled: !ext.enabled });
        setExtensionsState((prev) => {
          const next = prev.map((item) => (item.id === ext.id ? res.extension : item));
          setStoreExtensions(next);
          return next;
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : '切换扩展状态失败');
      } finally {
        setBusyExtId(null);
      }
    },
    [],
  );

  const handleSaveScope = useCallback(async (extId: string, scope: ExtensionScope) => {
    setBusyExtId(extId);
    setError(null);
    setNotice(null);
    try {
      const res = await updateExtensionState(extId, { scope });
      setExtensionsState((prev) => {
        const next = prev.map((item) => (item.id === extId ? res.extension : item));
        setStoreExtensions(next);
        return next;
      });
      setNotice(`已更新扩展「${extId}」的生效范围。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存生效范围失败');
    } finally {
      setBusyExtId(null);
    }
  }, []);

  const handleSaveConfig = useCallback(async (extId: string, config: Record<string, unknown>) => {
    setBusyExtId(extId);
    setError(null);
    setNotice(null);
    try {
      const res = await updateExtensionState(extId, { config });
      setExtensionsState((prev) => {
        const next = prev.map((item) => (item.id === extId ? res.extension : item));
        setStoreExtensions(next);
        return next;
      });
      setNotice(`已保存扩展「${extId}」的配置。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存扩展配置失败');
    } finally {
      setBusyExtId(null);
    }
  }, []);

  const handleLoadLogs = useCallback(async (extId: string) => {
    setLogsLoadingId(extId);
    try {
      const res = await fetchExtensionLogs(extId);
      setLogsByExtId((prev) => ({ ...prev, [extId]: res.logs ?? [] }));
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取扩展日志失败');
    } finally {
      setLogsLoadingId(null);
    }
  }, []);

  const handleLoadBackups = useCallback(async (extId: string) => {
    setBackupsLoadingId(extId);
    try {
      const res = await fetchExtensionBackups(extId);
      setBackupsByExtId((prev) => ({ ...prev, [extId]: res.backups ?? [] }));
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取扩展备份失败');
    } finally {
      setBackupsLoadingId(null);
    }
  }, []);

  const handleRollback = useCallback(
    async (extId: string, stamp?: string) => {
      setBusyExtId(extId);
      setError(null);
      setNotice(null);
      try {
        const res = await rollbackExtension(extId, stamp);
        const latest = await fetchExtensions();
        syncList(latest.extensions ?? []);
        const bRes = await fetchExtensionBackups(extId).catch(() => null);
        if (bRes) setBackupsByExtId((prev) => ({ ...prev, [extId]: bRes.backups ?? [] }));
        setNotice(`扩展「${extId}」已回滚至备份 ${res.restoredFrom ?? stamp ?? '最近版本'}。`);
      } catch (err) {
        setError(err instanceof Error ? err.message : '回滚扩展失败');
      } finally {
        setBusyExtId(null);
      }
    },
    [syncList],
  );

  const handleConfirmDelete = useCallback(
    async (extId: string) => {
      setBusyExtId(extId);
      setError(null);
      setNotice(null);
      try {
        await deleteExtension(extId);
        setConfirmDeleteId(null);
        setExtensionsState((prev) => {
          const next = prev.filter((item) => item.id !== extId);
          setStoreExtensions(next);
          return next;
        });
        setNotice(`扩展「${extId}」已移入回收站（保留 7 天）。`);
      } catch (err) {
        setError(err instanceof Error ? err.message : '移除扩展失败');
      } finally {
        setBusyExtId(null);
      }
    },
    [],
  );

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept=".zip,application/zip"
        className="hidden"
        onChange={(e) => void handleFileChange(e)}
      />
      <ExtensionsTabView
        extensions={extensions}
        bots={bots}
        safeMode={safeMode}
        loading={loading}
        reloading={reloading}
        importing={importingSource !== null}
        importingSource={importingSource}
        gitImportOpen={gitImportOpen}
        gitImportError={gitImportError}
        busyExtId={busyExtId}
        error={error}
        notice={notice}
        expandedIds={expandedIds}
        logsByExtId={logsByExtId}
        logsLoadingId={logsLoadingId}
        backupsByExtId={backupsByExtId}
        backupsLoadingId={backupsLoadingId}
        confirmDeleteId={confirmDeleteId}
        onReload={() => void handleReload()}
        onTriggerImport={() => fileInputRef.current?.click()}
        onToggleGitImport={() => {
          setGitImportOpen((prev) => !prev);
          setGitImportError(null);
        }}
        onImportGit={(input) => void handleImportGit(input)}
        onDismissGitError={() => setGitImportError(null)}
        onToggleExpand={(extId) => setExpandedIds((prev) => ({ ...prev, [extId]: !prev[extId] }))}
        onToggleEnabled={(ext) => void handleToggleEnabled(ext)}
        onSaveScope={(extId, scope) => void handleSaveScope(extId, scope)}
        onSaveConfig={(extId, config) => void handleSaveConfig(extId, config)}
        onLoadLogs={(extId) => void handleLoadLogs(extId)}
        onLoadBackups={(extId) => void handleLoadBackups(extId)}
        onRollback={(extId, stamp) => void handleRollback(extId, stamp)}
        onRequestDelete={setConfirmDeleteId}
        onConfirmDelete={(extId) => void handleConfirmDelete(extId)}
      />
    </>
  );
};

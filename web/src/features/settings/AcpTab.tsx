import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  BarChart3,
  Bot,
  Check,
  KeyRound,
  Loader2,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  Shield,
  Terminal,
  Trash2,
} from 'lucide-react';
import {
  AcpUsageQuota,
  clearAcpUsageCache,
  triggerAcpUsageFetch,
  useAcpUsageState,
} from '../../components/AcpUsageQuota';
import { setAcpAgents } from '../../app/appStore';
import {
  deleteAcpAgent,
  listAcpAgents,
  logoutAcpAuth,
  setAcpAgentEnabled,
  testAcpAgent,
  upsertAcpAgent,
} from '../../lib/api';
import { useI18n, type MessageKey } from '../../lib/i18n';
import type { AcpAgentStatus, AcpPermissionMode } from '../../types';
import { Switch } from '../../ui/Switch';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { AcpAuthModal } from './AcpAuthModal';
import { EditAcpModal } from './EditAcpModal';
import { getAcpPresets, type AcpPreset } from './acp/presets';

export interface AcpTestResult {
  ok: boolean;
  msg: string;
}

const PERMISSION_LABEL_KEY: Record<AcpPermissionMode, MessageKey> = {
  follow_policy: 'acp.perm.follow_policy',
  ask: 'acp.perm.ask',
  auto_allow: 'acp.perm.auto_allow',
  read_only: 'acp.perm.read_only',
  deny_all: 'acp.perm.deny_all',
  workspace_edits: 'acp.perm.workspace_edits',
};

const AcpCardUsageButton: React.FC<{ agentId: string }> = ({ agentId }) => {
  const { t } = useI18n();
  const { loading } = useAcpUsageState(agentId);
  return (
    <button
      type="button"
      onClick={() => void triggerAcpUsageFetch(agentId)}
      disabled={loading}
      aria-label={t('acp.quotaAria')}
      title={t('acp.quotaAria')}
      className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer"
    >
      {loading ? (
        <Loader2 className="w-3 h-3 animate-spin" />
      ) : (
        <BarChart3 className="w-3 h-3" />
      )}
      <span>{t('acp.quotaBtn')}</span>
    </button>
  );
};

export interface AcpTabViewProps {
  agents: AcpAgentStatus[];
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  testingId: string | null;
  togglingId?: string | null;
  logoutId?: string | null;
  addingPresetId?: string | null;
  testResultMsg: Record<string, AcpTestResult | undefined>;
  onRefresh: () => void;
  onAdd: (preset?: AcpPreset) => void;
  onQuickAdd?: (preset: AcpPreset) => void;
  onEdit: (agent: AcpAgentStatus) => void;
  onDelete: (agent: AcpAgentStatus) => void;
  onTest: (agent: AcpAgentStatus) => void;
  onToggleEnabled: (agent: AcpAgentStatus) => void;
  onAuthLogin: (agent: AcpAgentStatus) => void;
  onAuthLogout: (agent: AcpAgentStatus) => void;
}

export const AcpTabView: React.FC<AcpTabViewProps> = ({
  agents,
  loading,
  refreshing,
  error,
  testingId,
  togglingId,
  logoutId,
  addingPresetId,
  testResultMsg,
  onRefresh,
  onAdd,
  onQuickAdd,
  onEdit,
  onDelete,
  onTest,
  onToggleEnabled,
  onAuthLogin,
  onAuthLogout,
}) => {
  const { t } = useI18n();
  const presets = getAcpPresets();
  return (
  <div className="space-y-3">
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2.5 border-b border-[var(--border-subtle)]">
      <div>
        <h2 className="text-sm font-semibold text-[var(--text-primary)] tracking-tight flex items-center gap-1.5">
          <Bot className="w-4 h-4 text-[var(--text-secondary)]" />
          <span>{t('acp.title')}</span>
        </h2>
        <p className="text-[11.5px] text-[var(--text-muted)] mt-0.5 leading-relaxed">
          {t('acp.subtitle')}
        </p>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing || loading}
          className="p-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          title={t('acp.refreshList')}
          aria-label={t('acp.refreshList')}
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
        </button>
        <button
          type="button"
          onClick={() => onAdd()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 transition-opacity whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>{t('acp.addAgent')}</span>
        </button>
      </div>
    </div>

    {error && (
      <div
        role="alert"
        className="p-2.5 rounded-[var(--radius-md)] bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/60 flex items-start gap-2 text-rose-700 dark:text-rose-300 text-xs"
      >
        <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-500" />
        <span>{error}</span>
      </div>
    )}

    {/*
      信任模型：外部 ACP 智能体不是沙箱。外部 CLI 以当前用户身份跑，读写与联网都绕过平台的 fs/shell 与凭据隔离，所以在入口
      就把话说清楚；默认通常需要审批，是否放行由安全策略决定（open 预设、Bot 显式允许、后台 auto_allow、自动模式或「始终允许」等可能自动放行）。
    */}
    <div className="p-2.5 rounded-[var(--radius-md)] bg-amber-50 dark:bg-amber-950/30 border border-amber-200/70 dark:border-amber-900/50 flex items-start gap-2 text-amber-800 dark:text-amber-300 text-[11px] leading-relaxed">
      <Shield className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
      <span>{t('acp.trustWarning')}</span>
    </div>

    {loading ? (
      <div className="py-10 flex items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
        <Loader2 className="w-4 h-4 animate-spin" />
        <span>{t('acp.loading')}</span>
      </div>
    ) : agents.length === 0 ? (
      <div className="rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-4 space-y-3">
        <div className="text-center space-y-1">
          <p className="text-xs font-medium text-[var(--text-primary)]">{t('acp.emptyTitle')}</p>
          <p className="text-[11px] text-[var(--text-muted)]">
            {t('acp.emptyDesc')}
          </p>
        </div>

        <div className="space-y-2">
          {presets.map((preset) => {
            const isAdding = addingPresetId === preset.id;
            return (
              <div
                key={preset.id}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-3 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-xs font-semibold text-[var(--text-primary)]">
                      {preset.name}
                    </span>
                    {preset.recommended && (
                      <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[color-mix(in_srgb,var(--accent-brand)_12%,transparent)] text-[var(--accent-brand)]">
                        {t('acp.auth.recommended')}
                      </span>
                    )}
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-surface-2)] text-[var(--text-muted)]">
                      {preset.command} {preset.args.join(' ')}
                    </span>
                  </div>
                  <p className="text-[11px] text-[var(--text-muted)] truncate sm:whitespace-normal">
                    {preset.description}
                  </p>
                </div>

                <button
                  type="button"
                  disabled={Boolean(addingPresetId)}
                  onClick={() => (onQuickAdd ? onQuickAdd(preset) : onAdd(preset))}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-[11px] font-medium hover:opacity-90 disabled:opacity-50 transition-opacity whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {isAdding ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Plus className="w-3 h-3" />
                  )}
                  <span>{isAdding ? t('acp.adding') : t('acp.quickAdd')}</span>
                </button>
              </div>
            );
          })}
        </div>
      </div>
    ) : (
      <div className="space-y-2.5">
        {agents.map((agent) => {
          const enabled = agent.enabled !== false;
          const isTesting = testingId === agent.id;
          const isToggling = togglingId === agent.id;
          const isLoggingOut = logoutId === agent.id;
          const isReady =
            enabled && agent.authenticated === true && agent.connected && !agent.needsAuth;
          const testResult = testResultMsg[agent.id];
          const visibleTestResult =
            testResult && !(isReady && !testResult.ok) ? testResult : undefined;
          const cmdLine = [agent.command, ...agent.args].join(' ');

          return (
            <article
              key={agent.id}
              className={`rounded-[var(--radius-lg)] border border-[var(--border-subtle)] px-3 py-2.5 shadow-[var(--shadow-xs)] transition-colors ${
                enabled
                  ? 'bg-[var(--bg-elevated)] hover:border-[var(--border-strong)]'
                  : 'bg-[var(--bg-elevated)] opacity-60'
              }`}
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <Terminal className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                    <span className="font-semibold text-xs text-[var(--text-primary)] truncate">
                      {agent.name}
                    </span>
                    <span className="px-1.5 py-0.5 rounded bg-[var(--bg-surface-2)] text-[10px] font-mono text-[var(--text-secondary)]">
                      {agent.id}
                    </span>

                    {!enabled ? (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-muted)] border border-[var(--border-subtle)]">
                        <span className="w-1.5 h-1.5 rounded-full bg-[var(--border-strong)]" />
                        <span>{t('acp.badgeDisabled')}</span>
                      </span>
                    ) : agent.needsAuth ? (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-amber-50 text-amber-700 border border-amber-200/70 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800/60">
                        <KeyRound className="w-2.5 h-2.5" />
                        <span>{t('acp.badgeNeedsAuth')}</span>
                      </span>
                    ) : agent.authenticated === true && agent.connected ? (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/70 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                        <span>{t('acp.badgeReady')}</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-muted)] border border-[var(--border-subtle)]">
                        <span className="w-1.5 h-1.5 rounded-full bg-[var(--border-strong)]" />
                        <span>{agent.error ? t('acp.badgeErr') : t('acp.badgeUnchecked')}</span>
                      </span>
                    )}

                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)]">
                      <Shield className="w-2.5 h-2.5" />
                      <span>{t(PERMISSION_LABEL_KEY[agent.permissionMode])}</span>
                    </span>
                  </div>

                  <p className="text-[11px] font-mono text-[var(--text-muted)] truncate">{cmdLine}</p>
                  {agent.description && (
                    <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
                      {agent.description}
                    </p>
                  )}

                  {(agent.agentInfo?.version || agent.models.length > 0) && (
                    <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                      {agent.agentInfo?.version && (
                        <span className="text-[10px] text-[var(--text-muted)]">
                          {t('acp.versionLabel', { ver: agent.agentInfo.version })}
                        </span>
                      )}
                      {agent.models.slice(0, 4).map((m) => (
                        <span
                          key={m.id}
                          className="px-1.5 py-0.5 rounded bg-[var(--bg-surface-2)] text-[10px] font-mono text-[var(--text-secondary)]"
                        >
                          {m.id}
                        </span>
                      ))}
                      {agent.models.length > 4 && (
                        <span className="text-[10px] text-[var(--text-muted)]">
                          {t('acp.moreModels', { count: agent.models.length - 4 })}
                        </span>
                      )}
                    </div>
                  )}

                  {visibleTestResult && (
                    <p
                      className={`text-[11px] flex items-center gap-1 ${
                        visibleTestResult.ok
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-amber-600 dark:text-amber-400'
                      }`}
                    >
                      {visibleTestResult.ok ? (
                        <Check className="w-3 h-3 shrink-0" />
                      ) : (
                        <AlertCircle className="w-3 h-3 shrink-0" />
                      )}
                      <span>{visibleTestResult.msg}</span>
                    </p>
                  )}

                  {!visibleTestResult && agent.error && (
                    <p className="text-[11px] text-amber-600 dark:text-amber-400 break-all">
                      {agent.error}
                    </p>
                  )}

                  {enabled && agent.needsAuth && !visibleTestResult && !agent.error && (
                    <p className="text-[11px] text-amber-600 dark:text-amber-400">
                      {t('acp.needLoginHint')}
                    </p>
                  )}

                  {isReady && agent.supportsUsage !== false && (
                    <AcpUsageQuota agentId={agent.id} variant="card" />
                  )}
                </div>

                <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                  <Switch
                    checked={enabled}
                    disabled={isToggling}
                    onCheckedChange={() => onToggleEnabled(agent)}
                    aria-label={t(enabled ? 'acp.toggleDisable' : 'acp.toggleEnable', { name: agent.name })}
                  />
                  {enabled && (!isReady || agent.authMethods.length > 0) && (
                    <button
                      type="button"
                      onClick={() => onAuthLogin(agent)}
                      className={
                        agent.needsAuth
                          ? 'inline-flex items-center gap-1 px-2.5 py-1 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-[11px] font-medium hover:opacity-90 cursor-pointer'
                          : 'inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer'
                      }
                    >
                      <KeyRound className="w-3 h-3" />
                      <span>
                        {agent.needsAuth
                          ? t('acp.authBtn')
                          : agent.authenticated === true
                            ? t('acp.reauthBtn')
                            : t('acp.authBtn')}
                      </span>
                    </button>
                  )}
                  {enabled && agent.authenticated === true && agent.supportsLogout && (
                    <button
                      type="button"
                      onClick={() => onAuthLogout(agent)}
                      disabled={isLoggingOut}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                      title={t('acp.logoutTitle')}
                    >
                      {isLoggingOut ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <LogOut className="w-3 h-3" />
                      )}
                      <span>{t('acp.logoutBtn')}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onTest(agent)}
                    disabled={!enabled || isTesting}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer"
                  >
                    {isTesting ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3 h-3" />
                    )}
                    <span>{t('acp.testBtn')}</span>
                  </button>
                  {isReady && agent.supportsUsage !== false && (
                    <AcpCardUsageButton agentId={agent.id} />
                  )}
                  <button
                    type="button"
                    onClick={() => onEdit(agent)}
                    aria-label={t('acp.editAria', { name: agent.name })}
                    className="p-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <Pencil className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onDelete(agent)}
                    aria-label={t('acp.deleteAria', { name: agent.name })}
                    className="p-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-rose-600 hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              </div>
            </article>
          );
        })}

        {(() => {
          const configuredSet = new Set(agents.map((a) => a.id));
          const remainingPresets = presets.filter((preset) => !configuredSet.has(preset.id));
          if (remainingPresets.length === 0) return null;
          return (
            <div className="pt-1 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3 py-2">
              <span className="text-[11px] text-[var(--text-muted)]">{t('acp.morePresets')}</span>
              <div className="flex items-center gap-1.5 flex-wrap">
                {remainingPresets.map((preset) => {
                  const isAdding = addingPresetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      disabled={Boolean(addingPresetId)}
                      onClick={() => (onQuickAdd ? onQuickAdd(preset) : onAdd(preset))}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                    >
                      {isAdding ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Plus className="w-3 h-3" />
                      )}
                      <span>{isAdding ? t('acp.adding') : preset.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })()}
      </div>
    )}
  </div>
  );
};

export const AcpTab: React.FC = () => {
  const { t } = useI18n();
  const [agents, setAgents] = useState<AcpAgentStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [logoutId, setLogoutId] = useState<string | null>(null);
  const [addingPresetId, setAddingPresetId] = useState<string | null>(null);
  const [testResultMsg, setTestResultMsg] = useState<Record<string, AcpTestResult | undefined>>({});

  const [editOpen, setEditOpen] = useState(false);
  const [editingAgent, setEditingAgent] = useState<AcpAgentStatus | null>(null);
  const [initialPreset, setInitialPreset] = useState<AcpPreset | null>(null);
  const [authAgent, setAuthAgent] = useState<AcpAgentStatus | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [deletingAgent, setDeletingAgent] = useState<AcpAgentStatus | null>(null);

  const configuredIds = useMemo(() => new Set(agents.map((a) => a.id)), [agents]);

  useEffect(() => {
    if (!loading) {
      setAcpAgents(agents);
    }
  }, [loading, agents]);

  const clearTestResult = useCallback((agentId: string) => {
    setTestResultMsg((prev) => {
      if (!(agentId in prev)) return prev;
      const next = { ...prev };
      delete next[agentId];
      return next;
    });
  }, []);

  const load = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const list = await listAcpAgents();
      setAgents(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('acp.loadErr'));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  const probeAgentById = useCallback(async (agentId: string) => {
    try {
      const res = await testAcpAgent(agentId);
      if (res.status) {
        setAgents((prev) => prev.map((item) => (item.id === agentId ? res.status! : item)));
      }
      setTestResultMsg((prev) => ({
        ...prev,
        [agentId]: res.ok
          ? {
              ok: true,
              msg: t('acp.testOk', { count: res.status?.models.length ?? 0 }),
            }
          : res.status?.needsAuth
            ? {
                ok: false,
                msg: t('acp.testNeedAuth'),
              }
            : {
                ok: false,
                msg: res.error || t('acp.probeFail'),
              },
      }));
    } catch (err) {
      setTestResultMsg((prev) => ({
        ...prev,
        [agentId]: {
          ok: false,
          msg: err instanceof Error ? err.message : t('acp.testFail'),
        },
      }));
    }
  }, []);

  const handleTest = async (agent: AcpAgentStatus) => {
    clearTestResult(agent.id);
    setTestingId(agent.id);
    try {
      await probeAgentById(agent.id);
    } finally {
      setTestingId(null);
    }
  };

  const handleQuickAdd = async (preset: AcpPreset) => {
    setAddingPresetId(preset.id);
    setError(null);
    try {
      await upsertAcpAgent(preset.id, {
        name: preset.name,
        description: preset.description,
        command: preset.command,
        args: [...preset.args],
        permissionMode: preset.permissionMode,
        timeoutSec: 600,
      });
      await load(true);
      await probeAgentById(preset.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('acp.addFail'));
    } finally {
      setAddingPresetId(null);
    }
  };

  const handleToggleEnabled = async (agent: AcpAgentStatus) => {
    clearTestResult(agent.id);
    setTogglingId(agent.id);
    try {
      const res = await setAcpAgentEnabled(agent.id, agent.enabled === false);
      setAgents((prev) => prev.map((item) => (item.id === agent.id ? res.agent : item)));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('acp.toggleFail'));
    } finally {
      setTogglingId(null);
    }
  };

  const handleAuthLogout = async (agent: AcpAgentStatus) => {
    setLogoutId(agent.id);
    try {
      const res = await logoutAcpAuth(agent.id);
      clearAcpUsageCache(agent.id);
      setAgents((prev) => prev.map((item) => (item.id === agent.id ? res.status : item)));
      setTestResultMsg((prev) => ({
        ...prev,
        [agent.id]: { ok: false, msg: t('acp.logoutMsg') },
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('acp.logoutFail'));
    } finally {
      setLogoutId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deletingAgent) return;
    const target = deletingAgent;
    setDeletingAgent(null);
    try {
      await deleteAcpAgent(target.id);
      clearTestResult(target.id);
      clearAcpUsageCache(target.id);
      setAgents((prev) => prev.filter((item) => item.id !== target.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('acp.delFail'));
    }
  };

  return (
    <>
      <AcpTabView
        agents={agents}
        loading={loading}
        refreshing={refreshing}
        error={error}
        testingId={testingId}
        togglingId={togglingId}
        logoutId={logoutId}
        addingPresetId={addingPresetId}
        testResultMsg={testResultMsg}
        onRefresh={() => void load(true)}
        onAdd={(preset) => {
          setEditingAgent(null);
          setInitialPreset(preset ?? null);
          setEditOpen(true);
        }}
        onQuickAdd={(preset) => void handleQuickAdd(preset)}
        onEdit={(agent) => {
          setEditingAgent(agent);
          setInitialPreset(null);
          setEditOpen(true);
        }}
        onDelete={(agent) => setDeletingAgent(agent)}
        onTest={(agent) => void handleTest(agent)}
        onToggleEnabled={(agent) => void handleToggleEnabled(agent)}
        onAuthLogin={(agent) => {
          setAuthAgent(agent);
          setAuthOpen(true);
        }}
        onAuthLogout={(agent) => void handleAuthLogout(agent)}
      />

      <EditAcpModal
        open={editOpen}
        onOpenChange={setEditOpen}
        agent={editingAgent}
        initialPreset={initialPreset}
        configuredIds={configuredIds}
        onSaved={async (savedId) => {
          await load(true);
          if (savedId) void probeAgentById(savedId);
        }}
      />

      <AcpAuthModal
        open={authOpen}
        onOpenChange={setAuthOpen}
        agent={authAgent}
        onAuthorized={async (authorizedId) => {
          const targetId = authorizedId ?? authAgent?.id;
          if (targetId) clearTestResult(targetId);
          await load(true);
        }}
      />

      <ConfirmDialog
        open={Boolean(deletingAgent)}
        onOpenChange={(next) => {
          if (!next) setDeletingAgent(null);
        }}
        title={t('acp.delTitle')}
        description={t('acp.delDesc', { name: deletingAgent?.name ?? '' })}
        confirmText={t('common.confirmDelete')}
        variant="danger"
        onConfirm={() => void confirmDelete()}
      />
    </>
  );
};

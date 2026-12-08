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
import type { AcpAgentStatus, AcpPermissionMode } from '../../types';
import { Switch } from '../../ui/Switch';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { AcpAuthModal } from './AcpAuthModal';
import { EditAcpModal } from './EditAcpModal';
import { ACP_PRESETS, type AcpPreset } from './acp/presets';

export interface AcpTestResult {
  ok: boolean;
  msg: string;
}

const PERMISSION_LABEL: Record<AcpPermissionMode, string> = {
  follow_policy: '跟随平台策略',
  ask: '每次询问',
  auto_allow: '自动允许',
  read_only: '仅只读',
  deny_all: '全部拒绝',
};

const AcpCardUsageButton: React.FC<{ agentId: string }> = ({ agentId }) => {
  const { loading } = useAcpUsageState(agentId);
  return (
    <button
      type="button"
      onClick={() => void triggerAcpUsageFetch(agentId)}
      disabled={loading}
      aria-label="查看订阅额度"
      title="查看订阅额度"
      className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer"
    >
      {loading ? (
        <Loader2 className="w-3 h-3 animate-spin" />
      ) : (
        <BarChart3 className="w-3 h-3" />
      )}
      <span>额度</span>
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
}) => (
  <div className="space-y-3">
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2.5 border-b border-[var(--border-subtle)]">
      <div>
        <h2 className="text-sm font-semibold text-[var(--text-primary)] tracking-tight flex items-center gap-1.5">
          <Bot className="w-4 h-4 text-[var(--text-secondary)]" />
          <span>外部智能体 (ACP)</span>
        </h2>
        <p className="text-[11.5px] text-[var(--text-muted)] mt-0.5 leading-relaxed">
          通过 Agent Client Protocol 挂载官方编码智能体（如 Google Antigravity、OpenAI Codex、CodeBuddy Code），Bot 可将复杂编码任务整体委派给它执行。
        </p>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing || loading}
          className="p-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          title="刷新智能体列表"
          aria-label="刷新智能体列表"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
        </button>
        <button
          type="button"
          onClick={() => onAdd()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 transition-opacity whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>添加智能体</span>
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
      信任模型：ACP 委派不是沙箱。外部 CLI 以当前用户身份跑，读写与联网都绕过平台的 fs/shell 与凭据隔离，所以在入口
      就把话说清楚；真正的门是每次委派都要用户审批（`acp.delegate` 永远 ask）。
    */}
    <div className="p-2.5 rounded-[var(--radius-md)] bg-amber-50 dark:bg-amber-950/30 border border-amber-200/70 dark:border-amber-900/50 flex items-start gap-2 text-amber-800 dark:text-amber-300 text-[11px] leading-relaxed">
      <Shield className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
      <span>
        委派是高信任操作：外部智能体以<strong className="font-semibold">当前用户身份</strong>在本机运行，能读写文件、执行命令、访问网络，不受平台沙箱与凭据隔离保护；每次委派都需要你审批。请不要把密钥、令牌或私密数据写进委派内容；一份个人授权（如 Antigravity）只供一个用户使用，不要多人共享或转作通用模型代理。
      </span>
    </div>

    {loading ? (
      <div className="py-10 flex items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
        <Loader2 className="w-4 h-4 animate-spin" />
        <span>读取外部 ACP 智能体配置…</span>
      </div>
    ) : agents.length === 0 ? (
      <div className="rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-4 space-y-3">
        <div className="text-center space-y-1">
          <p className="text-xs font-medium text-[var(--text-primary)]">尚未接入外部 ACP 智能体</p>
          <p className="text-[11px] text-[var(--text-muted)]">
            点击下方官方预设即可一键接入，接入后按提示点「授权登录」即可使用；也可点右上角自定义配置。
          </p>
        </div>

        <div className="space-y-2">
          {ACP_PRESETS.map((preset) => {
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
                        推荐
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
                  <span>{isAdding ? '添加中…' : '一键添加'}</span>
                </button>
              </div>
            );
          })}
        </div>
      </div>
    ) : (
      <div className="space-y-2">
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
                  ? 'bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                  : 'bg-[var(--bg-surface-2)] opacity-80'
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
                        <span>已禁用</span>
                      </span>
                    ) : agent.needsAuth ? (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-amber-50 text-amber-700 border border-amber-200/70 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800/60">
                        <KeyRound className="w-2.5 h-2.5" />
                        <span>待授权</span>
                      </span>
                    ) : agent.authenticated === true && agent.connected ? (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/70 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                        <span>已就绪</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-muted)] border border-[var(--border-subtle)]">
                        <span className="w-1.5 h-1.5 rounded-full bg-[var(--border-strong)]" />
                        <span>{agent.error ? '连接异常' : '未检测'}</span>
                      </span>
                    )}

                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)]">
                      <Shield className="w-2.5 h-2.5" />
                      <span>{PERMISSION_LABEL[agent.permissionMode]}</span>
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
                          版本 {agent.agentInfo.version}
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
                          +{agent.models.length - 4} 个模型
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
                      需要登录账号后才能委派任务，请点击右侧「授权登录」。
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
                    aria-label={`${enabled ? '禁用' : '启用'} ${agent.name}`}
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
                          ? '授权登录'
                          : agent.authenticated === true
                            ? '重新授权'
                            : '授权登录'}
                      </span>
                    </button>
                  )}
                  {enabled && agent.authenticated === true && agent.supportsLogout && (
                    <button
                      type="button"
                      onClick={() => onAuthLogout(agent)}
                      disabled={isLoggingOut}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                      title="退出登录"
                    >
                      {isLoggingOut ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <LogOut className="w-3 h-3" />
                      )}
                      <span>退出</span>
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
                    <span>测试</span>
                  </button>
                  {isReady && agent.supportsUsage !== false && (
                    <AcpCardUsageButton agentId={agent.id} />
                  )}
                  <button
                    type="button"
                    onClick={() => onEdit(agent)}
                    aria-label={`编辑 ${agent.name}`}
                    className="p-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <Pencil className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onDelete(agent)}
                    aria-label={`删除 ${agent.name}`}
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
          const remainingPresets = ACP_PRESETS.filter((preset) => !configuredSet.has(preset.id));
          if (remainingPresets.length === 0) return null;
          return (
            <div className="pt-1 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3 py-2">
              <span className="text-[11px] text-[var(--text-muted)]">还可快速接入官方预设：</span>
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
                      <span>{isAdding ? '添加中…' : preset.name}</span>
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

export const AcpTab: React.FC = () => {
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
      setError(err instanceof Error ? err.message : '读取 ACP 智能体列表失败');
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
              msg: `连接成功（${res.status?.models.length ?? 0} 个可用模型）`,
            }
          : res.status?.needsAuth
            ? {
                ok: false,
                msg: '已接入，请点击「授权登录」完成账号登录',
              }
            : {
                ok: false,
                msg: res.error || '探测未通过',
              },
      }));
    } catch (err) {
      setTestResultMsg((prev) => ({
        ...prev,
        [agentId]: {
          ok: false,
          msg: err instanceof Error ? err.message : '测试连接失败',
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
      setError(err instanceof Error ? err.message : '添加 ACP 智能体失败');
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
      setError(err instanceof Error ? err.message : '切换状态失败');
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
        [agent.id]: { ok: false, msg: '已退出登录，如需使用请重新授权' },
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : '退出登录失败');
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
      setError(err instanceof Error ? err.message : '删除 ACP 智能体失败');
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
        title="删除 ACP 智能体"
        description={`确定要移除外部智能体「${deletingAgent?.name ?? ''}」吗？此操作不会删除外部 CLI 本身的账号登录态。`}
        confirmText="确认删除"
        variant="danger"
        onConfirm={() => void confirmDelete()}
      />
    </>
  );
};

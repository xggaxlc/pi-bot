import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Folder,
  Loader2,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
} from 'lucide-react';
import {
  acceptEnvironment,
  deleteEnvironment,
  listEnvironments,
  probeEnvironment,
  upsertEnvironment,
} from '../../lib/api';
import type { EnvironmentProbeResult, RemoteEnvironment } from '../../types';
import { Switch } from '../../ui/Switch';
import { getIntlLocale, resolveLocalizedText, useI18n, type LocalizedText } from '../../lib/i18n';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { EditEnvironmentModal } from './EditEnvironmentModal';

export const EnvironmentsTab: React.FC = () => {
  const { t } = useI18n();
  const [environments, setEnvironments] = useState<RemoteEnvironment[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<LocalizedText | null>(null);

  // 维护每台机器正在执行探测的 AbortController
  const probeControllersRef = useRef<Map<string, AbortController>>(new Map());

  // 取消并彻底清理指定机器的探活请求与状态
  const cancelProbeFor = useCallback((envId: string) => {
    const controller = probeControllersRef.current.get(envId);
    if (controller) {
      controller.abort();
      probeControllersRef.current.delete(envId);
    }
    setProbeResults((prev) => {
      if (!(envId in prev)) return prev;
      const copy = { ...prev };
      delete copy[envId];
      return copy;
    });
    setProbingId((curr) => (curr === envId ? null : curr));
  }, []);

  useEffect(() => {
    return () => {
      probeControllersRef.current.forEach((controller) => {
        controller.abort();
      });
      probeControllersRef.current.clear();
    };
  }, []);

  // 添加/编辑弹窗
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editingEnv, setEditingEnv] = useState<RemoteEnvironment | null>(null);

  // 删除确认对话框
  const [confirmState, setConfirmState] = useState<{
    open: boolean;
    env: RemoteEnvironment | null;
    loading: boolean;
  }>({
    open: false,
    env: null,
    loading: false,
  });

  // 测试连接结果字典与进行中 ID
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probeResults, setProbeResults] = useState<Record<string, EnvironmentProbeResult>>({});

  // 机器开关切换中 ID
  const [togglingId, setTogglingId] = useState<string | null>(null);

  // 正在提交「我已核对指纹」的机器 ID
  const [acceptingId, setAcceptingId] = useState<string | null>(null);

  const loadEnvironmentsList = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);

    try {
      const list = await listEnvironments();
      setEnvironments(list);

      // 首次加载或刷新时，自动对所有启用的机器发起后台探活更新在线圆点与状态
      const enabledEnvs = list.filter((e) => e.enabled);
      if (enabledEnvs.length > 0) {
        void Promise.allSettled(
          enabledEnvs.map(async (env) => {
            const controller = new AbortController();
            probeControllersRef.current.set(env.id, controller);
            try {
              const res = await probeEnvironment(env.id, { signal: controller.signal });
              if (controller.signal.aborted) return;
              setProbeResults((prev) => ({ ...prev, [env.id]: res }));
            } catch (err) {
              if (controller.signal.aborted) return;
              setProbeResults((prev) => ({
                ...prev,
                [env.id]: { ok: false, error: err instanceof Error ? err.message : t('env.probeFailed') },
              }));
            } finally {
              if (probeControllersRef.current.get(env.id) === controller) {
                probeControllersRef.current.delete(env.id);
              }
            }
          }),
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : { key: 'env.loadFailed' });
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadEnvironmentsList();
  }, [loadEnvironmentsList]);

  // 切换机器启用状态 (Enabled Switch)
  const handleToggleEnabled = async (env: RemoteEnvironment) => {
    if (togglingId === env.id) return;
    setTogglingId(env.id);
    setError(null);
    const nextEnabled = !env.enabled;

    if (!nextEnabled) {
      // 停用机器时立即彻底中止握手并重置残留状态
      cancelProbeFor(env.id);
    }

    try {
      const updated = await upsertEnvironment(env.id, {
        name: env.name,
        description: env.description,
        host: env.host,
        port: env.port,
        user: env.user,
        cwd: env.cwd,
        enabled: nextEnabled,
      });
      setEnvironments((prev) =>
        prev.map((item) => (item.id === env.id ? { ...item, enabled: updated.enabled } : item)),
      );
      if (!nextEnabled) {
        cancelProbeFor(env.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : { key: 'env.toggleFailed' });
    } finally {
      setTogglingId(null);
    }
  };

  // 触发测试连接
  const handleProbe = async (env: RemoteEnvironment) => {
    if (!env.enabled) {
      setError({ key: 'env.disabledErr' });
      return;
    }

    cancelProbeFor(env.id);

    const controller = new AbortController();
    probeControllersRef.current.set(env.id, controller);
    setProbingId(env.id);

    try {
      const res = await probeEnvironment(env.id, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setProbeResults((prev) => ({ ...prev, [env.id]: res }));
    } catch (err) {
      if (controller.signal.aborted) return;
      const msg = err instanceof Error ? err.message : t('env.connProbeFail');
      setProbeResults((prev) => ({
        ...prev,
        [env.id]: { ok: false, error: msg },
      }));
    } finally {
      if (!controller.signal.aborted) {
        if (probeControllersRef.current.get(env.id) === controller) {
          probeControllersRef.current.delete(env.id);
        }
        setProbingId((curr) => (curr === env.id ? null : curr));
      }
    }
  };

  // 人工核对指纹后接受主机密钥（D139）：接受成功才继续原来的连接测试
  const handleAcceptHostKey = async (env: RemoteEnvironment) => {
    const challenge = probeResults[env.id]?.hostKey;
    if (!challenge || challenge.lines.length === 0) return;
    if (acceptingId) return;
    setAcceptingId(env.id);
    setError(null);
    try {
      const res = await acceptEnvironment(env.id, challenge.lines);
      if (res.hostKey) {
        setEnvironments((prev) =>
          prev.map((item) => (item.id === env.id ? { ...item, hostKey: res.hostKey } : item)),
        );
      }
      // 接受后清除待确认状态并立即按原流程重连（下一轮探测走已信任分支）
      setProbeResults((prev) => {
        const next = { ...prev };
        delete next[env.id];
        return next;
      });
      await handleProbe(env);
    } catch (err) {
      setError(err instanceof Error ? err.message : { key: 'env.acceptFail' });
      // 409 host_key_mismatch（D229）：卡片上的指纹已过期，再点也只会继续 409。清掉旧的待确认块并重新探测，
      // 让用户核对服务端此刻扫到的新指纹。
      if ((err as { code?: unknown } | null)?.code === 'host_key_mismatch') {
        setProbeResults((prev) => {
          const next = { ...prev };
          delete next[env.id];
          return next;
        });
        void handleProbe(env);
      }
    } finally {
      setAcceptingId(null);
    }
  };

  // 保存成功回调（自动刷新并触发探测）
  const handleSaved = async (savedEnvId?: string) => {
    try {
      const list = await listEnvironments();
      setEnvironments(list);
      if (savedEnvId) {
        const target = list.find((e) => e.id === savedEnvId);
        if (target && target.enabled) {
          void handleProbe(target);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : { key: 'env.refreshFail' });
    }
  };

  // 触发二次确认删除执行
  const handleConfirmDelete = async () => {
    const { env } = confirmState;
    if (!env) return;

    cancelProbeFor(env.id);
    setConfirmState((prev) => ({ ...prev, loading: true }));
    setError(null);
    try {
      await deleteEnvironment(env.id);
      cancelProbeFor(env.id);
      await loadEnvironmentsList(true);
      setConfirmState({ open: false, env: null, loading: false });
    } catch (err) {
      setError(err instanceof Error ? err.message : { key: 'env.deleteFail' });
      setConfirmState((prev) => ({ ...prev, loading: false }));
    }
  };

  return (
    <div className="space-y-4">
      {/* 顶部工具栏 */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[var(--border-subtle)]">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-[var(--text-primary)] tracking-tight flex items-center gap-1.5 whitespace-nowrap shrink-0">
              <Server className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
              <span>{t('env.title')}</span>
            </h3>
            <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)] whitespace-nowrap shrink-0">
              {t('env.countRegistered', { count: environments.length })}
            </span>
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)] leading-snug">
            {t('env.subtitle')}
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-center shrink-0">
          <button
            type="button"
            onClick={() => void loadEnvironmentsList(true)}
            disabled={loading || refreshing}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0"
            title={t('env.refreshHint')}
          >
            <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${refreshing ? 'animate-spin' : ''}`} />
            <span>{t('common.refresh')}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setEditingEnv(null);
              setEditModalOpen(true);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 transition-opacity shadow-[var(--shadow-xs)] cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5 shrink-0" />
            <span>{t('env.addBtn')}</span>
          </button>
        </div>
      </div>

      {/* 错误提示 */}
      {error && (
        <div className="flex items-start gap-2 p-3 rounded-[var(--radius-md)] bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300 text-xs">
          <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
          <div className="flex-1">{resolveLocalizedText(error, t)}</div>
        </div>
      )}

      {/* 机器列表 / 空状态 */}
      {loading ? (
        <div className="py-14 flex flex-col items-center justify-center text-[var(--text-muted)] gap-2">
          <Loader2 className="w-6 h-6 animate-spin text-[var(--text-secondary)]" />
          <span className="text-xs">{t('env.loading')}</span>
        </div>
      ) : environments.length === 0 ? (
        /* 空状态卡片 */
        <div className="rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-2)] py-12 px-6 text-center">
          <div className="w-12 h-12 rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-[var(--shadow-xs)] flex items-center justify-center mx-auto mb-3 text-[var(--text-muted)]">
            <Server className="w-6 h-6 text-[var(--text-secondary)]" />
          </div>
          <h4 className="text-sm font-semibold text-[var(--text-primary)]">{t('env.emptyTitle')}</h4>
          <p className="text-xs text-[var(--text-muted)] mt-1 max-w-md mx-auto leading-relaxed">
            {t('env.subtitle')}
          </p>
          <div className="mt-5">
            <button
              type="button"
              onClick={() => {
                setEditingEnv(null);
                setEditModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 transition-opacity shadow-[var(--shadow-xs)] cursor-pointer whitespace-nowrap shrink-0"
            >
              <Plus className="w-4 h-4 shrink-0" />
              <span>{t('env.addFirst')}</span>
            </button>
          </div>
        </div>
      ) : (
        /* 机器卡片列表 */
        <div className="space-y-2.5">
          {environments.map((env) => {
            const probeRes = probeResults[env.id];
            const isProbing = env.enabled && probingId === env.id;
            const isToggling = togglingId === env.id;
            // 未知主机密钥：拿到指纹才能让人核对（读不到指纹时走普通错误展示）
            const isHostKeyPending =
              env.enabled && probeRes?.code === 'host_key_unknown' && (probeRes.hostKey?.fingerprints.length ?? 0) > 0;

            return (
              <div
                key={env.id}
                className={`rounded-[var(--radius-lg)] border transition-all flex flex-col gap-2 text-xs p-3 shadow-[var(--shadow-xs)] ${
                  env.enabled
                    ? 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[var(--border-strong)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] opacity-60'
                }`}
              >
                {/* 标题区与操作栏 */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-[var(--text-primary)] text-xs whitespace-nowrap">
                      {env.name}
                    </span>

                    {/* 在线状态极简圆点指示 */}
                    {isProbing ? (
                      <span
                        className="w-2.5 h-2.5 rounded-full bg-sky-500 animate-pulse shrink-0"
                        title={t('env.dotProbing')}
                      />
                    ) : env.enabled && probeRes?.ok ? (
                      <span
                        className="w-2.5 h-2.5 rounded-full bg-emerald-500 shrink-0"
                        title={t('env.dotOnline')}
                      />
                    ) : (
                      <span
                        className="w-2.5 h-2.5 rounded-full bg-[var(--border-strong)] shrink-0"
                        title={t(env.enabled ? 'env.dotOffline' : 'env.dotDisabled')}
                      />
                    )}

                    {/* 平台架构 Tag */}
                    {env.enabled && probeRes?.ok && (probeRes.platform || probeRes.arch) && (
                      <span className="px-1.5 py-0.5 rounded text-[10px] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] font-mono whitespace-nowrap shrink-0">
                        {[probeRes.platform, probeRes.arch].filter(Boolean).join(' / ')}
                      </span>
                    )}

                    {/* 人工核对过的主机指纹（D139） */}
                    {env.hostKey && (
                      <span
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60 whitespace-nowrap shrink-0"
                        title={t('env.hostKeyTitle', { time: new Date(env.hostKey.acceptedAt).toLocaleString(getIntlLocale()), fps: env.hostKey.fingerprints
                          .map((fp) => `${fp.algorithm} ${fp.fingerprint}`)
                          .join('\n') })}
                      >
                        <ShieldCheck className="w-3 h-3 shrink-0" />
                        <span>{t('env.hostKeyBadge')}</span>
                      </span>
                    )}
                  </div>

                  {/* 右上三键操作栏 + 开关 (Enabled Switch) */}
                  <div className="flex items-center gap-1.5 flex-wrap self-start sm:self-center shrink-0">
                    {/* 1. 测试连接 (Probe) */}
                    <button
                      type="button"
                      onClick={() => void handleProbe(env)}
                      disabled={isProbing || !env.enabled}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
                      title={t(env.enabled ? 'env.probeTitleEnabled' : 'env.probeTitleDisabled')}
                    >
                      {env.enabled && isProbing ? (
                        <>
                          <Loader2 className="w-3 h-3 animate-spin text-[var(--text-muted)] shrink-0" />
                          <span>{t('env.probingBtn')}</span>
                        </>
                      ) : (
                        <>
                          <Radio className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                          <span>{t('env.testConn')}</span>
                        </>
                      )}
                    </button>

                    {/* 2. 编辑 */}
                    <button
                      type="button"
                      onClick={() => {
                        setEditingEnv(env);
                        setEditModalOpen(true);
                      }}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      title={t('env.editCfg')}
                    >
                      <Pencil className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                      <span>{t('common.edit')}</span>
                    </button>

                    {/* 3. 删除 */}
                    <button
                      type="button"
                      onClick={() =>
                        setConfirmState({
                          open: true,
                          env,
                          loading: false,
                        })
                      }
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 hover:border-rose-200 dark:hover:border-rose-800/60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      title={t('env.deleteMachine')}
                    >
                      <Trash2 className="w-3 h-3 shrink-0" />
                      <span>{t('common.delete')}</span>
                    </button>

                    {/* 机器开关 Switch */}
                    <div className="flex items-center gap-1.5 pl-1 border-l border-[var(--border-subtle)] ml-0.5">
                      <Switch
                        checked={env.enabled}
                        aria-label={t(env.enabled ? 'env.toggleDisable' : 'env.toggleEnable', { name: env.name })}
                        disabled={isToggling}
                        pending={isToggling}
                        onClick={() => void handleToggleEnabled(env)}
                        title={t(env.enabled ? 'env.toggleDisableTip' : 'env.toggleEnableTip')}
                      />
                    </div>
                  </div>
                </div>

                {/* 机器用途说明：随 env_list 的输出给模型，供选机参考 */}
                {env.description && (
                  <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
                    {env.description}
                  </p>
                )}

                {/* 连接信息与工作目录 */}
                <div className="flex items-center gap-4 flex-wrap text-[11px] text-[var(--text-muted)]">
                  <div className="flex items-center gap-1.5 whitespace-nowrap shrink-0">
                    <Terminal className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                    <span className="font-mono text-[var(--text-primary)]">
                      {env.user}@{env.host}:{env.port}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 whitespace-nowrap shrink-0">
                    <Folder className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                    <span className="font-mono text-[var(--text-primary)]">{env.cwd}</span>
                  </div>
                </div>

                {/* 未知主机：展示指纹等人工核对（D139）。未确认前不显示“已连接”。 */}
                {isHostKeyPending && (
                  <div className="rounded-[var(--radius-md)] border border-amber-200 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/30 p-3 space-y-2">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-800 dark:text-amber-200">
                      <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                      <span>{t('env.hostKeyPromptTitle')}</span>
                    </div>
                    <p className="text-[11px] text-amber-800/80 dark:text-amber-300/90 leading-relaxed">
                      {t('env.hostKeyDesc1')}<code className="font-mono">ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>{t('env.hostKeyDesc2')}
                    </p>
                    <ul className="space-y-1">
                      {(probeRes?.hostKey?.fingerprints ?? []).map((fp) => (
                        <li key={fp.fingerprint} className="flex items-center gap-2 text-[11px] flex-wrap">
                          <span className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-amber-200 dark:border-amber-800/60 text-amber-700 dark:text-amber-300 font-medium whitespace-nowrap">
                            {fp.algorithm}
                          </span>
                          <code className="font-mono text-[var(--text-primary)] select-all break-all">{fp.fingerprint}</code>
                        </li>
                      ))}
                    </ul>
                    <div className="flex items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        onClick={() => void handleAcceptHostKey(env)}
                        disabled={acceptingId === env.id}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-sm)] bg-amber-600 text-white text-[11px] font-medium hover:bg-amber-700 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {acceptingId === env.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                        ) : (
                          <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span>{t('env.trustBtn')}</span>
                      </button>
                      <span className="text-[11px] text-amber-800/70 dark:text-amber-300/80">{t('env.trustWarn')}</span>
                    </div>
                  </div>
                )}

                {/* 失败信息极简呈现（待核对指纹时由上面的确认面板代表，不重复报错） */}
                {probeRes && !probeRes.ok && env.enabled && !isHostKeyPending && (
                  <div className="text-[11px] text-rose-600 dark:text-rose-400 flex items-center gap-1 pt-1">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>{probeRes.error || t('env.connFailed')}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* 添加 / 编辑弹窗 */}
      <EditEnvironmentModal
        open={editModalOpen}
        onOpenChange={setEditModalOpen}
        environment={editingEnv}
        onSaved={handleSaved}
      />

      {/* 删除二次确认 */}
      <ConfirmDialog
        open={confirmState.open}
        onOpenChange={(open) => {
          if (!open) {
            setConfirmState((prev) => ({ ...prev, open: false, loading: false }));
          }
        }}
        title={t('env.delTitle')}
        description={t('env.delDesc', { name: confirmState.env?.name || '', id: confirmState.env?.id || '' })}
        confirmText={t('common.confirmDelete')}
        variant="danger"
        loading={confirmState.loading}
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
};

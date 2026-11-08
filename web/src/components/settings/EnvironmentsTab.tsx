import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  Cpu,
  Fingerprint,
  Folder,
  Loader2,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Terminal,
  Trash2,
  Wrench,
} from 'lucide-react';
import {
  deleteEnvironment,
  forgetEnvironment,
  listEnvironments,
  probeEnvironment,
  upsertEnvironment,
} from '../../lib/api';
import type { EnvironmentProbeResult, RemoteEnvironment } from '../../types';
import { ConfirmDialog } from '../ConfirmDialog';
import { EditEnvironmentModal } from './EditEnvironmentModal';
import { ScanFingerprintModal } from './ScanFingerprintModal';

export const EnvironmentsTab: React.FC = () => {
  const [environments, setEnvironments] = useState<RemoteEnvironment[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 添加/编辑弹窗
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editingEnv, setEditingEnv] = useState<RemoteEnvironment | null>(null);

  // 扫描指纹弹窗
  const [scanModalOpen, setScanModalOpen] = useState(false);
  const [scanningEnv, setScanningEnv] = useState<RemoteEnvironment | null>(null);

  // 确认对话框（删除 / 清除信任）
  const [confirmState, setConfirmState] = useState<{
    open: boolean;
    type: 'delete' | 'forget';
    env: RemoteEnvironment | null;
    loading: boolean;
  }>({
    open: false,
    type: 'delete',
    env: null,
    loading: false,
  });

  // 测试连接结果字典、进行中 ID 与当前步进 (1..4)
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probeStepMap, setProbeStepMap] = useState<Record<string, number>>({});
  const [probeResults, setProbeResults] = useState<Record<string, EnvironmentProbeResult>>({});

  // 机器开关切换中 ID
  const [togglingId, setTogglingId] = useState<string | null>(null);

  // 提示信息（例如清除信任成功）
  const [notice, setNotice] = useState<string | null>(null);

  const loadEnvironmentsList = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);

    try {
      const list = await listEnvironments();
      setEnvironments(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载远程机器列表失败');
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
    const nextEnabled = !env.enabled;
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
        setProbeResults((prev) => {
          const copy = { ...prev };
          delete copy[env.id];
          return copy;
        });
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : '切换机器启用状态失败');
    } finally {
      setTogglingId(null);
    }
  };

  // 触发测试连接 (带 4 阶段进度推进)
  const handleProbe = async (env: RemoteEnvironment) => {
    if (!env.enabled) {
      alert('该机器处于停用状态，请先开启机器再测试连接');
      return;
    }

    setProbingId(env.id);
    setNotice(null);
    setProbeStepMap((prev) => ({ ...prev, [env.id]: 1 }));

    // 动态步进计时器
    const timer1 = setTimeout(() => {
      setProbeStepMap((prev) => ({ ...prev, [env.id]: 2 }));
    }, 350);
    const timer2 = setTimeout(() => {
      setProbeStepMap((prev) => ({ ...prev, [env.id]: 3 }));
    }, 850);
    const timer3 = setTimeout(() => {
      setProbeStepMap((prev) => ({ ...prev, [env.id]: 4 }));
    }, 1350);

    try {
      const res = await probeEnvironment(env.id);
      clearTimeout(timer1);
      clearTimeout(timer2);
      clearTimeout(timer3);
      setProbeStepMap((prev) => ({ ...prev, [env.id]: 4 }));
      setProbeResults((prev) => ({ ...prev, [env.id]: res }));
    } catch (err) {
      clearTimeout(timer1);
      clearTimeout(timer2);
      clearTimeout(timer3);

      const msg = err instanceof Error ? err.message : '探测连接失败';
      const anyErr = err as { code?: string };
      let failStep = 2;
      if (anyErr?.code === 'host_key_unknown' || anyErr?.code === 'host_key_changed') {
        failStep = 1;
      } else if (msg.includes('daemon') || msg.includes('守护')) {
        failStep = 3;
      }
      setProbeStepMap((prev) => ({ ...prev, [env.id]: failStep }));
      setProbeResults((prev) => ({
        ...prev,
        [env.id]: { ok: false, error: msg, code: anyErr?.code },
      }));
    } finally {
      setProbingId(null);
    }
  };

  // 打开扫描弹窗
  const handleOpenScan = (env: RemoteEnvironment) => {
    setScanningEnv(env);
    setScanModalOpen(true);
  };

  // 接受指纹后的回调：重新发起一次 probe
  const handleFingerprintAccepted = async () => {
    if (scanningEnv) {
      await handleProbe(scanningEnv);
    }
  };

  // 触发二次确认执行
  const handleConfirmAction = async () => {
    const { type, env } = confirmState;
    if (!env) return;

    setConfirmState((prev) => ({ ...prev, loading: true }));
    try {
      if (type === 'delete') {
        await deleteEnvironment(env.id);
        setProbeResults((prev) => {
          const copy = { ...prev };
          delete copy[env.id];
          return copy;
        });
        await loadEnvironmentsList(true);
      } else if (type === 'forget') {
        await forgetEnvironment(env.id);
        setProbeResults((prev) => {
          const copy = { ...prev };
          delete copy[env.id];
          return copy;
        });
        setNotice(`已清除远程机器「${env.name}」的已知主机指纹`);
        setTimeout(() => setNotice(null), 3500);
      }
      setConfirmState({ open: false, type: 'delete', env: null, loading: false });
    } catch (err) {
      alert(err instanceof Error ? err.message : '操作失败');
      setConfirmState((prev) => ({ ...prev, loading: false }));
    }
  };

  return (
    <div className="space-y-4">
      {/* 顶部工具栏 */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-zinc-100">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-zinc-900 tracking-tight flex items-center gap-1.5 whitespace-nowrap shrink-0">
              <Server className="w-4 h-4 text-zinc-700 shrink-0" />
              <span>远程机器 (Remote Environments)</span>
            </h3>
            <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-zinc-100 text-zinc-700 whitespace-nowrap shrink-0">
              {environments.length} 台已登记
            </span>
          </div>
          <p className="mt-1 text-xs text-zinc-500 leading-snug">
            统一管理全局远程服务器资产，所有 Bot 可通过 remote_* 专用工具族透明调用，按需分流执行任务。
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-center shrink-0">
          <button
            type="button"
            onClick={() => void loadEnvironmentsList(true)}
            disabled={loading || refreshing}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-zinc-200 bg-white text-xs font-medium text-zinc-600 hover:text-zinc-900 hover:bg-zinc-50 transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0"
            title="刷新机器列表"
          >
            <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${refreshing ? 'animate-spin' : ''}`} />
            <span>刷新</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setEditingEnv(null);
              setEditModalOpen(true);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 transition-colors shadow-2xs cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5 shrink-0" />
            <span>+ 添加远程机器</span>
          </button>
        </div>
      </div>

      {/* 提示消息 */}
      {notice && (
        <div className="flex items-center gap-2 p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs animate-in fade-in duration-150">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <div className="flex-1">{notice}</div>
        </div>
      )}

      {/* 错误提示 */}
      {error && (
        <div className="flex items-start gap-2 p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs">
          <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
          <div className="flex-1">{error}</div>
        </div>
      )}

      {/* 机器列表 / 空状态 */}
      {loading ? (
        <div className="py-14 flex flex-col items-center justify-center text-zinc-400 gap-2">
          <Loader2 className="w-6 h-6 animate-spin text-zinc-600" />
          <span className="text-xs">正在加载远程机器资产...</span>
        </div>
      ) : environments.length === 0 ? (
        /* 空状态卡片 */
        <div className="rounded-2xl border border-dashed border-zinc-200 bg-zinc-50/70 py-12 px-6 text-center">
          <div className="w-12 h-12 rounded-2xl bg-white border border-zinc-200 shadow-2xs flex items-center justify-center mx-auto mb-3 text-zinc-400">
            <Server className="w-6 h-6 text-zinc-500" />
          </div>
          <h4 className="text-sm font-semibold text-zinc-800">尚未登记任何远程机器</h4>
          <p className="text-xs text-zinc-500 mt-1 max-w-md mx-auto leading-relaxed">
            登记远程服务器后，Bot 可通过 remote_* 专用工具族在指定机器上执行 shell 命令、读写文件，执行重型编译构建与多机协作。
          </p>
          <div className="mt-5">
            <button
              type="button"
              onClick={() => {
                setEditingEnv(null);
                setEditModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 transition-all shadow-2xs cursor-pointer whitespace-nowrap shrink-0"
            >
              <Plus className="w-4 h-4 shrink-0" />
              <span>+ 添加首台远程机器</span>
            </button>
          </div>
        </div>
      ) : (
        /* 机器卡片列表 */
        <div className="space-y-3">
          {environments.map((env) => {
            const probeRes = probeResults[env.id];
            const isProbing = probingId === env.id;
            const currentStep = probeStepMap[env.id] || 0;
            const isToggling = togglingId === env.id;

            return (
              <div
                key={env.id}
                className={`rounded-2xl border transition-all flex flex-col gap-3 text-xs p-4 shadow-2xs ${
                  env.enabled
                    ? 'border-zinc-200/90 bg-white hover:border-zinc-300'
                    : 'border-zinc-200/60 bg-zinc-50/60 opacity-80'
                }`}
              >
                {/* 标题区与操作栏 */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-zinc-900 text-sm whitespace-nowrap">
                      {env.name}
                    </span>
                    <span className="px-1.5 py-0.5 rounded text-[10px] bg-zinc-100 text-zinc-600 font-mono whitespace-nowrap shrink-0">
                      {env.id}
                    </span>

                    {/* 在线状态指示 (对标 Hermes Instances 体验) */}
                    <div className="inline-flex items-center gap-1.5 shrink-0">
                      {!env.enabled ? (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-zinc-100 text-zinc-500 border border-zinc-200/70 whitespace-nowrap">
                          <span className="w-2 h-2 rounded-full bg-zinc-400 shrink-0" />
                          <span>已停用 (Off)</span>
                        </span>
                      ) : isProbing ? (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-blue-50 text-blue-700 border border-blue-200/70 whitespace-nowrap">
                          <Loader2 className="w-3 h-3 animate-spin text-blue-600 shrink-0" />
                          <span>探测握手中...</span>
                        </span>
                      ) : probeRes?.ok ? (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/70 whitespace-nowrap">
                          <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
                          <span>在线 (Signed in as {env.user})</span>
                        </span>
                      ) : probeRes && !probeRes.ok ? (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-rose-50 text-rose-700 border border-rose-200/70 whitespace-nowrap">
                          <span className="w-2 h-2 rounded-full bg-rose-500 shrink-0" />
                          <span>连接失败</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-zinc-100/80 text-zinc-600 border border-zinc-200/60 whitespace-nowrap">
                          <span className="w-2 h-2 rounded-full bg-zinc-400 shrink-0" />
                          <span>就绪 (待测试连接)</span>
                        </span>
                      )}
                    </div>

                    {/* 私钥状态徽标 */}
                    {env.hasIdentityFile ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-zinc-100 text-zinc-600 border border-zinc-200/60 whitespace-nowrap shrink-0">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                        <span>已配置私钥</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-zinc-100 text-zinc-500 border border-zinc-200/60 whitespace-nowrap shrink-0">
                        <span className="w-1.5 h-1.5 rounded-full bg-zinc-400 shrink-0" />
                        <span>默认凭据</span>
                      </span>
                    )}
                  </div>

                  {/* 右上操作栏与开关 (Enabled Switch) */}
                  <div className="flex items-center gap-2 flex-wrap self-start sm:self-center shrink-0">
                    {/* 测试连接 (Probe) */}
                    <button
                      type="button"
                      onClick={() => void handleProbe(env)}
                      disabled={isProbing || !env.enabled}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-zinc-200 bg-white text-xs font-medium text-zinc-700 hover:text-zinc-900 hover:bg-zinc-50 transition-colors disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
                      title={env.enabled ? '探测机器连通性与运行时状态' : '机器已停用'}
                    >
                      {isProbing ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-500 shrink-0" />
                          <span>握手中...</span>
                        </>
                      ) : (
                        <>
                          <Radio className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                          <span>测试连接</span>
                        </>
                      )}
                    </button>

                    {/* 扫描指纹 (Scan) */}
                    <button
                      type="button"
                      onClick={() => handleOpenScan(env)}
                      disabled={!env.enabled}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-zinc-200 bg-white text-xs font-medium text-zinc-700 hover:text-zinc-900 hover:bg-zinc-50 transition-colors disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
                      title="扫描主机 SSH 公钥指纹"
                    >
                      <Fingerprint className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                      <span>扫描指纹</span>
                    </button>

                    {/* 清除信任 (Forget) */}
                    <button
                      type="button"
                      onClick={() =>
                        setConfirmState({
                          open: true,
                          type: 'forget',
                          env,
                          loading: false,
                        })
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-zinc-200 bg-white text-xs font-medium text-zinc-500 hover:text-amber-700 hover:bg-amber-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      title="清除已知主机指纹"
                    >
                      <ShieldOff className="w-3.5 h-3.5 shrink-0" />
                      <span>清除信任</span>
                    </button>

                    {/* 编辑 */}
                    <button
                      type="button"
                      onClick={() => {
                        setEditingEnv(env);
                        setEditModalOpen(true);
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-zinc-200 bg-white text-xs font-medium text-zinc-700 hover:text-zinc-900 hover:bg-zinc-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      title="编辑配置"
                    >
                      <Pencil className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                      <span>编辑</span>
                    </button>

                    {/* 删除 */}
                    <button
                      type="button"
                      onClick={() =>
                        setConfirmState({
                          open: true,
                          type: 'delete',
                          env,
                          loading: false,
                        })
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-zinc-200 bg-white text-xs font-medium text-rose-600 hover:bg-rose-50 hover:border-rose-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      title="删除这台远程机器"
                    >
                      <Trash2 className="w-3.5 h-3.5 shrink-0" />
                      <span>删除</span>
                    </button>

                    {/* 机器开关 Switch */}
                    <div className="flex items-center gap-1.5 pl-1 border-l border-zinc-200 ml-0.5">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={env.enabled}
                        disabled={isToggling}
                        onClick={() => void handleToggleEnabled(env)}
                        className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                          env.enabled ? 'bg-emerald-500' : 'bg-zinc-300'
                        } ${isToggling ? 'opacity-50 cursor-wait' : ''}`}
                        title={env.enabled ? '点击停用机器' : '点击启用机器'}
                      >
                        <span
                          aria-hidden="true"
                          className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out ${
                            env.enabled ? 'translate-x-4' : 'translate-x-0'
                          }`}
                        />
                      </button>
                    </div>
                  </div>
                </div>

                {/* 信息区 */}
                <div className="space-y-1.5">
                  <div className="text-zinc-600 leading-relaxed">
                    {env.description?.trim() ? (
                      <span>{env.description}</span>
                    ) : (
                      <span className="text-zinc-400 italic">未设置用途描述</span>
                    )}
                  </div>

                  {/* 连接信息与工作目录 */}
                  <div className="flex items-center gap-4 flex-wrap pt-0.5 text-[11px] text-zinc-500">
                    <div className="flex items-center gap-1.5 whitespace-nowrap shrink-0">
                      <Terminal className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                      <span className="font-mono text-zinc-700">
                        {env.user}@{env.host}:{env.port}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 whitespace-nowrap shrink-0">
                      <Folder className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                      <span className="font-mono text-zinc-700">{env.cwd}</span>
                    </div>
                  </div>
                </div>

                {/* 优雅的握手步骤进度卡片 (对标 pi-env 握手部署过程) */}
                {(isProbing || probeRes) && (
                  <div className="mt-1 pt-3 border-t border-zinc-100">
                    {/* 4 阶段步骤流水线 */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-2.5">
                      {/* Step 1: 扫描主机指纹 */}
                      <div
                        className={`p-2 rounded-xl border transition-all text-xs flex items-center gap-2 ${
                          currentStep >= 1 && (probeRes?.ok || (isProbing && currentStep > 1))
                            ? 'bg-emerald-50/60 border-emerald-200 text-emerald-800'
                            : isProbing && currentStep === 1
                              ? 'bg-blue-50/80 border-blue-200 text-blue-900 animate-pulse'
                              : probeRes && !probeRes.ok && (probeRes.code === 'host_key_unknown' || probeRes.code === 'host_key_changed')
                                ? 'bg-amber-50 border-amber-200 text-amber-800'
                                : 'bg-zinc-50 border-zinc-200/70 text-zinc-500'
                        }`}
                      >
                        {isProbing && currentStep === 1 ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 shrink-0" />
                        ) : currentStep >= 1 && (probeRes?.ok || currentStep > 1) ? (
                          <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                        ) : (
                          <ShieldCheck className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                        )}
                        <div className="min-w-0">
                          <div className="font-medium text-[11px] truncate">1. 扫描主机指纹</div>
                          <div className="text-[10px] text-zinc-400 truncate">Known Hosts 校验</div>
                        </div>
                      </div>

                      {/* Step 2: SSH 认证握手 */}
                      <div
                        className={`p-2 rounded-xl border transition-all text-xs flex items-center gap-2 ${
                          currentStep >= 2 && (probeRes?.ok || (isProbing && currentStep > 2))
                            ? 'bg-emerald-50/60 border-emerald-200 text-emerald-800'
                            : isProbing && currentStep === 2
                              ? 'bg-blue-50/80 border-blue-200 text-blue-900 animate-pulse'
                              : probeRes && !probeRes.ok && currentStep === 2
                                ? 'bg-rose-50 border-rose-200 text-rose-800'
                                : 'bg-zinc-50 border-zinc-200/70 text-zinc-500'
                        }`}
                      >
                        {isProbing && currentStep === 2 ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 shrink-0" />
                        ) : currentStep >= 2 && (probeRes?.ok || currentStep > 2) ? (
                          <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                        ) : (
                          <Terminal className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                        )}
                        <div className="min-w-0">
                          <div className="font-medium text-[11px] truncate">2. SSH 认证握手</div>
                          <div className="text-[10px] text-zinc-400 truncate">密钥 / Agent 协商</div>
                        </div>
                      </div>

                      {/* Step 3: 部署执行守护环境 */}
                      <div
                        className={`p-2 rounded-xl border transition-all text-xs flex items-center gap-2 ${
                          currentStep >= 3 && (probeRes?.ok || (isProbing && currentStep > 3))
                            ? 'bg-emerald-50/60 border-emerald-200 text-emerald-800'
                            : isProbing && currentStep === 3
                              ? 'bg-blue-50/80 border-blue-200 text-blue-900 animate-pulse'
                              : probeRes && !probeRes.ok && currentStep === 3
                                ? 'bg-rose-50 border-rose-200 text-rose-800'
                                : 'bg-zinc-50 border-zinc-200/70 text-zinc-500'
                        }`}
                      >
                        {isProbing && currentStep === 3 ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 shrink-0" />
                        ) : currentStep >= 3 && (probeRes?.ok || currentStep > 3) ? (
                          <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                        ) : (
                          <Wrench className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                        )}
                        <div className="min-w-0">
                          <div className="font-medium text-[11px] truncate">3. 部署守护环境</div>
                          <div className="text-[10px] text-zinc-400 truncate">~/.pi/mobile/tools</div>
                        </div>
                      </div>

                      {/* Step 4: 平台架构就绪 */}
                      <div
                        className={`p-2 rounded-xl border transition-all text-xs flex items-center gap-2 ${
                          probeRes?.ok
                            ? 'bg-emerald-50/60 border-emerald-200 text-emerald-800'
                            : isProbing && currentStep === 4
                              ? 'bg-blue-50/80 border-blue-200 text-blue-900 animate-pulse'
                              : probeRes && !probeRes.ok && currentStep === 4
                                ? 'bg-rose-50 border-rose-200 text-rose-800'
                                : 'bg-zinc-50 border-zinc-200/70 text-zinc-500'
                        }`}
                      >
                        {isProbing && currentStep === 4 ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 shrink-0" />
                        ) : probeRes?.ok ? (
                          <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                        ) : (
                          <Cpu className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                        )}
                        <div className="min-w-0">
                          <div className="font-medium text-[11px] truncate">4. 平台架构就绪</div>
                          <div className="text-[10px] text-zinc-400 truncate">远端运行时就绪</div>
                        </div>
                      </div>
                    </div>

                    {/* 握手完成详情反馈 */}
                    {probeRes && !isProbing && (
                      <div>
                        {probeRes.ok ? (
                          /* 探测成功 */
                          <div className="p-3 rounded-xl bg-emerald-50/70 border border-emerald-200/80 text-emerald-900 space-y-1.5 animate-in fade-in duration-150">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <div className="flex items-center gap-1.5 font-medium text-xs">
                                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                                <span>探测握手成功，远端守护进程运行正常</span>
                              </div>
                              <span className="text-[10px] text-emerald-700 font-mono px-2 py-0.5 rounded-full bg-emerald-100/70">
                                {probeRes.platform} / {probeRes.arch}
                              </span>
                            </div>

                            <div className="flex items-center gap-3 text-[11px] text-emerald-800 flex-wrap">
                              <span>家目录：<span className="font-mono">{probeRes.home}</span></span>
                              {probeRes.daemonInfo && (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-100/70 text-emerald-800 text-[10px] font-mono">
                                  pi-env daemon v{probeRes.daemonInfo.version} (PID {probeRes.daemonInfo.pid})
                                </span>
                              )}
                            </div>

                            {probeRes.warnings && probeRes.warnings.length > 0 && (
                              <div className="text-[10.5px] text-amber-800 bg-amber-50/80 p-1.5 rounded-lg border border-amber-200/60">
                                提示: {probeRes.warnings.join('; ')}
                              </div>
                            )}
                          </div>
                        ) : probeRes.code === 'host_key_unknown' ? (
                          /* 指纹未受信任 (409) */
                          <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 flex flex-col sm:flex-row sm:items-center justify-between gap-2 animate-in fade-in duration-150">
                            <div className="flex items-center gap-2 min-w-0">
                              <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0" />
                              <div className="leading-snug">
                                <span className="font-medium text-xs">主机密钥未受信任</span>
                                <span className="text-[11px] text-amber-700 ml-1.5">
                                  首次连接需扫描并核对主机指纹后方可安全执行。
                                </span>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => handleOpenScan(env)}
                              className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-medium transition-colors whitespace-nowrap shrink-0 shadow-2xs self-start sm:self-center cursor-pointer"
                            >
                              <Fingerprint className="w-3.5 h-3.5 shrink-0" />
                              <span>一键扫描指纹</span>
                            </button>
                          </div>
                        ) : probeRes.code === 'host_key_changed' ? (
                          /* 主机密钥变动风险 (409) */
                          <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-900 flex flex-col sm:flex-row sm:items-center justify-between gap-2 animate-in fade-in duration-150">
                            <div className="flex items-center gap-2 min-w-0">
                              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                              <div className="leading-snug">
                                <span className="font-medium text-xs">主机密钥发生变动！</span>
                                <span className="text-[11px] text-rose-700 ml-1.5">
                                  与已知主机名单记录不一致，可能存在中间人风险。
                                </span>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                setConfirmState({
                                  open: true,
                                  type: 'forget',
                                  env,
                                  loading: false,
                                })
                              }
                              className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-medium transition-colors whitespace-nowrap shrink-0 shadow-2xs self-start sm:self-center cursor-pointer"
                            >
                              <ShieldOff className="w-3.5 h-3.5 shrink-0" />
                              <span>清除信任并重新配置</span>
                            </button>
                          </div>
                        ) : (
                          /* 一般连接错误 */
                          <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-700 flex items-start gap-2 animate-in fade-in duration-150">
                            <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                            <div className="flex-1 leading-snug">
                              <span className="font-medium">探测连接失败：</span>
                              <span className="font-mono">{probeRes.error || '未知网络或认证错误'}</span>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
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
        onSaved={async () => {
          await loadEnvironmentsList(true);
        }}
      />

      {/* 扫描公钥指纹弹窗 */}
      <ScanFingerprintModal
        open={scanModalOpen}
        onOpenChange={setScanModalOpen}
        environment={scanningEnv}
        onAccepted={handleFingerprintAccepted}
      />

      {/* 删除 / 清除信任二次确认 */}
      <ConfirmDialog
        open={confirmState.open}
        onOpenChange={(open) => {
          if (!open) {
            setConfirmState((prev) => ({ ...prev, open: false, loading: false }));
          }
        }}
        title={confirmState.type === 'delete' ? '删除远程机器' : '清除已知主机指纹'}
        description={
          confirmState.type === 'delete'
            ? `确定要删除远程机器「${confirmState.env?.name || ''} (${confirmState.env?.id || ''})」吗？删除后所有 Bot 将无法再向该机器派发远程任务。`
            : `确定要清除远程机器「${confirmState.env?.name || ''}」的主机指纹信任记录吗？清除后下次连接将需要重新核对公钥指纹。`
        }
        confirmText={confirmState.type === 'delete' ? '确认删除' : '确认清除'}
        variant={confirmState.type === 'delete' ? 'danger' : 'warning'}
        loading={confirmState.loading}
        onConfirm={handleConfirmAction}
      />
    </div>
  );
};

import React, { useEffect, useState, useRef } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Cpu,
  GitCommit,
  HardDrive,
  Layers,
  Network,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { PiBotLogo } from '../../components/PiBotLogo';
import { StaleWorkNotice } from './StaleWorkNotice';
import { getStaleWork, getSystemVersion, getUpdateStatus, triggerUpgrade } from '../../lib/api';
import type { StaleWorkReport, SystemVersionInfo, UpdateCheckResult } from '../../types';

export interface AboutTabProps {
  initialInFlightWarning?: string | null;
}

export const AboutTab: React.FC<AboutTabProps> = ({ initialInFlightWarning = null }) => {
  const [versionInfo, setVersionInfo] = useState<SystemVersionInfo | null>(null);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  // 卡住的运行行（G-31）：打开面板查一次。失败要显示「查不到」，不能静默成「一切正常」。
  const [staleWork, setStaleWork] = useState<StaleWorkReport | null>(null);
  const [staleWorkError, setStaleWorkError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Upgrade pipeline state
  const [upgrading, setUpgrading] = useState(false);
  const [upgradeStep, setUpgradeStep] = useState<number>(0);
  const [upgradeError, setUpgradeError] = useState<string | null>(null);
  // 升级被拒时在途工作的总数：拒绝不是错误，别用报错的红框让人以为接口坏了（P-h / D138）。
  const [upgradeBlocked, setUpgradeBlocked] = useState<number | null>(null);
  // 预检读 runtime.db 失败但按 D138 放行继续时的警告（G-15）。
  const [inFlightWarning, setInFlightWarning] = useState<string | null>(initialInFlightWarning);
  const [upgradeCompleted, setUpgradeCompleted] = useState(false);
  const [countdown, setCountdown] = useState<number>(3);

  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const countdownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const loadData = async () => {
    setLoading(true);
    try {
      const [ver, upd] = await Promise.all([
        getSystemVersion().catch(() => null),
        getUpdateStatus().catch(() => null),
      ]);
      if (ver) setVersionInfo(ver);
      if (upd) setUpdateResult(upd);
    } finally {
      setLoading(false);
    }
    // 单独一条：卡住的行查不到不能拖垮版本/更新状态，也不能把自己藏起来（G-31）。
    try {
      setStaleWork(await getStaleWork());
      setStaleWorkError(null);
    } catch (err) {
      setStaleWork(null);
      setStaleWorkError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    try {
      // 用户主动点了「检查更新」：绕过服务端缓存（`?force=1`），否则 10 分钟内只会回放缓存结果。
      const res = await getUpdateStatus({ force: true });
      setUpdateResult(res);
    } catch {
      // ignore
    } finally {
      setCheckingUpdate(false);
    }
  };

  useEffect(() => {
    void loadData();
    return () => {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      if (countdownTimerRef.current) clearInterval(countdownTimerRef.current);
    };
  }, []);

  const copyToClipboard = async (text: string, key: string) => {
    let copied = false;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch {
        // Fallback to execCommand below
      }
    }
    if (!copied && typeof document !== 'undefined') {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        textarea.style.pointerEvents = 'none';
        document.body.appendChild(textarea);
        textarea.select();
        copied = document.execCommand('copy');
        document.body.removeChild(textarea);
      } catch {
        // Ignore fallback failure
      }
    }
    if (copied) {
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1800);
    }
  };

  const handleStartUpgrade = async () => {
    setUpgrading(true);
    setUpgradeStep(1);
    setUpgradeError(null);
    setUpgradeBlocked(null);
    setInFlightWarning(null);
    setUpgradeCompleted(false);
    setCountdown(3);

    try {
      const res = await triggerUpgrade();
      setInFlightWarning(res.inFlight?.error ?? null);
      if (!res.ok) {
        setUpgrading(false);
        // 有在途工作 → 升级被拒：消息里已经是一条一行的清单（`formatInFlightReport()` 拼的）。
        setUpgradeBlocked(res.inFlight?.blocked ? res.inFlight.total : null);
        setUpgradeError(res.message || '启动升级流水线失败');
        return;
      }

      // Step 1: Typecheck (approx 2s)
      setTimeout(() => {
        setUpgradeStep(2);
      }, 2000);

      // Step 2: Build web (approx 4s)
      setTimeout(() => {
        setUpgradeStep(3);
      }, 4500);

      // Step 3 & 4: Start polling /health
      const startPollTime = Date.now();
      pollTimerRef.current = setInterval(async () => {
        try {
          const probe = await fetch('/health', { signal: AbortSignal.timeout(1200) });
          if (probe.ok) {
            // Service is back online!
            if (pollTimerRef.current) {
              clearInterval(pollTimerRef.current);
              pollTimerRef.current = null;
            }
            setUpgradeStep(4);
            setUpgradeCompleted(true);

            // Start 3-second countdown to reload
            let remaining = 3;
            countdownTimerRef.current = setInterval(() => {
              remaining -= 1;
              setCountdown(remaining);
              if (remaining <= 0) {
                if (countdownTimerRef.current) clearInterval(countdownTimerRef.current);
                window.location.reload();
              }
            }, 1000);
          }
        } catch {
          // Restarting in progress, continue waiting
          if (Date.now() - startPollTime > 45000) {
            if (pollTimerRef.current) clearInterval(pollTimerRef.current);
            setUpgrading(false);
            setUpgradeError('服务重启超时 (45秒未恢复响应)，请检查后台服务状态或手动刷新。');
          }
        }
      }, 1500);
    } catch (err: unknown) {
      setUpgrading(false);
      setUpgradeError(err instanceof Error ? err.message : '发起平滑升级请求异常');
    }
  };

  // 拿不到版本号时不能假装是 v0.1.0：加载中显示占位、失败显示「未知」。
  // （旧前端缓存时接口拿不到数据，一个假版本号会让人以为装的还是初版。）
  const currentVer = versionInfo?.version
    ? (versionInfo.version.startsWith('v') ? versionInfo.version : `v${versionInfo.version}`)
    : loading
      ? '加载中…'
      : '版本未知';

  type UpdateStatusKind = 'loading' | 'error' | 'non-git' | 'has-update' | 'up-to-date';

  const statusKind: UpdateStatusKind = (() => {
    // 还没拿到结果时必须显示「检查中」，不能落进 up-to-date——否则页面会谎称「已是最新」。
    if (loading) return 'loading';
    if (!updateResult) return 'error';
    if (updateResult.isGitRepo === false) return 'non-git';
    if (updateResult.error) return 'error';
    if (updateResult.hasUpdate) return 'has-update';
    return 'up-to-date';
  })();

  const PIPELINE_STEPS = [
    { num: 1, title: '类型与质量检查', desc: '验证后端与插件 TypeScript 类型契约' },
    { num: 2, title: '前端生产构建', desc: '编译压缩 Vite React 生产静态资产' },
    { num: 3, title: '平滑热重载', desc: '独立会话脱钩重启系统守护进程' },
    { num: 4, title: '探活重连', desc: '轮询 /health 健康检查验证服务就绪' },
  ];

  return (
    <div className="space-y-6 pb-6 select-text">
      {/* 1. 头部品牌与平台定位 */}
      <div className="flex items-start gap-4 p-4 rounded-2xl bg-gradient-to-br from-zinc-50 to-zinc-100/60 border border-zinc-200/70">
        <div className="flex-shrink-0">
          <PiBotLogo size={52} variant="badge" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-lg font-bold text-zinc-900 tracking-tight">Pi-Bot</h2>
            <span className="font-mono text-xs font-semibold px-2 py-0.5 rounded-full bg-zinc-200/80 text-zinc-800 border border-zinc-300/50">
              {currentVer}
            </span>
          </div>
          <p className="text-xs text-zinc-500 mt-1 leading-relaxed">
            轻量、坚固的多智能体持久化协作平台。基于 durable 语义打造可靠的会话调度与原生运维。
          </p>
        </div>
      </div>

      {/* 2. 版本状态与一键平滑升级专区 */}
      <StaleWorkNotice report={staleWork} error={staleWorkError} />
      <div className="rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-zinc-100">
          <div>
            <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-emerald-600" />
              版本状态与升级
            </h3>
            <p className="text-[11px] text-zinc-400 mt-0.5">
              支持一键脱钩平滑热重载，自动执行编译校验并优雅重连，无需手动登入终端。
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={checkingUpdate || upgrading}
              onClick={() => void handleCheckUpdate()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200/80 transition-colors disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${checkingUpdate ? 'animate-spin text-zinc-600' : ''}`} />
              <span>{checkingUpdate ? '检查中...' : '检查更新'}</span>
            </button>
          </div>
        </div>

        {/* 版本状态卡片 - 5 种互斥状态 */}
        {statusKind === 'loading' && (
          <div className="flex items-center gap-3 p-3.5 rounded-xl bg-zinc-50/80 border border-zinc-200/60">
            <div className="w-9 h-9 rounded-xl flex items-center justify-center bg-white border border-zinc-200 shadow-2xs shrink-0 text-zinc-500">
              <RefreshCw className="w-4 h-4 animate-spin" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-medium text-zinc-800">正在检查最新版本…</div>
              <p className="text-[11px] text-zinc-500 mt-0.5 break-words">
                正在从远端获取最新提交信息
              </p>
            </div>
          </div>
        )}

        {statusKind === 'error' && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-xl bg-amber-50/70 border border-amber-200/80">
            <div className="flex items-start sm:items-center gap-3">
              <div className="w-9 h-9 rounded-xl flex items-center justify-center bg-white border border-amber-200 shadow-2xs shrink-0 text-amber-600">
                <AlertCircle className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-semibold text-amber-900">
                    检查更新失败
                  </span>
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-200">
                    检查异常
                  </span>
                </div>
                <p className="text-[11px] text-amber-700 mt-0.5 break-all">
                  {updateResult?.error || '无法获取远端更新信息'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 self-end sm:self-auto shrink-0">
              <button
                type="button"
                disabled={checkingUpdate || upgrading}
                onClick={() => void handleCheckUpdate()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium text-amber-900 bg-amber-100 hover:bg-amber-200/80 transition-colors disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${checkingUpdate ? 'animate-spin' : ''}`} />
                <span>重新检查</span>
              </button>
            </div>
          </div>
        )}

        {statusKind === 'non-git' && (
          <div className="flex items-center justify-between p-3.5 rounded-xl bg-zinc-50/80 border border-zinc-200/60">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl flex items-center justify-center bg-white border border-zinc-200 shadow-2xs shrink-0 text-zinc-500">
                <Layers className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-medium text-zinc-800">
                    独立运行环境（非 Git 源码仓库）
                  </span>
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-zinc-100 text-zinc-600 border border-zinc-200">
                    单包环境
                  </span>
                </div>
                <p className="text-[11px] text-zinc-400 mt-0.5">
                  当前运行环境无 Git 仓库元数据，建议通过 npm、包管理器或镜像升级。
                </p>
              </div>
            </div>
          </div>
        )}

        {statusKind === 'has-update' && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-xl bg-blue-50/60 border border-blue-200/70">
            <div className="flex items-start sm:items-center gap-3">
              <div className="w-9 h-9 rounded-xl flex items-center justify-center bg-white border border-blue-200 shadow-2xs shrink-0 text-blue-600">
                <ArrowUpCircle className="w-5 h-5 animate-pulse" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-semibold text-blue-900">
                    发现可升级的新版本
                  </span>
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 border border-blue-200">
                    新提交: {updateResult?.latestCommit || '最新'}
                  </span>
                </div>
                <p className="text-[11px] text-blue-700 mt-0.5">
                  落后远程 master {updateResult?.commitsBehind ?? 0} 个提交
                </p>
              </div>
            </div>

            {!upgrading && (
              <button
                type="button"
                onClick={() => void handleStartUpgrade()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 shadow-xs transition-colors cursor-pointer shrink-0 self-end sm:self-auto"
              >
                <ArrowUpCircle className="w-4 h-4" />
                立即一键平滑升级
              </button>
            )}
          </div>
        )}

        {statusKind === 'up-to-date' && (
          <div className="flex items-center justify-between p-3.5 rounded-xl bg-zinc-50/80 border border-zinc-200/60">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl flex items-center justify-center bg-white border border-zinc-200 shadow-2xs shrink-0 text-emerald-600">
                <CheckCircle2 className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-medium text-zinc-800">
                    当前代码已是最新
                  </span>
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                    已是最新
                  </span>
                </div>
                <p className="text-[11px] text-zinc-400 mt-0.5">
                  当前已部署最新提交 ({versionInfo?.commit || '本地'})
                </p>
              </div>
            </div>
          </div>
        )}

        {/* 更新日志卡片 */}
        {statusKind === 'has-update' && Array.isArray(updateResult?.changelog) && updateResult.changelog.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs font-medium text-zinc-700">
              <span className="flex items-center gap-1.5">
                <GitCommit className="w-3.5 h-3.5 text-zinc-400" />
                待更新提交日志 ({updateResult.changelog.length})
              </span>
            </div>
            <div className="p-3 bg-zinc-950 text-zinc-200 rounded-xl font-mono text-[11px] max-h-36 overflow-y-auto space-y-1.5 shadow-inner">
              {updateResult.changelog.map((line, idx) => (
                <div key={idx} className="flex items-start gap-2 leading-relaxed">
                  <span className="text-emerald-400 select-none">›</span>
                  <span className="break-all">{typeof line === 'string' ? line : String(line)}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 升级进行中 4 阶段步骤指示器 */}
        {upgrading && (
          <div className="p-4 rounded-xl border border-emerald-200/80 bg-emerald-50/40 space-y-3.5 animate-in fade-in duration-200">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <RefreshCw className="w-4 h-4 text-emerald-600 animate-spin" />
                <span className="text-xs font-semibold text-emerald-900">平滑升级流水线执行中...</span>
              </div>
              <span className="text-[11px] font-mono text-emerald-700">步骤 {upgradeStep} / 4</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
              {PIPELINE_STEPS.map((step) => {
                const isFinished = upgradeStep > step.num || (upgradeStep === 4 && upgradeCompleted);
                const isCurrent = upgradeStep === step.num && !upgradeCompleted;
                return (
                  <div
                    key={step.num}
                    className={`p-2.5 rounded-lg border text-left transition-all ${
                      isFinished
                        ? 'bg-white border-emerald-300 shadow-2xs'
                        : isCurrent
                        ? 'bg-white border-emerald-500 shadow-xs ring-1 ring-emerald-500/30'
                        : 'bg-zinc-50/70 border-zinc-200/80 opacity-60'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-[10px] font-mono font-bold text-zinc-400">0{step.num}</span>
                      {isFinished ? (
                        <Check className="w-3.5 h-3.5 text-emerald-600" />
                      ) : isCurrent ? (
                        <RefreshCw className="w-3 h-3 text-emerald-600 animate-spin" />
                      ) : (
                        <span className="w-2 h-2 rounded-full bg-zinc-300" />
                      )}
                    </div>
                    <div className="text-xs font-semibold text-zinc-800">{step.title}</div>
                    <div className="text-[10px] text-zinc-400 leading-tight mt-0.5">{step.desc}</div>
                  </div>
                );
              })}
            </div>

            {upgradeCompleted ? (
              <div className="p-3 bg-emerald-100/80 border border-emerald-300 rounded-lg flex items-center justify-between text-xs text-emerald-900">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0" />
                  <span className="font-medium">升级完成并探活成功！页面将在 {countdown} 秒后自动刷新...</span>
                </div>
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="px-2.5 py-1 rounded bg-emerald-600 text-white font-medium hover:bg-emerald-500 text-[11px] cursor-pointer"
                >
                  立即刷新
                </button>
              </div>
            ) : (
              <p className="text-[11px] text-emerald-700 leading-relaxed">
                升级在后台脱钩执行，守护进程重启时可能会短暂断开网络，重连成功后将自动就绪。
              </p>
            )}
          </div>
        )}

        {inFlightWarning && (
          <div
            role="status"
            className="flex items-start gap-3 p-3.5 rounded-xl bg-amber-50/70 border border-amber-200/80"
          >
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="text-xs font-semibold text-amber-900">
                在途工作预检未能读取 runtime.db，已按无在途工作继续升级（依赖备份兜底）
              </div>
              <p className="text-[11px] text-amber-700 mt-0.5 break-all">
                原因：{inFlightWarning}
              </p>
            </div>
          </div>
        )}

        {upgradeError && (
          <div
            className={`p-3 rounded-lg border text-xs flex items-start gap-2 ${
              upgradeBlocked === null ? 'bg-red-50 border-red-200 text-red-700' : 'bg-amber-50 border-amber-200 text-amber-800'
            }`}
          >
            <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
            <div className="flex-1 space-y-1">
              {upgradeBlocked !== null && (
                <div className="font-semibold">有 {upgradeBlocked} 项工作在途，升级已拒绝（清单如下）</div>
              )}
              {/* 在途清单是一条一行：`whitespace-pre-line` 才不会被 HTML 折叠成一大段。 */}
              <span className="whitespace-pre-line leading-relaxed block">{upgradeError}</span>
            </div>
          </div>
        )}
      </div>

      {/* 3. 系统环境概要卡片 */}
      <div className="rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-xs space-y-3.5">
        <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-2">
          <Layers className="w-4 h-4 text-zinc-700" />
          系统环境概要
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          {/* 端口与 PID */}
          <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-200/60 space-y-1">
            <div className="flex items-center justify-between text-[11px] text-zinc-500 font-medium">
              <span className="flex items-center gap-1.5">
                <Network className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                监听端口 / PID
              </span>
            </div>
            <div className="font-mono text-xs font-semibold text-zinc-900 tracking-tight break-all select-all">
              :{versionInfo?.port ?? 3210} / PID {versionInfo?.pid ?? '-'}
            </div>
          </div>

          {/* 运行时间 */}
          <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-200/60 space-y-1">
            <div className="flex items-center justify-between text-[11px] text-zinc-500 font-medium">
              <span className="flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                运行时间
              </span>
            </div>
            <div className="font-mono text-xs font-semibold text-zinc-900 tracking-tight break-all select-all">
              {versionInfo?.uptimeFormatted || '刚刚启动'}
            </div>
          </div>

          {/* Node.js 运行时 */}
          <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-200/60 space-y-1">
            <div className="flex items-center justify-between text-[11px] text-zinc-500 font-medium">
              <span className="flex items-center gap-1.5">
                <Cpu className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                Node.js 运行时
              </span>
            </div>
            <div className="font-mono text-xs font-semibold text-zinc-900 tracking-tight break-all select-all">
              {versionInfo?.nodeVersion || '-'} ({versionInfo?.platform ?? '-'}-{versionInfo?.arch ?? '-'})
            </div>
          </div>

          {/* 当前提交 (Commit) */}
          <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-200/60 space-y-1">
            <div className="flex items-center justify-between text-[11px] text-zinc-500 font-medium">
              <span className="flex items-center gap-1.5">
                <GitCommit className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                当前提交 (Commit)
              </span>
              {versionInfo?.commit && (
                <button
                  type="button"
                  onClick={() => copyToClipboard(versionInfo.commit, 'commit')}
                  className="p-1 text-zinc-400 hover:text-zinc-600 rounded transition-colors cursor-pointer shrink-0"
                  title="复制 Commit Hash"
                >
                  {copiedKey === 'commit' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                </button>
              )}
            </div>
            <div className="font-mono text-xs font-semibold text-zinc-900 tracking-tight break-all select-all">
              {versionInfo?.commit ?? 'unknown'}
            </div>
          </div>

          {/* 数据持久化目录 (跨 2 列) */}
          <div className="sm:col-span-2 p-3 rounded-xl bg-zinc-50 border border-zinc-200/60 space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-zinc-500 font-medium">
              <span className="flex items-center gap-1.5">
                <HardDrive className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                数据持久化目录 (PI_BOT_DATA)
              </span>
              {versionInfo?.dataDir && (
                <button
                  type="button"
                  onClick={() => copyToClipboard(versionInfo.dataDir, 'dataDir')}
                  className="p-1 text-zinc-400 hover:text-zinc-600 rounded transition-colors flex-shrink-0 cursor-pointer"
                  title="复制目录路径"
                >
                  {copiedKey === 'dataDir' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                </button>
              )}
            </div>
            <div className="bg-white px-2.5 py-1.5 rounded-lg border border-zinc-200/60 font-mono text-xs text-zinc-800 break-all select-all">
              {versionInfo?.dataDir || '~/.pi-bot'}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

import React, { useEffect, useState } from 'react';
import { Activity, AlertTriangle, DatabaseZap, Flame, Gauge, RefreshCw, Timer, Zap } from 'lucide-react';
import type { LiveStateView, PromptPreviewView } from '../../types';
import { api } from '../../lib/api';
import { formatCacheHitRatio, formatTtft } from '../../lib/usage';
import { formatTokens } from '../../components/ContextRing';
import { InspectorSection } from './InspectorSection';
import { PromptPreviewSection } from './PromptPreviewSection';

interface RuntimeSectionProps {
  liveState?: LiveStateView | null;
  /**
   * 开发者视图开关（`ui.showTools`）。关着时「本轮提示词 / 系统提示词」既不发请求也不渲染 —— 普通视图的 DOM 里
   * 一个字节都没有（判据：`test/prompt-preview.test.ts` 的反控）。
   */
  developerMode?: boolean;
}

export const RuntimeSection: React.FC<RuntimeSectionProps> = ({
  liveState,
  developerMode = false,
}) => {
  const isRunning = Boolean(liveState?.running);
  const tokens = liveState?.contextTokens ?? 0;
  const windowTokens = liveState?.contextWindow;

  // 上下文用量计算
  const hasWindow = typeof windowTokens === 'number' && windowTokens > 0;
  const ratio = hasWindow ? Math.min(Math.max(tokens / windowTokens, 0), 1) : 0;
  const percent = hasWindow ? Math.round(ratio * 100) : null;

  // 进度条颜色：<65% 绿色，65%~85% 琥珀色，>85% 红色
  const progressColor =
    ratio > 0.85
      ? 'bg-rose-500'
      : ratio > 0.65
      ? 'bg-amber-500'
      : 'bg-emerald-500';

  // 轮次用量
  const turns = liveState?.turns ?? 0;
  const maxTurns = liveState?.maxTurns ?? 200;
  const turnsRatio = Math.min(Math.max(turns / maxTurns, 0), 1);

  // 缓存命中率、首字耗时 (TTFT) 与生成速度 (TPS)
  const cacheHitRatio =
    typeof liveState?.cacheHitRatio === 'number' && Number.isFinite(liveState.cacheHitRatio)
      ? Math.min(1, Math.max(0, liveState.cacheHitRatio))
      : null;
  const cacheHitPercent = cacheHitRatio !== null ? cacheHitRatio * 100 : null;
  const cacheHitPercentText = cacheHitRatio !== null ? formatCacheHitRatio(cacheHitRatio) : null;
  const cacheReadTokens =
    typeof liveState?.cacheReadTokens === 'number' && Number.isFinite(liveState.cacheReadTokens) && liveState.cacheReadTokens >= 0
      ? liveState.cacheReadTokens
      : 0;
  const ttftDisplay = formatTtft(liveState?.ttftMs);
  const tps =
    typeof liveState?.tokensPerSecond === 'number' &&
    Number.isFinite(liveState.tokensPerSecond) &&
    liveState.tokensPerSecond > 0
      ? liveState.tokensPerSecond
      : null;

  // 压缩状态
  const activeCompactions = liveState?.compactions ?? [];
  const compactionFailure = liveState?.compactionFailure;

  // 本轮提示词与系统提示词（T-i / R-18）：只在开发者视图里拉。一轮跑完（`running` 真→假）重拉一次。
  const [promptPreview, setPromptPreview] = useState<PromptPreviewView | null>(null);
  const [promptLoading, setPromptLoading] = useState(false);
  const [promptError, setPromptError] = useState<string | null>(null);
  const conversationId = liveState?.conversationId;
  useEffect(() => {
    if (!developerMode || !conversationId) {
      setPromptPreview(null);
      setPromptError(null);
      setPromptLoading(false);
      return undefined;
    }
    let cancelled = false;
    setPromptLoading(true);
    api<PromptPreviewView>(`/api/threads/${encodeURIComponent(conversationId)}/prompt-preview`)
      .then((data) => {
        if (cancelled) return;
        setPromptPreview(data);
        setPromptError(null);
      })
      .catch((error: Error) => {
        // 不吞：这一块自己说明读失败，别的监控不受牵连。
        if (cancelled) return;
        setPromptPreview(null);
        setPromptError(error?.message || '读取本轮提示词失败');
      })
      .finally(() => {
        if (!cancelled) setPromptLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [developerMode, conversationId, isRunning]);

  // 折叠时的单行高密度摘要：突出上下文比例、缓存命中率、首字耗时与 TPS
  const collapsedParts: string[] = [];
  if (hasWindow) {
    collapsedParts.push(`上下文 ${percent}% (${formatTokens(tokens)})`);
  } else if (tokens > 0) {
    collapsedParts.push(`上下文 ${formatTokens(tokens)}`);
  }
  if (cacheHitPercentText !== null) {
    collapsedParts.push(`缓存 ${cacheHitPercentText}`);
  }
  if (ttftDisplay !== null) {
    collapsedParts.push(`首字 ${ttftDisplay.value}${ttftDisplay.unit}`);
  }
  if (tps !== null) {
    collapsedParts.push(`${tps} tok/s`);
  }
  if (collapsedParts.length === 0) {
    collapsedParts.push(isRunning ? '运行中' : '上下文 0 tokens · 就绪');
  }
  const collapsedSummaryText = collapsedParts.join(' · ');

  return (
    <InspectorSection
      id="runtime"
      icon={Activity}
      title="运行状态"
      subtitle="上下文 · 缓存 · 首字 · TPS"
      collapsedSummary={
        <span className="font-mono text-[10px] text-[var(--text-secondary)]">
          {collapsedSummaryText}
        </span>
      }
      collapsedBarPercent={percent}
      collapsedBarColor={progressColor}
      defaultOpen={true}
      badge={
        isRunning ? (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/25 whitespace-nowrap shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse shrink-0" />
            <span>运行中{turns > 0 ? ` · ${turns}轮` : ''}</span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-muted)] whitespace-nowrap shrink-0">
            {percent !== null ? `${percent}%` : '就绪'}
          </span>
        )
      }
    >
      <div className="space-y-2.5">
        {/* 1. 上下文窗口 & 工具轮次 */}
        <div className="space-y-2">
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="flex items-center gap-1 text-[var(--text-secondary)] font-medium">
                <Gauge className="w-3 h-3 text-[var(--text-muted)]" />
                上下文窗口
              </span>
              <span className="font-mono text-[var(--text-secondary)] text-[10.5px]">
                {hasWindow ? (
                  <>
                    <span className="font-semibold text-[var(--text-primary)]">{formatTokens(tokens)}</span>
                    <span className="text-[var(--text-muted)] mx-0.5">/</span>
                    <span>{formatTokens(windowTokens)}</span>
                    <span className="text-[var(--text-muted)] ml-1">({percent}%)</span>
                  </>
                ) : tokens > 0 ? (
                  <span>{formatTokens(tokens)} tokens</span>
                ) : (
                  <span className="text-[var(--text-muted)]">0 tokens</span>
                )}
              </span>
            </div>

            <div className="h-1.5 w-full bg-[var(--bg-surface-2)] rounded-full overflow-hidden">
              <div
                className={`h-full transition-all duration-300 rounded-full ${progressColor}`}
                style={{ width: `${hasWindow ? Math.max(percent ?? 0, 2) : 2}%` }}
              />
            </div>
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="flex items-center gap-1 text-[var(--text-secondary)] font-medium">
                <Zap className="w-3 h-3 text-[var(--text-muted)]" />
                工具轮次
              </span>
              <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">
                <span className="font-semibold text-[var(--text-primary)]">{turns}</span>
                <span className="text-[var(--text-muted)] mx-0.5">/</span>
                <span>{maxTurns} 轮</span>
              </span>
            </div>

            <div className="h-1 w-full bg-[var(--bg-surface-2)] rounded-full overflow-hidden">
              <div
                className="h-full bg-[var(--accent-brand)] transition-all duration-300 rounded-full"
                style={{ width: `${Math.max(turnsRatio * 100, 2)}%` }}
              />
            </div>
          </div>
        </div>

        {/* 2. 缓存命中率 · 首字耗时 (TTFT) · 输出速度 (TPS) 三栏指标卡 */}
        <div className="grid grid-cols-3 gap-1.5 pt-1.5 border-t border-[var(--border-subtle)]">
          <div
            data-ui="runtime-cache-hit"
            className="rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-1.5 py-1.5 space-y-0.5 min-w-0"
          >
            <div className="flex items-center justify-between gap-1 text-[10px] text-[var(--text-muted)]">
              <span className="inline-flex items-center gap-1 whitespace-nowrap">
                <DatabaseZap className="w-2.5 h-2.5 shrink-0" />
                <span>缓存命中率</span>
              </span>
              {cacheReadTokens > 0 && (
                <span className="font-mono text-[9.5px] text-[var(--text-muted)] truncate">
                  {formatTokens(cacheReadTokens)}
                </span>
              )}
            </div>
            <div className="font-mono text-xs font-semibold tabular-nums">
              {cacheHitPercent !== null && cacheHitPercentText !== null ? (
                <span
                  className={
                    cacheHitPercent >= 50
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : cacheHitPercent > 0
                        ? 'text-sky-600 dark:text-sky-400'
                        : 'text-[var(--text-secondary)]'
                  }
                >
                  {cacheHitPercentText}
                </span>
              ) : (
                <span className="text-[var(--text-muted)] font-normal">—</span>
              )}
            </div>
          </div>

          <div
            data-ui="runtime-ttft"
            className="rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-1.5 py-1.5 space-y-0.5 min-w-0"
          >
            <div className="flex items-center justify-between gap-1 text-[10px] text-[var(--text-muted)]">
              <span className="inline-flex items-center gap-1 whitespace-nowrap">
                <Timer className="w-2.5 h-2.5 shrink-0" />
                <span>首字耗时</span>
              </span>
              <span className="font-mono text-[9.5px] text-[var(--text-muted)]">TTFT</span>
            </div>
            <div className="font-mono text-xs font-semibold tabular-nums">
              {ttftDisplay !== null ? (
                <span className="text-[var(--text-primary)]">
                  {ttftDisplay.value}{' '}
                  <span className="text-[10px] font-normal text-[var(--text-muted)]">{ttftDisplay.unit}</span>
                </span>
              ) : (
                <span className="text-[var(--text-muted)] font-normal">—</span>
              )}
            </div>
          </div>

          <div
            data-ui="runtime-tps"
            className="rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-1.5 py-1.5 space-y-0.5 min-w-0"
          >
            <div className="flex items-center justify-between gap-1 text-[10px] text-[var(--text-muted)]">
              <span className="inline-flex items-center gap-1 whitespace-nowrap">
                <Flame className="w-2.5 h-2.5 shrink-0" />
                <span>输出速度</span>
              </span>
              <span className="font-mono text-[9.5px] text-[var(--text-muted)]">TPS</span>
            </div>
            <div className="font-mono text-xs font-semibold tabular-nums">
              {tps !== null ? (
                <span className="text-[var(--text-primary)]">
                  {tps} <span className="text-[10px] font-normal text-[var(--text-muted)]">tok/s</span>
                </span>
              ) : (
                <span className="text-[var(--text-muted)] font-normal">—</span>
              )}
            </div>
          </div>
        </div>

        {/* 3. 系统提示词 & 本轮提示词（只在开发者视图里出现） */}
        <PromptPreviewSection
          developerMode={developerMode}
          preview={promptPreview}
          loading={promptLoading}
          error={promptError}
        />

        {/* 4. 上下文压缩监控状态 */}
        <div className="pt-1.5 border-t border-[var(--border-subtle)]">
          {activeCompactions.length > 0 ? (
            <div className="p-2 bg-amber-500/10 border border-amber-500/25 rounded-[var(--radius-md)] text-[11px] text-amber-800 dark:text-amber-200 flex items-center gap-2">
              <RefreshCw className="w-3.5 h-3.5 text-amber-500 animate-spin flex-shrink-0" />
              <div className="min-w-0">
                <span className="font-medium">上下文压缩进行中</span>
                <span className="text-[10px] text-amber-700 dark:text-amber-300 block truncate">
                  触发原因: {activeCompactions[0].trigger}
                </span>
              </div>
            </div>
          ) : compactionFailure ? (
            <div className="p-2 bg-rose-500/10 border border-rose-500/25 rounded-[var(--radius-md)] text-[11px] text-rose-800 dark:text-rose-200 flex items-center gap-2">
              <AlertTriangle className="w-3.5 h-3.5 text-rose-500 flex-shrink-0" />
              <div className="min-w-0">
                <span className="font-medium">压缩失败，等待重试</span>
                <span className="text-[10px] text-rose-700 dark:text-rose-300 block truncate">
                  {compactionFailure.error}
                </span>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)] px-0.5">
              <span>上下文压缩</span>
              <span className="text-[var(--text-secondary)]">正常</span>
            </div>
          )}
        </div>
      </div>
    </InspectorSection>
  );
};

import React, { useEffect, useState } from 'react';
import { Activity, AlertTriangle, Cpu, DatabaseZap, Flame, Gauge, RefreshCw, Zap } from 'lucide-react';
import type { BotConfig, LiveStateView, ModelInfo, PromptPreviewView, ThinkingLevel } from '../../types';
import { api } from '../../lib/api';
import { formatTokens } from '../../components/ContextRing';
import { InspectorSection } from './InspectorSection';
import { PromptPreviewSection } from './PromptPreviewSection';

interface RuntimeSectionProps {
  liveState?: LiveStateView | null;
  activeBot?: BotConfig | null;
  availableModels?: ModelInfo[];
  /**
   * 开发者视图开关（`ui.showTools`）。关着时「本轮提示词 / 系统提示词」既不发请求也不渲染 —— 普通视图的 DOM 里
   * 一个字节都没有（判据：`test/prompt-preview.test.ts` 的反控）。
   */
  developerMode?: boolean;
}

const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: '关闭',
  minimal: '极简',
  low: '浅度',
  medium: '中等',
  high: '深度',
  xhigh: '高阶',
  max: '最大',
};

export const RuntimeSection: React.FC<RuntimeSectionProps> = ({
  liveState,
  activeBot,
  availableModels = [],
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

  // 缓存命中率与生成速度 (TPS)
  const cacheHitRatio =
    typeof liveState?.cacheHitRatio === 'number' && Number.isFinite(liveState.cacheHitRatio)
      ? Math.min(1, Math.max(0, liveState.cacheHitRatio))
      : null;
  const cacheHitPercent = cacheHitRatio !== null ? Math.round(cacheHitRatio * 1000) / 10 : null;
  const cacheHitPercentText = cacheHitPercent !== null ? cacheHitPercent.toFixed(1) : null;
  const cacheReadTokens =
    typeof liveState?.cacheReadTokens === 'number' && Number.isFinite(liveState.cacheReadTokens) && liveState.cacheReadTokens >= 0
      ? liveState.cacheReadTokens
      : 0;
  const tps =
    typeof liveState?.tokensPerSecond === 'number' &&
    Number.isFinite(liveState.tokensPerSecond) &&
    liveState.tokensPerSecond > 0
      ? liveState.tokensPerSecond
      : null;

  // 当前模型与思考深度（优先取会话当前生效的 liveState.model）
  const currentModelId =
    liveState?.model?.modelId || activeBot?.model?.modelId || availableModels[0]?.id || '默认模型';
  const currentProvider = liveState?.model?.provider || activeBot?.model?.provider;
  const thinkingLevel: ThinkingLevel = liveState?.thinkingLevel || activeBot?.thinkingLevel || 'off';
  const thinkingText = THINKING_LABELS[thinkingLevel] || thinkingLevel;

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

  // 折叠时的单行高密度摘要：突出上下文比例、缓存命中率、TPS 与当前模型
  const collapsedParts: string[] = [];
  if (hasWindow) {
    collapsedParts.push(`上下文 ${percent}% (${formatTokens(tokens)})`);
  } else if (tokens > 0) {
    collapsedParts.push(`上下文 ${formatTokens(tokens)}`);
  }
  if (cacheHitPercentText !== null) {
    collapsedParts.push(`缓存 ${cacheHitPercentText}%`);
  }
  if (tps !== null) {
    collapsedParts.push(`${tps} tok/s`);
  }
  if (collapsedParts.length === 0) {
    collapsedParts.push(`${currentModelId} · 思考${thinkingText}`);
  } else {
    collapsedParts.push(currentModelId);
  }
  const collapsedSummaryText = collapsedParts.join(' · ');

  return (
    <InspectorSection
      id="runtime"
      icon={Activity}
      title="运行状态"
      subtitle="上下文 · 缓存 · TPS · 模型"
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

        {/* 2. 缓存命中率 & 生成速度 (TPS) 双栏指标卡 */}
        <div className="grid grid-cols-2 gap-1.5 pt-1.5 border-t border-[var(--border-subtle)]">
          <div
            data-ui="runtime-cache-hit"
            className="rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2 py-1.5 space-y-0.5"
          >
            <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
              <span className="inline-flex items-center gap-1">
                <DatabaseZap className="w-2.5 h-2.5" />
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
                  {cacheHitPercentText}%
                </span>
              ) : (
                <span className="text-[var(--text-muted)] font-normal">—</span>
              )}
            </div>
          </div>

          <div
            data-ui="runtime-tps"
            className="rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2 py-1.5 space-y-0.5"
          >
            <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
              <span className="inline-flex items-center gap-1">
                <Flame className="w-2.5 h-2.5" />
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

        {/* 3. 当前模型与思考深度 */}
        <div className="pt-1.5 border-t border-[var(--border-subtle)] space-y-1">
          <div className="flex items-center justify-between text-[11px]">
            <span className="flex items-center gap-1 text-[var(--text-secondary)] font-medium">
              <Cpu className="w-3 h-3 text-[var(--text-muted)]" />
              当前模型
            </span>
            {currentProvider && (
              <span className="text-[10px] text-[var(--text-muted)] uppercase font-mono">
                {currentProvider}
              </span>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 px-2 py-1.5 bg-[var(--bg-surface)] rounded-[var(--radius-md)] border border-[var(--border-subtle)]">
            <span
              className="text-xs font-medium text-[var(--text-primary)] truncate"
              title={currentModelId}
            >
              {currentModelId}
            </span>

            <span
              className={`text-[10px] px-1.5 py-0.5 rounded-[var(--radius-sm)] font-medium shrink-0 whitespace-nowrap ${
                thinkingLevel !== 'off'
                  ? 'bg-purple-500/15 text-purple-700 dark:text-purple-300 border border-purple-500/25'
                  : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
              }`}
            >
              思考: {thinkingText}
            </span>
          </div>
        </div>

        {/* 4. 系统提示词 & 本轮提示词（只在开发者视图里出现） */}
        <PromptPreviewSection
          developerMode={developerMode}
          preview={promptPreview}
          loading={promptLoading}
          error={promptError}
        />

        {/* 5. 上下文压缩监控状态 */}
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

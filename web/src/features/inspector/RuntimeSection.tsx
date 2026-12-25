import React, { useEffect, useMemo, useState } from 'react';
import { Activity, AlertTriangle, Gauge, RefreshCw, Zap } from 'lucide-react';
import type { ExtensionView, LiveStateView, PromptPreviewView } from '../../types';
import { api } from '../../lib/api';
import { evaluateRuntimeMetricCards } from '../../lib/extExpr';
import { useSlice } from '../../store/useStore';
import { formatTokens } from '../../components/ContextRing';
import { AcpUsageQuota } from '../../components/AcpUsageQuota';
import { RuntimeMetricsSlot } from '../extensions/RuntimeMetricsSlot';
import { ListSlot, useListSlot } from '../../plugins';
import { InspectorSection } from './InspectorSection';
import { PromptPreviewSection } from './PromptPreviewSection';
import { useI18n } from '../../lib/i18n';

interface RuntimeSectionProps {
  liveState?: LiveStateView | null;
  extensions?: readonly ExtensionView[];
  botId?: string | null;
  /** ACP Bot 不支持原生工具轮次、TTFT/TPS 指标、提示词预览与平台压缩监控，启用后隐藏不支持的项。 */
  isAcpBot?: boolean;
  acpAgentId?: string | null;
  /** 该 ACP 智能体是否支持订阅额度查询（当前仅 Antigravity `agy` 支持）。 */
  supportsAcpUsage?: boolean;
  /**
   * 开发者视图开关（`ui.showTools`）。关着时「本轮提示词 / 系统提示词」既不发请求也不渲染 —— 普通视图的 DOM 里
   * 一个字节都没有（判据：`test/prompt-preview.test.ts` 的反控）。
   */
  developerMode?: boolean;
}

export const RuntimeSection: React.FC<RuntimeSectionProps> = ({
  liveState,
  extensions,
  botId,
  isAcpBot = false,
  acpAgentId,
  supportsAcpUsage = true,
  developerMode = false,
}) => {
  const { t, locale } = useI18n();
  // `ChatArea` 用 `liveControlEqual` 订阅，token 帧交回的是上一份对象（#676）：`partial` 等流式字段
  // 停在旧值，再原样传给这里。自己订阅整份 `threads.live`（默认 `Object.is`），store 里有 live 就以它为准，
  // 于是 token 只重画这一块，不倒流回 ChatArea。`liveState` prop 留给不灌 store 的 `renderUi` / 组件测试。
  const storeLive = useSlice((state) => state.threads.live);
  const live = storeLive != null ? storeLive : (liveState ?? null);
  const isRunning = Boolean(live?.running);
  const tokens = live?.contextTokens ?? 0;
  const windowTokens = live?.contextWindow;

  // 上下文用量计算
  const hasWindow = typeof windowTokens === 'number' && windowTokens > 0;
  const ratio = hasWindow ? Math.min(Math.max(tokens / windowTokens, 0), 1) : 0;
  const percent = hasWindow ? Math.round(ratio * 100) : null;

  // 进度条颜色：<65% 主题强调色，65%~85% 琥珀色，>85% 红色
  const progressColor =
    ratio > 0.85
      ? 'bg-rose-500'
      : ratio > 0.65
      ? 'bg-amber-500'
      : 'bg-[var(--accent-brand)]';

  // 轮次用量
  const turns = live?.turns ?? 0;
  const maxTurns = live?.maxTurns ?? 200;
  const turnsRatio = Math.min(Math.max(turns / maxTurns, 0), 1);

  // 由已启用扩展通过 ui.runtimeMetrics 声明的运行指标卡（v1 兼容）+ Cordis 内核插件的 runtime.metrics 插槽；ACP Bot 拿不到故跳过
  const { cards: metricCards, summaryParts: metricSummaryParts } = useMemo(
    () => (isAcpBot ? { cards: [], summaryParts: [] } : evaluateRuntimeMetricCards(extensions, botId, live, locale)),
    [isAcpBot, extensions, botId, live, locale],
  );
  const kernelMetricSlots = useListSlot('runtime.metrics', undefined, botId ?? undefined);
  const { kernelSummaryParts, hasKernelMetricContent } = useMemo(() => {
    if (isAcpBot || kernelMetricSlots.length === 0) {
      return { kernelSummaryParts: [] as string[], hasKernelMetricContent: false };
    }
    const parts: string[] = [];
    let hasContent = false;
    for (const slotEntry of kernelMetricSlots) {
      try {
        const entrySummary = slotEntry.meta?.summarize?.(live, locale);
        if (Array.isArray(entrySummary)) {
          for (const part of entrySummary) {
            if (typeof part === 'string' && part.trim()) parts.push(part);
          }
        }
      } catch {
        // Isolate plugin summary error from inspector runtime section.
      }
      try {
        if (slotEntry.meta?.hasContent ? slotEntry.meta.hasContent(live) : true) {
          hasContent = true;
        }
      } catch {
        // Isolate plugin visibility check error.
      }
    }
    return { kernelSummaryParts: parts, hasKernelMetricContent: hasContent };
  }, [isAcpBot, kernelMetricSlots, live, locale]);

  // 压缩状态
  const activeCompactions = live?.compactions ?? [];
  const compactionFailure = live?.compactionFailure;

  // 本轮提示词与系统提示词（T-i / R-18）：只在开发者视图里拉。一轮跑完（`running` 真→假）重拉一次；ACP Bot 跳过。
  const [promptPreview, setPromptPreview] = useState<PromptPreviewView | null>(null);
  const [promptLoading, setPromptLoading] = useState(false);
  const [promptError, setPromptError] = useState<string | null>(null);
  const conversationId = live?.conversationId;
  useEffect(() => {
    if (!developerMode || !conversationId || isAcpBot) {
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
        setPromptError(error?.message || t('ws.runtime.loadPromptFailed'));
      })
      .finally(() => {
        if (!cancelled) setPromptLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [developerMode, conversationId, isRunning, isAcpBot]);

  // 折叠时的单行高密度摘要：上下文比例 + 各扩展贡献的运行指标摘要
  const collapsedParts: string[] = [];
  if (hasWindow) {
    collapsedParts.push(t('ws.runtime.contextWindowPct', { pct: percent ?? 0, tokens: formatTokens(tokens) }));
  } else if (tokens > 0) {
    collapsedParts.push(t('ws.runtime.contextTokens', { tokens: formatTokens(tokens) }));
  }
  if (!isAcpBot) {
    for (const part of metricSummaryParts) {
      collapsedParts.push(part);
    }
    for (const part of kernelSummaryParts) {
      collapsedParts.push(part);
    }
  }
  if (collapsedParts.length === 0) {
    collapsedParts.push(isRunning ? t('ws.runtime.running') : t('ws.runtime.ready'));
  }
  const collapsedSummaryText = collapsedParts.join(' · ');

  const showAcpUsage = Boolean(isAcpBot && acpAgentId && supportsAcpUsage !== false);

  const subtitleText = isAcpBot
    ? showAcpUsage
      ? t('ws.runtime.subContextQuota')
      : t('ws.runtime.subContext')
    : metricCards.length > 0 || hasKernelMetricContent
    ? t('ws.runtime.subFullMetrics')
    : t('ws.runtime.subContextTurnsCompaction');

  return (
    <InspectorSection
      id="runtime"
      icon={Activity}
      title={t('ws.runtime.title')}
      subtitle={subtitleText}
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
          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-700 dark:text-sky-300 whitespace-nowrap shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse shrink-0" />
            <span>{t('ws.runtime.running')}{!isAcpBot && turns > 0 ? t('ws.runtime.turnsInline', { turns }) : ''}</span>
          </span>
        ) : (
          <span className="text-[11px] font-mono tabular-nums text-[var(--text-muted)] whitespace-nowrap shrink-0">
            {percent !== null ? `${percent}%` : t('ws.runtime.idleReady')}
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
                {t('ws.runtime.contextWindow')}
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
                className={`h-full transition-[width] duration-300 rounded-full ${progressColor}`}
                style={{ width: `${hasWindow ? Math.max(percent ?? 0, 2) : 2}%` }}
              />
            </div>
          </div>

          {!isAcpBot && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="flex items-center gap-1 text-[var(--text-secondary)] font-medium">
                  <Zap className="w-3 h-3 text-[var(--text-muted)]" />
                  {t('ws.runtime.toolTurns')}
                </span>
                <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">
                  <span className="font-semibold text-[var(--text-primary)]">{turns}</span>
                  <span className="text-[var(--text-muted)] mx-0.5">/</span>
                  <span>{t('ws.runtime.maxTurnsUnit', { max: maxTurns })}</span>
                </span>
              </div>

              <div className="h-1 w-full bg-[var(--bg-surface-2)] rounded-full overflow-hidden">
                <div
                  className="h-full bg-[var(--accent-brand)] transition-[width] duration-300 rounded-full"
                  style={{ width: `${Math.max(turnsRatio * 100, 2)}%` }}
                />
              </div>
            </div>
          )}
        </div>

        {/* 1.5 ACP 账号订阅额度（按需点击触发，不后台轮询） */}
        {showAcpUsage && acpAgentId && <AcpUsageQuota agentId={acpAgentId} variant="inspector" />}

        {/* 2. 扩展声明的运行指标卡（v1 ui.runtimeMetrics + Cordis runtime.metrics 插槽） */}
        {!isAcpBot && <RuntimeMetricsSlot cards={metricCards} />}
        {!isAcpBot && (
          <ListSlot
            name="runtime.metrics"
            botId={botId ?? undefined}
            slotProps={{ liveState: live, botId: botId ?? null, isAcpBot }}
          />
        )}

        {/* 3. 系统提示词 & 本轮提示词（只在开发者视图里出现；ACP Bot 跳过） */}
        {!isAcpBot && (
          <PromptPreviewSection
            developerMode={developerMode}
            preview={promptPreview}
            loading={promptLoading}
            error={promptError}
          />
        )}

        {/* 4. 上下文压缩监控状态 */}
        {!isAcpBot && (
          <div className="pt-1.5 border-t border-[var(--border-subtle)]">
            {activeCompactions.length > 0 ? (
              <div className="p-2 bg-amber-500/10 border border-amber-500/25 rounded-[var(--radius-md)] text-[11px] text-amber-800 dark:text-amber-200 flex items-center gap-2">
                <RefreshCw className="w-3.5 h-3.5 text-amber-500 animate-spin flex-shrink-0" />
                <span className="font-medium min-w-0 truncate">{t('ws.runtime.compacting')}</span>
              </div>
            ) : compactionFailure ? (
              <div className="p-2 bg-rose-500/10 border border-rose-500/25 rounded-[var(--radius-md)] text-[11px] text-rose-800 dark:text-rose-200 flex items-center gap-2">
                <AlertTriangle className="w-3.5 h-3.5 text-rose-500 flex-shrink-0" />
                <div className="min-w-0">
                  <span className="font-medium">{t('ws.runtime.compactionFailed')}</span>
                  <span className="text-[10px] text-rose-700 dark:text-rose-300 block truncate">
                    {compactionFailure.error}
                  </span>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)] px-0.5">
                <span>{t('ws.runtime.compaction')}</span>
                <span className="text-[var(--text-secondary)]">{t('ws.runtime.normal')}</span>
              </div>
            )}
          </div>
        )}
      </div>
    </InspectorSection>
  );
};

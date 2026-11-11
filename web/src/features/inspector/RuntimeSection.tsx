import React from 'react';
import { Activity, AlertTriangle, Cpu, Gauge, RefreshCw, Zap } from 'lucide-react';
import type { BotConfig, LiveStateView, ModelInfo, ThinkingLevel } from '../../types';
import { formatTokens } from '../../components/ContextRing';
import { InspectorSection } from './InspectorSection';

interface RuntimeSectionProps {
  liveState?: LiveStateView | null;
  activeBot?: BotConfig | null;
  availableModels?: ModelInfo[];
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

  // 当前模型与思考深度
  const currentModelId =
    activeBot?.model?.modelId || availableModels[0]?.id || '默认模型';
  const currentProvider = activeBot?.model?.provider;
  const thinkingLevel: ThinkingLevel = activeBot?.thinkingLevel || 'off';
  const thinkingText = THINKING_LABELS[thinkingLevel] || thinkingLevel;

  // 压缩状态
  const activeCompactions = liveState?.compactions ?? [];
  const compactionFailure = liveState?.compactionFailure;

  return (
    <InspectorSection
      id="runtime"
      icon={Activity}
      title="底座运行监控"
      subtitle="上下文 · 轮次 · 思考深度"
      defaultOpen={false}
      badge={
        isRunning ? (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-blue-50 text-blue-700 border border-blue-200/60 whitespace-nowrap shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse shrink-0" />
            <span>运行中</span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-zinc-100 text-zinc-500 whitespace-nowrap shrink-0">
            就绪
          </span>
        )
      }
    >
      <div className="space-y-3">
        {/* 1. 上下文窗口用量 */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="flex items-center gap-1 text-zinc-600 font-medium">
              <Gauge className="w-3 h-3 text-zinc-400" />
              上下文窗口
            </span>
            <span className="font-mono text-zinc-700 text-[10.5px]">
              {hasWindow ? (
                <>
                  <span className="font-semibold text-zinc-900">{formatTokens(tokens)}</span>
                  <span className="text-zinc-400 mx-0.5">/</span>
                  <span>{formatTokens(windowTokens)}</span>
                  <span className="text-zinc-400 ml-1">({percent}%)</span>
                </>
              ) : tokens > 0 ? (
                <span>{formatTokens(tokens)} tokens</span>
              ) : (
                <span className="text-zinc-400">0 tokens</span>
              )}
            </span>
          </div>

          <div className="h-1.5 w-full bg-zinc-100 rounded-full overflow-hidden">
            <div
              className={`h-full transition-all duration-300 rounded-full ${progressColor}`}
              style={{ width: `${hasWindow ? Math.max(percent ?? 0, 2) : 2}%` }}
            />
          </div>
        </div>

        {/* 2. 工具轮次用量 */}
        <div className="space-y-1.5 pt-1 border-t border-zinc-100">
          <div className="flex items-center justify-between text-[11px]">
            <span className="flex items-center gap-1 text-zinc-600 font-medium">
              <Zap className="w-3 h-3 text-zinc-400" />
              工具轮次
            </span>
            <span className="font-mono text-[10.5px] text-zinc-700">
              <span className="font-semibold text-zinc-900">{turns}</span>
              <span className="text-zinc-400 mx-0.5">/</span>
              <span>{maxTurns} turns</span>
            </span>
          </div>

          <div className="h-1.5 w-full bg-zinc-100 rounded-full overflow-hidden">
            <div
              className="h-full bg-indigo-500 transition-all duration-300 rounded-full"
              style={{ width: `${Math.max(turnsRatio * 100, 2)}%` }}
            />
          </div>
        </div>

        {/* 3. 当前模型与思考深度 */}
        <div className="pt-2 border-t border-zinc-100 space-y-1.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="flex items-center gap-1 text-zinc-600 font-medium">
              <Cpu className="w-3 h-3 text-zinc-400" />
              当前执行模型
            </span>
            {currentProvider && (
              <span className="text-[10px] text-zinc-400 uppercase font-mono">
                {currentProvider}
              </span>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 p-2 bg-zinc-50 rounded-xl border border-zinc-100">
            <span
              className="text-xs font-medium text-zinc-800 truncate"
              title={currentModelId}
            >
              {currentModelId}
            </span>

            <span
              className={`text-[10px] px-2 py-0.5 rounded-md font-medium shrink-0 whitespace-nowrap ${
                thinkingLevel !== 'off'
                  ? 'bg-purple-100 text-purple-800 border border-purple-200/60'
                  : 'bg-zinc-200/70 text-zinc-600'
              }`}
            >
              思考: {thinkingText}
            </span>
          </div>
        </div>

        {/* 4. 上下文压缩监控状态 */}
        <div className="pt-2 border-t border-zinc-100">
          {activeCompactions.length > 0 ? (
            <div className="p-2 bg-amber-50 border border-amber-200/80 rounded-xl text-[11px] text-amber-900 flex items-center gap-2">
              <RefreshCw className="w-3.5 h-3.5 text-amber-600 animate-spin flex-shrink-0" />
              <div className="min-w-0">
                <span className="font-medium">上下文压缩进行中</span>
                <span className="text-[10px] text-amber-700 block truncate">
                  触发原因: {activeCompactions[0].trigger}
                </span>
              </div>
            </div>
          ) : compactionFailure ? (
            <div className="p-2 bg-rose-50 border border-rose-200/80 rounded-xl text-[11px] text-rose-900 flex items-center gap-2">
              <AlertTriangle className="w-3.5 h-3.5 text-rose-600 flex-shrink-0" />
              <div className="min-w-0">
                <span className="font-medium">压缩失败，等待重试</span>
                <span className="text-[10px] text-rose-700 block truncate">
                  {compactionFailure.error}
                </span>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between text-[10.5px] text-zinc-400 px-0.5">
              <span>压缩调度</span>
              <span className="text-zinc-500">正常</span>
            </div>
          )}
        </div>
      </div>
    </InspectorSection>
  );
};

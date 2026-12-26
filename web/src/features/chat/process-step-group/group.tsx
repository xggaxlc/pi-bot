import React, { useEffect, useMemo, useState } from 'react';
import { AlertCircle, ChevronDown, Maximize2, Sparkles, Wrench } from 'lucide-react';
import {
  entriesToProcessItems,
  formatProcessDuration,
  getToolLabel,
  type ProcessGroupView,
} from '../../../lib/processGroup';
import { getCachedProcessRange, processRangeCacheKey } from '../../../lib/processRangeCache';
import { getToolInputSummary } from '../../../lib/toolDisplay';
import type { BotConfig, ThreadEntry } from '../../../types';
import { BotAvatarIcon } from '../../../components/BotAvatarIcon';
import { EntryTimestamp } from '../../../components/EntryTimestamp';
import { ProcessStepDetailDialog } from '../ProcessStepDetailDialog';
import { StatusTag, ToolStepIcon } from '../ToolInvocationPanel';
import { useLazyProcessRanges } from './useLazyProcessRanges.js';
import {
  CollapsibleContent,
  SingleThinkingContent,
  SingleToolContent,
  ThinkingDetailRow,
  ToolDetailRow,
  formatGroupSummary,
  getGroupActivityStats,
  hasToolDetailContent,
} from './details.js';
import { useI18n } from '../../../lib/i18n';
import { useToolLabelsVersion } from '../../../plugins';

const STEP_PAGE_INITIAL = 50;
const STEP_PAGE_STEP = 100;
// Align duration with the 11.5px summary label and tight line box so glyphs stay centered.
// Avoid text-box cap/alphabetic here: CJK fallback fonts (e.g. PingFang SC) have taller sCapHeight
// metrics that push Latin digits ~0.9px downward when trimmed.
const GROUP_DURATION_CLASS =
  'inline-flex items-center text-[11.5px] font-normal leading-none text-[color-mix(in_srgb,var(--text-muted)_80%,transparent)] tabular-nums flex-shrink-0';

export interface ProcessStepGroupProps {
  group: ProcessGroupView;
  showThinking?: boolean;
  showTools?: boolean;
  /** 齐左对齐（无左侧头像列，如协作任务详情弹窗），不加 `pl-11` 缩进。 */
  flush?: boolean;
  /** 默认是否展开（测试或受控场景用，默认折叠）。 */
  defaultOpen?: boolean;
  /** 当此过程组是本轮助手回复的第一个可见块时，由它承载头像与名字，避免总结条悬在头像上方。 */
  turnHeader?: {
    activeBot: BotConfig | null;
    timestamp?: number;
    timestampFallback?: string;
    timestampLabel?: string;
    streaming?: boolean;
  };
}

/**
 * 时间线上的「中间过程折叠组」：把连续的 thinking-only 回合与工具调用收拢为一行轻量时间线轨道摘要，
 * 避免每个中间步骤单独占一个头像气泡或厚重卡片。
 */
export const ProcessStepGroup: React.FC<ProcessStepGroupProps> = ({
  group,
  showThinking = true,
  showTools = true,
  flush = false,
  defaultOpen = false,
  turnHeader,
}) => {
  const { t } = useI18n();
  useToolLabelsVersion();
  const [open, setOpen] = useState(defaultOpen);
  const [zoomIndex, setZoomIndex] = useState<number | null>(null);
  const [visibleCount, setVisibleCount] = useState(STEP_PAGE_INITIAL);

  useEffect(() => {
    setVisibleCount(STEP_PAGE_INITIAL);
  }, [group.id]);

  const lazyRanges = group.lazyRanges ?? [];
  const hasLazy = lazyRanges.length > 0;
  const {
    loadedMap,
    loading: lazyLoading,
    loadingMore: lazyLoadingMore,
    error: lazyError,
    retry: retryLazy,
    loadMore: loadMoreLazy,
  } = useLazyProcessRanges({ open, lazyRanges });

  const lazyItems = useMemo(() => {
    if (!hasLazy) return [];
    const collected: ThreadEntry[] = [];
    const seen = new Set<string>();
    for (const range of lazyRanges) {
      const key = processRangeCacheKey(range.conversationId, range.startSeq, range.endSeq);
      const cached = loadedMap[key] ?? getCachedProcessRange(range.conversationId, range.startSeq, range.endSeq);
      if (!cached) continue;
      for (const entry of cached.entries) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        collected.push(entry);
      }
    }
    return entriesToProcessItems(collected, { showThinking, showTools });
  }, [hasLazy, lazyRanges, loadedMap, showThinking, showTools]);

  const allItems = useMemo(() => {
    if (!hasLazy) return group.items;
    if (group.items.length === 0) return lazyItems;
    const seenEntryIds = new Set<string>();
    for (const item of lazyItems) {
      if (item.entryId) seenEntryIds.add(item.entryId);
    }
    const tail = group.items.filter((item) => !item.entryId || !seenEntryIds.has(item.entryId));
    // 懒加载区间按 seq 升序返回、窗内步骤同样按 seq 递增，合并时按原始记录序号归位，
    // 不能把整段懒加载步骤拼在最前面（#732）。没有 seq 的实时步骤保持原相对顺序，
    // 落在有 seq 的步骤之后。
    return [...tail, ...lazyItems]
      .map((item, index) => ({ item, index }))
      .sort((a, b) => {
        const left = typeof a.item.seq === 'number' && Number.isFinite(a.item.seq) ? a.item.seq : Number.POSITIVE_INFINITY;
        const right = typeof b.item.seq === 'number' && Number.isFinite(b.item.seq) ? b.item.seq : Number.POSITIVE_INFINITY;
        return left === right ? a.index - b.index : left - right;
      })
      .map(({ item }) => item);
  }, [hasLazy, lazyItems, group.items]);

  const hasMoreRemote = hasLazy && lazyRanges.some((range) => {
    const key = processRangeCacheKey(range.conversationId, range.startSeq, range.endSeq);
    const cached = loadedMap[key] ?? getCachedProcessRange(range.conversationId, range.startSeq, range.endSeq);
    return Boolean(cached?.hasMore && cached.nextFromSeq !== null);
  });

  const displayedItems = allItems.length > visibleCount ? allItems.slice(0, visibleCount) : allItems;

  const singleItem = !hasLazy && group.items.length === 1 ? group.items[0] : null;
  const isSingleTool = singleItem?.kind === 'tool';
  const isSingleThinking = singleItem?.kind === 'thinking';
  const singleHasExpandableBody = !isSingleTool
    ? true
    : hasToolDetailContent(singleItem) || singleItem.status === 'running' || singleItem.status === 'pending';
  const singleLabelArgs = isSingleTool ? (singleItem.toolArgs ?? singleItem.toolArgsPreview) : undefined;
  const singleInputSummary = isSingleTool
    ? getToolInputSummary(singleItem.toolName, singleLabelArgs)
    : '';
  const stats = getGroupActivityStats(group, { showTools });
  const summary = !singleItem ? formatGroupSummary(group, stats) : null;

  const renderLeadIcon = () => {
    if (stats.runningTools.length > 0) {
      return <Wrench className="w-3.5 h-3.5 text-amber-500 animate-pulse flex-shrink-0" />;
    }
    if (stats.runningThinking) {
      return <Sparkles className="w-3.5 h-3.5 text-amber-500 animate-pulse flex-shrink-0" />;
    }
    if (stats.pendingTools.length > 0) {
      return <Wrench className="w-3.5 h-3.5 text-amber-500/80 flex-shrink-0" />;
    }
    if (group.failedCount > 0) {
      return <AlertCircle className="w-3.5 h-3.5 text-rose-500 flex-shrink-0" />;
    }
    if (isSingleTool) {
      return <ToolStepIcon toolName={singleItem.toolName} />;
    }
    if (group.toolCount > 0) {
      return <Wrench className="w-3.5 h-3.5 text-[var(--text-muted)] opacity-80 flex-shrink-0" />;
    }
    return <Sparkles className="w-3.5 h-3.5 text-amber-500/75 flex-shrink-0" />;
  };

  const toolPreview =
    !singleItem && !summary?.includesToolLabel && group.toolLabels.length > 0
      ? ` · ${group.toolLabels.slice(0, 3).join('、')}${group.toolLabels.length > 3 ? '…' : ''}`
      : '';

  const showInlineProcessingBadge = Boolean(group.live && !stats.hasActive && !turnHeader);
  const groupDuration =
    !stats.hasActive && !group.live
      ? formatProcessDuration(singleItem ? (singleItem.durationMs ?? group.durationMs) : group.durationMs)
      : '';
  const hasTurnTimestamp =
    Boolean(turnHeader) &&
    ((typeof turnHeader?.timestamp === 'number' &&
      (turnHeader.timestamp > 0 || Boolean(turnHeader.timestampFallback))) ||
      Boolean(turnHeader?.timestampLabel));

  const headerInner = (
    <>
      {renderLeadIcon()}
      {isSingleTool ? (
        singleItem.status === 'running' ? (
          <>
            <span className="font-medium text-[var(--text-secondary)] shrink-0">
              {t('chat.process.runningSingle', { tool: getToolLabel(singleItem.toolName, singleLabelArgs) })}
              {singleItem.nestedTools && singleItem.nestedTools.length > 0 && (
                <span className="font-normal text-[var(--text-muted)]">{t('chat.process.nestedSteps', { count: singleItem.nestedTools.length })}</span>
              )}
            </span>
            {singleInputSummary && (
              <span className="font-mono text-[11px] text-[var(--text-muted)] truncate min-w-0">
                {singleInputSummary}
              </span>
            )}
          </>
        ) : (
          <>
            <span
              className={
                singleItem.failed
                  ? 'font-medium text-[var(--text-secondary)] shrink-0'
                  : 'font-normal text-[var(--text-muted)] group-hover/step:text-[var(--text-secondary)] transition-colors shrink-0'
              }
            >
              {getToolLabel(singleItem.toolName, singleLabelArgs)}
              {singleItem.nestedTools && singleItem.nestedTools.length > 0 && (
                <span className="opacity-80">{t('chat.process.nestedSteps', { count: singleItem.nestedTools.length })}</span>
              )}
            </span>
            <StatusTag failed={singleItem.failed} status={singleItem.status} subtle />
            {singleInputSummary && (
              <span className="font-mono text-[10.5px] text-[color-mix(in_srgb,var(--text-muted)_80%,transparent)] truncate min-w-0">
                {singleInputSummary}
              </span>
            )}
            {groupDuration && (
              <span className={GROUP_DURATION_CLASS}>
                {groupDuration}
              </span>
            )}
          </>
        )
      ) : isSingleThinking ? (
        <>
          <span
            className={
              singleItem.status === 'running'
                ? 'font-medium text-[var(--text-secondary)] truncate'
                : 'font-normal text-[var(--text-muted)] group-hover/step:text-[var(--text-secondary)] transition-colors truncate'
            }
          >
            {singleItem.status === 'running' ? t('chat.md.thinkingInProgress') : t('chat.md.thinkingDone')}
          </span>
          {groupDuration && (
            <span className={GROUP_DURATION_CLASS}>
              · {groupDuration}
            </span>
          )}
        </>
      ) : (
        <>
          <span
            className={
              stats.hasActive || group.failedCount > 0
                ? 'font-medium text-[var(--text-secondary)] truncate'
                : 'font-normal text-[var(--text-muted)] group-hover/step:text-[var(--text-secondary)] transition-colors truncate'
            }
          >
            {summary?.text}
            {toolPreview && (
              <span className="font-normal opacity-80">{toolPreview}</span>
            )}
          </span>
          {groupDuration && (
            <span className={GROUP_DURATION_CLASS}>
              · {groupDuration}
            </span>
          )}
          {group.failedCount > 0 && (
            <span className="inline-flex items-center text-[10px] text-rose-700 dark:text-rose-300 bg-rose-500/10 border border-rose-500/20 px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none flex-shrink-0">
              {group.failedCount}{t('chat.process.failedItems')}
            </span>
          )}
        </>
      )}
      {showInlineProcessingBadge && (
        <span className="inline-flex items-center gap-1 text-[10.5px] leading-none text-[var(--accent-brand)] flex-shrink-0 ml-0.5">
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-brand)] animate-pulse" />
          <span>{t('chat.live.processing')}</span>
        </span>
      )}
      {singleHasExpandableBody && (
        <span className="inline-flex items-center gap-0.5 text-[11px] leading-none text-[var(--text-muted)] flex-shrink-0 ml-0.5">
          <ChevronDown
            className={`w-3.5 h-3.5 transition-transform duration-150 ${open ? 'rotate-0' : '-rotate-90'}`}
          />
        </span>
      )}
    </>
  );

  const canZoomSingleItem = Boolean(singleItem && (isSingleThinking || hasToolDetailContent(singleItem)));

  const groupBody = (
    <div
      className={turnHeader || flush ? 'min-w-0 select-none' : 'pl-11 pr-2 my-0.5 min-w-0 select-none'}
      data-process-group=""
    >
      <div className="group/step-row inline-flex items-center gap-1 max-w-full">
        {singleHasExpandableBody ? (
          <button
            type="button"
            data-process-header=""
            data-process-summary={singleItem ? undefined : ''}
            aria-expanded={open}
            onClick={() => setOpen((prev) => !prev)}
            className={`group/step inline-flex items-center gap-1.5 max-w-full min-w-0 py-0.5 px-2 ${flush ? '' : '-ml-2'} rounded-[var(--radius-sm)] text-[11.5px] text-[var(--text-muted)] ${singleItem ? 'bg-[color-mix(in_srgb,var(--bg-surface-2)_52%,transparent)] hover:bg-[color-mix(in_srgb,var(--bg-surface-2)_90%,transparent)]' : 'bg-transparent hover:bg-[color-mix(in_srgb,var(--bg-surface-2)_55%,transparent)]'} hover:text-[var(--text-secondary)] transition-colors cursor-pointer text-left`}
          >
            {headerInner}
          </button>
        ) : (
          <div
            data-process-header=""
            data-process-summary={singleItem ? undefined : ''}
            className={`inline-flex items-center gap-1.5 max-w-full min-w-0 py-0.5 px-2 ${flush ? '' : '-ml-2'} rounded-[var(--radius-sm)] text-[11.5px] text-[var(--text-muted)] ${singleItem ? 'bg-[color-mix(in_srgb,var(--bg-surface-2)_52%,transparent)]' : 'bg-transparent'} text-left`}
          >
            {headerInner}
          </div>
        )}
        {canZoomSingleItem && (
          <button
            type="button"
            onClick={() => setZoomIndex(0)}
            title={t('chat.md.enlargeAria')}
            aria-label={t('chat.md.enlargeAria')}
            className="inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-muted)] opacity-50 group-hover/step-row:opacity-90 hover:!opacity-100 hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-[color,background-color,opacity] cursor-pointer flex-shrink-0"
          >
            <Maximize2 className="w-3 h-3" />
          </button>
        )}
      </div>

      {singleHasExpandableBody && (
        <CollapsibleContent open={open} className="pt-1">
          <div data-process-track="" className="ml-1.5 pl-3 border-l border-[var(--border-strong)] max-w-2xl space-y-1.5">
            {isSingleTool ? (
              <SingleToolContent item={singleItem} open={open} onZoom={() => setZoomIndex(0)} />
            ) : isSingleThinking ? (
              <SingleThinkingContent item={singleItem} open={open} onZoom={() => setZoomIndex(0)} />
            ) : (
              <>
                {displayedItems.map((item, idx) =>
                  item.kind === 'thinking' ? (
                    <ThinkingDetailRow key={item.key} item={item} onZoom={() => setZoomIndex(idx)} />
                  ) : (
                    <ToolDetailRow key={item.key} item={item} onZoom={() => setZoomIndex(idx)} />
                  ),
                )}
                {lazyLoading && (
                  <div className="py-1 px-2 text-xs text-[var(--text-muted)]">{t('chat.process.loadingSteps')}</div>
                )}
                {lazyError && (
                  <div className="py-1 px-2 text-xs text-rose-600 dark:text-rose-400 flex items-center gap-2">
                    <span>{lazyError}</span>
                    <button
                      type="button"
                      onClick={retryLazy}
                      className="underline hover:opacity-80 cursor-pointer"
                    >
                      {t('common.retry')}
                    </button>
                  </div>
                )}
                {allItems.length > visibleCount ? (
                  <div className="pt-0.5 px-2">
                    <button
                      type="button"
                      onClick={() => setVisibleCount((prev) => prev + STEP_PAGE_STEP)}
                      className="text-[11px] text-[var(--accent-brand)] hover:underline cursor-pointer py-0.5"
                    >
                      {t('chat.process.showMoreSteps', { remaining: allItems.length - visibleCount })}
                    </button>
                  </div>
                ) : hasMoreRemote ? (
                  <div className="pt-0.5 px-2">
                    <button
                      type="button"
                      disabled={lazyLoadingMore}
                      onClick={() => void loadMoreLazy()}
                      className="text-[11px] text-[var(--accent-brand)] hover:underline disabled:opacity-60 cursor-pointer py-0.5"
                    >
                      {lazyLoadingMore ? t('chat.process.loadingMore') : t('chat.process.loadRest')}
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </div>
        </CollapsibleContent>
      )}

      {zoomIndex !== null && (
        <ProcessStepDetailDialog
          open
          items={allItems}
          initialIndex={zoomIndex}
          onOpenChange={(next) => {
            if (!next) setZoomIndex(null);
          }}
        />
      )}
    </div>
  );

  if (!turnHeader) return groupBody;

  return (
    <div data-assistant-row="" className="flex items-start gap-3">
      <div data-assistant-avatar="" className="mt-0.5 select-none shrink-0">
        <BotAvatarIcon
          avatar={turnHeader.activeBot?.avatar}
          name={turnHeader.activeBot?.name || 'Bot'}
          size="md"
        />
      </div>
      <div data-assistant-body="" className="flex-1 min-w-0 max-w-[760px] space-y-1">
        <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)] select-none">
          <span className="font-semibold text-[var(--text-primary)]">
            {turnHeader.activeBot?.name || t('chat.live.agentFallback')}
          </span>
          {turnHeader.streaming ? (
            <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--accent-brand)]">
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-brand)] animate-pulse" />
              <span>{t('chat.live.processing')}</span>
            </span>
          ) : hasTurnTimestamp ? (
            <>
              <span className="text-[10px]">·</span>
              <span className="tabular-nums">
                {typeof turnHeader.timestamp === 'number' ? (
                  <EntryTimestamp ts={turnHeader.timestamp} fallback={turnHeader.timestampFallback} />
                ) : (
                  turnHeader.timestampLabel
                )}
              </span>
            </>
          ) : null}
        </div>
        {groupBody}
      </div>
    </div>
  );
};

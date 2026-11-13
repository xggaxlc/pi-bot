import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { api } from '../../lib/api';
import { USAGE_ESTIMATED_HINT, formatCacheHitRatio, formatUsageCost, formatUsageTokens, usageErrorText } from '../../lib/usage';
import type { UsageCounters, UsageFailure, UsagePayload } from '../../lib/usage';
import { Hint } from '../../components/Tooltip';

/**
 * G-7 用量视图（R-03 / D193）：设置 · 「数据」页签里的一个区块（**不新增 tab**，`SettingsModal` 的 `TABS` 仍是 11 项）。
 *
 * 结构是「连服务的一层 + 纯展示的一层」，不是为了分层而分层：`UsageTableView` 只吃三态（加载 / 失败 / 有数据）
 * 和一个筛选条件，**没有 effect、不发请求** —— 单测用 `renderToStaticMarkup` 直接喂状态就能钉住显示口径
 * （`test/web-render-usage.test.ts`）。`UsageSection` 才是拿数据的那一层，它整个在自己的懒加载 chunk 里
 * （`SettingsModal` 只多一行 `lazy(() => import('./UsageSection'))`），所以首屏与设置弹窗本体的体积不受影响。
 *
 * 显示口径（详见 `lib/usage.ts` 的文件头）：`cacheHitRatio === null` → `—`（不是 `0%`）、`estimated === 1` →
 * 「估算」标记、失败按 `code` 给人话、没有数据给句子而不是空表。
 */

/** Bot 筛选项：只用 id 与名字，列表由设置弹窗传进来（它已经加载过 `/api/bots`，这里不另发一次请求）。 */
export interface UsageBotOption {
  id: string;
  name: string;
}

/** 三态互斥。`error` 只带 `code` —— 正文可能是服务端那句，也可能是 SQLite 原文，页面文案一律由 `usageErrorText` 决定。 */
export type UsageView =
  | { status: 'loading' }
  | { status: 'error'; code?: string }
  | { status: 'ready'; payload: UsagePayload };

/** 筛选条件：两个日期都为空 = 用服务端的默认窗口（最近 7 天、闭区间、含今天）。 */
export interface UsageFilters {
  from: string;
  to: string;
  botId: string;
}

export const EMPTY_USAGE_FILTERS: UsageFilters = { from: '', to: '', botId: '' };

/** 表格列（顺序即显示顺序）。合计行同一套列，只是第一列写「合计」。 */
const COLUMNS = ['日期', '输入', '输出', '缓存读', '缓存写', '调用次数', '花费', '缓存命中率'] as const;

const HEAD_CLASS = 'px-2.5 py-1.5 font-medium';
const NUM_CELL = 'px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap';
const FILTER_INPUT =
  'rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] outline-none transition-colors focus:border-[var(--border-strong)]';

export interface UsageTableViewProps {
  view: UsageView;
  /** Bot 筛选项；只有「全部 Bot」也照常渲染。 */
  bots?: readonly UsageBotOption[];
  filters: UsageFilters;
  /** 改了日期 / Bot 就重新查（由连服务那层接）；不传就是只读展示（单测）。 */
  onQuery?: (next: UsageFilters) => void;
  onReload?: () => void;
}

/** 一行数据。`estimated === 1` 在这里落地成可见的「估算」标记 —— 别把它当精确值展示。 */
function UsageRowCells({ row }: { row: UsageCounters }) {
  return (
    <>
      <td className={NUM_CELL}>{formatUsageTokens(row.input)}</td>
      <td className={NUM_CELL}>{formatUsageTokens(row.output)}</td>
      <td className={NUM_CELL}>{formatUsageTokens(row.cacheRead)}</td>
      <td className={NUM_CELL}>{formatUsageTokens(row.cacheWrite)}</td>
      <td className={NUM_CELL}>{formatUsageTokens(row.calls)}</td>
      <td className={NUM_CELL}>{formatUsageCost(row.cost)}</td>
      <td className={NUM_CELL} data-testid="usage-ratio">
        {formatCacheHitRatio(row.cacheHitRatio)}
      </td>
    </>
  );
}

/**
 * 纯展示层：三态进、HTML 出（没有 effect、不发请求，SSR 能直接渲染）。连服务的是 {@link UsageSection}。
 */
export const UsageTableView: React.FC<UsageTableViewProps> = ({ view, bots = [], filters, onQuery, onReload }) => {
  const payload = view.status === 'ready' ? view.payload : null;
  const rows = payload?.rows ?? [];
  const change = (patch: Partial<UsageFilters>) => onQuery?.({ ...filters, ...patch });

  return (
    <div className="space-y-3" data-testid="usage-section">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold text-[var(--text-primary)]">用量</h3>
          <p className="mt-1 text-[11px] text-[var(--text-muted)] leading-relaxed">
            按天汇总的 token、调用次数与花费
            {payload ? `（${payload.from} ~ ${payload.to} · 时区 ${payload.timezone}）` : ''}。
            带「估算」标记的那天至少有一笔不是供应商实报，是按目录价估的。
          </p>
        </div>
        <button
          type="button"
          onClick={() => onReload?.()}
          className="shrink-0 flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-colors"
        >
          <RefreshCw className="w-3 h-3" />
          刷新
        </button>
      </div>

      {/* 筛选：两个日期留空 = 服务端默认窗口（最近 7 天，闭区间，含今天）。 */}
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-secondary)]">
        <label className="flex items-center gap-1">
          从
          <input
            type="date"
            value={filters.from}
            onChange={(event) => change({ from: event.target.value })}
            className={FILTER_INPUT}
            aria-label="开始日期"
          />
        </label>
        <label className="flex items-center gap-1">
          到
          <input
            type="date"
            value={filters.to}
            onChange={(event) => change({ to: event.target.value })}
            className={FILTER_INPUT}
            aria-label="结束日期"
          />
        </label>
        <label className="flex items-center gap-1">
          Bot
          <select
            value={filters.botId}
            onChange={(event) => change({ botId: event.target.value })}
            className={FILTER_INPUT}
            aria-label="按 Bot 筛选"
          >
            <option value="">全部 Bot</option>
            {bots.map((bot) => (
              <option key={bot.id} value={bot.id}>
                {bot.name}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          onClick={() => change({ from: '', to: '' })}
          className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-colors"
        >
          最近 7 天
        </button>
      </div>

      {view.status === 'loading' && (
        <p className="text-[11px] text-[var(--text-muted)]" data-testid="usage-loading">
          正在读用量…
        </p>
      )}

      {/* 400 / 500 都只给一句人话：文案按 `code` 查表，正文（可能是 SQLite 原文）只进服务端日志。 */}
      {view.status === 'error' && (
        <div
          role="alert"
          data-testid="usage-error"
          className="flex items-start gap-1.5 rounded-[var(--radius-lg)] border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-700 dark:text-rose-300"
        >
          <AlertCircle className="mt-0.5 w-3.5 h-3.5 flex-shrink-0" />
          <div className="min-w-0">
            <span>{usageErrorText(view.code)}</span>
            <button
              type="button"
              onClick={() => onReload?.()}
              className="ml-2 underline decoration-dotted text-rose-700 dark:text-rose-300 hover:opacity-80 cursor-pointer"
            >
              重试
            </button>
          </div>
        </div>
      )}

      {/* 空态：一句人话，不画空表。 */}
      {view.status === 'ready' && rows.length === 0 && (
        <p className="text-[11px] text-[var(--text-muted)] leading-relaxed" data-testid="usage-empty">
          这段时间没有用量记录。跑一轮对话或一次后台工作之后，这里会出现当天的行。
        </p>
      )}

      {view.status === 'ready' && rows.length > 0 && payload && (
        <div className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
          <table className="w-full text-[11.5px]" data-testid="usage-table">
            <thead className="bg-[var(--bg-surface-2)] text-[var(--text-secondary)] select-none">
              <tr>
                {COLUMNS.map((label, index) => (
                  <th key={label} className={`${HEAD_CLASS} ${index === 0 ? 'text-left' : 'text-right'}`}>
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.day} className="border-t border-[var(--border-subtle)]" data-testid="usage-row">
                  <td className="px-2.5 py-1.5 whitespace-nowrap">
                    <span className="tabular-nums text-[var(--text-primary)]">{row.day}</span>
                    {row.estimated === 1 && (
                      <Hint label={USAGE_ESTIMATED_HINT}>
                        <span
                          className="ml-1.5 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300"
                          data-testid="usage-estimated"
                        >
                          估算
                        </span>
                      </Hint>
                    )}
                  </td>
                  <UsageRowCells row={row} />
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)]" data-testid="usage-total">
                <td className="px-2.5 py-1.5 font-medium whitespace-nowrap">合计</td>
                <UsageRowCells row={payload.total} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </div>
  );
};

export interface UsageSectionProps {
  /** 设置弹窗已经加载好的 Bot 列表（`BotConfig` 有 id / name，结构兼容）。 */
  bots?: readonly UsageBotOption[];
}

/**
 * 连服务的那一层（`data` 页签里挂的就是它）：拿筛选条件与三态，展示交给 {@link UsageTableView}。
 *
 * 第一次挂载不带任何 query —— 服务端默认窗口是「最近 7 天、闭区间、含今天」（D191），前端不自己算一遍日期，
 * 免得和服务端时区切天不一致。响应里的 `from` / `to` 是**实际生效**的窗口，直接显示在标题里。
 */
export const UsageSection: React.FC<UsageSectionProps> = ({ bots = [] }) => {
  const [filters, setFilters] = useState<UsageFilters>(EMPTY_USAGE_FILTERS);
  const [view, setView] = useState<UsageView>({ status: 'loading' });

  const load = useCallback(async (query: UsageFilters) => {
    setView({ status: 'loading' });
    const params = new URLSearchParams();
    const from = query.from.trim();
    const to = query.to.trim();
    const botId = query.botId.trim();
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    if (botId) params.set('botId', botId);
    const suffix = params.toString();
    try {
      const payload = await api<UsagePayload>(`/api/usage${suffix ? `?${suffix}` : ''}`);
      setView({ status: 'ready', payload });
    } catch (error) {
      // 只留 `code`：正文可能是 SQLite 原文（500），页面文案一律由 `usageErrorText` 按码给。
      const code = (error as UsageFailure | undefined)?.code;
      setView({ status: 'error', ...(code === undefined ? {} : { code }) });
    }
  }, []);

  useEffect(() => {
    void load(EMPTY_USAGE_FILTERS);
  }, [load]);

  return (
    <UsageTableView
      view={view}
      bots={bots}
      filters={filters}
      onQuery={(next) => {
        setFilters(next);
        void load(next);
      }}
      onReload={() => void load(filters)}
    />
  );
};

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { getBotThreadId, getMemoryJournal, getMemoryScope } from '../../lib/api';
import { memoryBodyLength, parseMemoryMeta } from '../../lib/memoryMeta';
import type { MemoryEntryMeta } from '../../lib/memoryMeta';
import { t as translate, useI18n } from '../../lib/i18n';

/**
 * W-l 记忆页（R-10 段 2 / D216）：设置里的一个页签，**只读**。
 *
 * 两件事，各由一条规格判据钉着：
 *
 * 1. **profile**：L1 主文件 `MEMORY.md` 按条目列出来，每条显示写入日（`day`）、来源（`src`）、
 *    是不是用户要求记住的（`pin`），以及这一条有多少字符。日期 / 来源 / pin 全部来自段 1 的
 *    `parseMemoryMeta()`（`web/src/lib/memoryMeta.ts`，正则与后端 `ENTRY_META_SOURCE` 逐字同源）；
 *    **正文也一律是它 `body` 那一份** —— 注释原文一个字符都不许进 DOM（R-10 判据 ④）。
 *    字符数走 `memoryBodyLength()`，与后端 `bodyLength()` 同一条流水线（配额 / 80% 线用的就是它）。
 * 2. **journal**：`bots/<id>/memory/journal/YYYY-MM-DD.md` 按日期**倒序**列出来，一天一段。空目录给一句
 *    人话 + 目录路径，不许白屏、不许「undefined」。
 *
 * 分两层（同 `UsageTab` / `ScheduleTab`）：`MemoryTabView` 只吃三态、没有 effect、不发请求，
 * 单测用 `renderToStaticMarkup` 直接喂状态就能钉住显示口径（`test/web-render-memory-tab.test.ts`）；
 * `MemoryTab` 才是拿数据的那一层。整个文件在 `SettingsModal` 里是 `lazy(() => import('./MemoryTab'))`
 * 的独立 chunk —— 设置弹窗本体已经 38.4 KiB（预算 42.0），不能再往里塞。
 *
 * **注释在哪一层剥**：L1 条目在前端剥（就是上面那次 `parseMemoryMeta()`）；journal 行在**后端**剥
 * （`src/routes/memory.ts` 的新路由，复用 `src/memory/journal.ts` 的 `journalHitLine`）。原因是两种注释
 * 不是一个形状：条目是 `m:<day> src:<src>`，journal 行是 `m:<ISO 时间戳> src:<src>`（`appendJournalLine`
 * 写的），段 1 的那条正则只认前者。**不在这里另写一份剥离规则**（D202 的规矩）。
 */

/** 后端 `splitEntries()` 的分隔符（`src/memory/store.ts`）：条目之间只有这一个。 */
const ENTRY_SEPARATOR = '\n§\n';

/** 一条 L1 条目：正文已剥注释；老条目（M-c 之前）没有注释，`meta` 就是 `undefined`。 */
export interface MemoryEntryView {
  body: string;
  meta?: MemoryEntryMeta;
  /** 正文字符数，与后端 `bodyLength` 同口径。 */
  chars: number;
}

export interface MemoryProfileView {
  /** 主文件绝对路径（后端 `MemoryView.file`）。 */
  file: string;
  /** 整份主文件的字符数（`memoryBodyLength`：先切掉末尾主题索引段，再剥注释）。 */
  chars: number;
  limit: number;
  entries: MemoryEntryView[];
}

/** 一天的 journal。`lines` 已由后端剥掉行尾注释（见文件头）。 */
export interface MemoryJournalDayView {
  day: string;
  lines: string[];
}

/** 三态互斥。`error` 只带一句人话，页面不画半张表。 */
export type MemoryTabState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | {
      status: 'ready';
      profile: MemoryProfileView;
      journal: MemoryJournalDayView[];
      /** journal 目录：空态时告诉人「看哪儿」。 */
      journalDir?: string;
    };

/**
 * 主文件 → 条目视图。**每一条都走 `parseMemoryMeta()`**：正文是剥掉注释之后的那段，`day` / `src` /
 * `pin` 从同一次解析里拿。这是判据 ④ 在前端唯一的执行点 —— 把它换成直接画 raw，
 * `test/web-render-memory-tab.test.ts` 的「DOM 不含 `<!-- m:`」那条就会红（突变对照跑过）。
 *
 * 整份文件末尾的 `<!-- topics -->` 索引段会被 `parseMemoryMeta()` 切掉（它和 `bodyLength` 同一条流水线），
 * 所以最后一个条目不会把索引当正文画出来。
 */
export function memoryEntriesOf(text: string): MemoryEntryView[] {
  return text
    .split(ENTRY_SEPARATOR)
    .map((raw) => {
      const parsed = parseMemoryMeta(raw);
      return { body: parsed.body.trim(), meta: parsed.meta, chars: memoryBodyLength(raw) };
    })
    .filter((entry) => entry.body.length > 0);
}

/**
 * journal 按日期**倒序**（新的在上面）。
 *
 * 排序放在展示层：接口按文件名升序给（那是数据层的事），页面要的是倒序。两条日期都缺失时保持原序，
 * 不拿 `undefined` 去比较。
 */
export function sortJournalByDayDesc(days: readonly MemoryJournalDayView[]): MemoryJournalDayView[] {
  return [...days].sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
}

/** `src` 的人话。不认识的值原样显示 —— 宁可显示 `task/abc` 也不要显示「未知」。 */
const SOURCE_LABELS: Record<string, string> = {
  ui: '你（界面）',
  tool: 'Bot 工具',
  review: '后台提炼',
  flush: '后台提炼',
  dm: '和你的对话',
};

function sourceText(src?: string): string {
  const value = (src ?? '').trim();
  if (!value) return '—';
  if (value === 'ui') return translate('settings.memory.srcUi');
  if (value === 'tool') return translate('settings.memory.srcTool');
  if (value === 'review' || value === 'flush') return translate('settings.memory.srcReview');
  if (value === 'dm') return translate('settings.memory.srcDm');
  if (value.startsWith('task/')) return translate('settings.memory.srcTask', { id: value.slice('task/'.length) });
  if (value.startsWith('subagent/')) return translate('settings.memory.srcSubagent', { id: value.slice('subagent/'.length) });
  if (value.startsWith('routine/')) return translate('settings.memory.srcRoutine', { id: value.slice('routine/'.length) });
  return value;
}

export interface MemoryTabViewProps {
  state: MemoryTabState;
  /** 顶栏那句「谁的记忆」；缺省就说「这个 Bot」。 */
  botName?: string;
  /** 重新读取；不传就是纯展示（单测）。 */
  onReload?: () => void;
}

const RELOAD_BUTTON =
  'inline-flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed cursor-pointer transition-colors';

/** 一条 L1 条目：`day · src [已固定] … 字符数` + 剥掉注释之后的正文。 */
const MemoryEntryRow: React.FC<{ entry: MemoryEntryView }> = ({ entry }) => {
  const { t } = useI18n();
  return (
  <li className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2" data-testid="memory-entry">
    <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
      <span className="tabular-nums" data-testid="memory-entry-day">
        {entry.meta?.day ?? '—'}
      </span>
      <span aria-hidden="true">·</span>
      <span data-testid="memory-entry-src">{sourceText(entry.meta?.src)}</span>
      {entry.meta?.pinned === true && (
        <span
          className="rounded border border-amber-500/25 bg-amber-500/15 px-1.5 text-[10px] text-amber-700 dark:text-amber-300"
          data-testid="memory-entry-pin"
        >
          {t('settings.memory.pinned')}
        </span>
      )}
      <span className="ml-auto tabular-nums text-[var(--text-muted)]" data-testid="memory-entry-chars">
        {t('settings.memory.charsShort', { count: entry.chars })}
      </span>
    </div>
    <p className="mt-1 whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-[var(--text-primary)]">{entry.body}</p>
  </li>
  );
};

/**
 * 纯展示层：三态进、HTML 出（没有 effect、不发请求，SSR 能直接渲染）。连服务的是 {@link MemoryTab}。
 */
export const MemoryTabView: React.FC<MemoryTabViewProps> = ({ state, botName, onReload }) => {
  const { t } = useI18n();
  const journal = useMemo(
    () => sortJournalByDayDesc(state.status === 'ready' ? state.journal : []),
    [state],
  );

  const who = botName ? t('settings.memory.ownerNamed', { name: botName }) : t('settings.memory.ownerAnon');

  if (state.status === 'loading') {
    return (
      <p className="text-[11.5px] text-[var(--text-muted)]" data-testid="memory-loading">
        {t('settings.memory.loading')}
      </p>
    );
  }

  if (state.status === 'error') {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-8 text-center" data-testid="memory-error">
        <AlertCircle className="w-4 h-4 text-rose-500" />
        <p className="text-[12px] text-rose-600 dark:text-rose-400">{state.message}</p>
        {onReload && (
          <button type="button" onClick={onReload} className={RELOAD_BUTTON}>
            <RefreshCw className="w-3 h-3" />
            {t('settings.reload')}
          </button>
        )}
      </div>
    );
  }

  const { profile } = state;

  return (
    <div className="space-y-4" data-testid="memory-tab">
      <p className="text-[11px] text-[var(--text-secondary)]">{t('settings.memory.intro', { who })}</p>

      <section className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5" data-testid="memory-profile">
        <header className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <h3 className="text-[12.5px] font-semibold text-[var(--text-primary)]">{t('settings.memory.coreTitle')}</h3>
          <span className="tabular-nums text-[11px] text-[var(--text-muted)]" data-testid="memory-profile-chars">
            {t('settings.memory.charsCap', { used: profile.chars, limit: profile.limit })}
          </span>
          {onReload && (
            <button type="button" onClick={onReload} className={`ml-auto ${RELOAD_BUTTON}`}>
              <RefreshCw className="w-3 h-3" />
              {t('settings.reload')}
            </button>
          )}
        </header>
        <p className="mt-1 truncate text-[10.5px] text-[var(--text-muted)]" title={profile.file}>
          {profile.file}
        </p>
        {profile.entries.length === 0 ? (
          <p className="mt-2 text-[11.5px] text-[var(--text-secondary)]" data-testid="memory-profile-empty">
            {t('settings.memory.coreEmpty')}
          </p>
        ) : (
          <ul className="mt-2.5 space-y-1.5">
            {profile.entries.map((entry, index) => (
              <MemoryEntryRow key={`${entry.meta?.day ?? 'legacy'}-${index}`} entry={entry} />
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5" data-testid="memory-journal">
        <header className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <h3 className="text-[12.5px] font-semibold text-[var(--text-primary)]">{t('settings.memory.journalTitle')}</h3>
          {journal.length > 0 && (
            <span className="tabular-nums text-[11px] text-[var(--text-muted)]" data-testid="memory-journal-count">
              {t('settings.memory.daysCount', { count: journal.length })}
            </span>
          )}
        </header>
        {journal.length === 0 ? (
          <div className="mt-2" data-testid="memory-journal-empty">
            <p className="text-[11.5px] text-[var(--text-secondary)]">
              {t('settings.memory.journalEmpty')}
            </p>
            {state.journalDir && (
              <p className="mt-1 truncate text-[10.5px] text-[var(--text-muted)]" title={state.journalDir}>
                {t('settings.memory.storageDir', { dir: state.journalDir })}
              </p>
            )}
          </div>
        ) : (
          <div className="mt-2.5 space-y-2">
            {journal.map((day) => (
              <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2" data-testid="memory-journal-day" key={day.day}>
                <h4 className="tabular-nums text-[11px] font-semibold text-[var(--text-primary)]" data-testid="memory-journal-day-label">
                  {day.day}
                </h4>
                {day.lines.length === 0 ? (
                  <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">{t('settings.memory.dayEmpty')}</p>
                ) : (
                  <ul className="mt-1 space-y-0.5">
                    {day.lines.map((line, index) => (
                      <li
                        className="whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-[var(--text-secondary)]"
                        data-testid="memory-journal-line"
                        key={`${day.day}-${index}`}
                      >
                        {/* 后端已剥过注释；这里再过一遍 `stripMemoryMeta` 只为让「正文一律是剥过的文本」在本组件里也成立。 */}
                        {stripMemoryComment(line)}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};

/**
 * journal 行的正文。
 *
 * 后端路由已经剥掉了行尾注释（`journalHitLine` 认的是 `m:<ISO 时间戳>` 那个形状，段 1 的正则不认）。
 * 这里再走一遍 `stripMemoryMeta()`：对 `m:<day> src:<src>` 形状幂等，对没有注释的行也是恒等 ——
 * 所以「正文一律是剥过的文本」这条规矩在组件里同样成立，不依赖调用方有没有洗干净。
 */
function stripMemoryComment(line: string): string {
  return parseMemoryMeta(line).body.trim();
}

export interface MemoryTabProps {
  /** 当前 Bot；`null` 时只显示一句「先选一个 Bot」。 */
  botId: string | null;
  botName?: string;
}

/**
 * 连服务那层：`/api/bots/:id/thread` 拿会话 id（记忆路由靠 `conversationId` 定位 Bot），然后一次并发
 * 拉 profile 与 journal。两条都是既有 / 新增的只读路由，**没有一条新写口** —— 这个页面不提供编辑。
 */
export const MemoryTab: React.FC<MemoryTabProps> = ({ botId, botName }) => {
  const [state, setState] = useState<MemoryTabState>({ status: 'loading' });

  const load = useCallback(async () => {
    if (!botId) {
      setState({ status: 'error', message: translate('settings.memory.selectBotFirst') });
      return;
    }
    setState({ status: 'loading' });
    try {
      const { conversationId } = await getBotThreadId(botId);
      const [profile, journal] = await Promise.all([
        getMemoryScope('bot', conversationId),
        getMemoryJournal('bot', conversationId),
      ]);
      setState({
        status: 'ready',
        journalDir: journal.dir,
        profile: {
          file: profile.file,
          chars: memoryBodyLength(profile.text),
          limit: profile.limit,
          entries: memoryEntriesOf(profile.text),
        },
        journal: journal.days,
      });
    } catch (error) {
      setState({ status: 'error', message: error instanceof Error ? error.message : translate('settings.memory.loadFailed') });
    }
  }, [botId]);

  useEffect(() => {
    void load();
  }, [load]);

  return <MemoryTabView state={state} botName={botName} onReload={() => void load()} />;
};

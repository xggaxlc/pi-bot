import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, RefreshCw, Search, Sparkles, X } from 'lucide-react';
import type { BotConfig, SkillCatalog, SkillEntry } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { Button } from '../../ui/Button';
import { DialogShell } from '../../ui/DialogShell';
import { CopyPath, SKILL_INDEX_NAME_ONLY_ABOVE, SkillRow } from '../settings/SkillRow';
import { useSkillsCatalog } from './useSkillsCatalog';
import { useI18n } from '../../lib/i18n';

export type SkillsFilter = 'all' | 'private' | 'shared';

export interface BotSkillsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeBot: BotConfig;
  initialCatalog?: SkillCatalog | null;
  initialFilter?: SkillsFilter;
  initialSelectedSkill?: { source: SkillEntry['source']; name: string } | null;
  onCatalogLoaded?: (catalog: SkillCatalog) => void;
}

const MOBILE_SHEET_CLASS =
  'max-sm:top-auto max-sm:bottom-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:rounded-t-[var(--radius-xl)] max-sm:animate-sheet-bottom';

/**
 * 当前 Bot 可用技能全览弹窗：合并私有与共享技能，支持按名称/描述搜索、按来源筛选，
 * 点击任意行即可展开查看完整描述与磁盘路径（只读）。
 */
export const BotSkillsModal: React.FC<BotSkillsModalProps> = ({
  open,
  onOpenChange,
  activeBot,
  initialCatalog = null,
  initialFilter = 'all',
  initialSelectedSkill = null,
  onCatalogLoaded,
}) => {
  const [filter, setFilter] = useState<SkillsFilter>(initialFilter);
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const listRef = useRef<HTMLDivElement | null>(null);
  // 目录数据与「一次开合只自动补拉一次」的守门都在 hook 里（`lib/skillsCatalogGate.ts` 定规则）。
  const { catalog, loading, error, reload } = useSkillsCatalog({
    open,
    botId: activeBot.id,
    initialCatalog,
    onCatalogLoaded,
  });

  useEffect(() => {
    if (!open) return;
    setFilter(initialFilter);
    setQuery('');
  }, [open, initialFilter]);

  useEffect(() => {
    if (!open || !initialSelectedSkill || !listRef.current) return;
    const key = `${initialSelectedSkill.source}:${initialSelectedSkill.name}`;
    const target = listRef.current.querySelector<HTMLElement>(`[data-skill-key="${CSS.escape(key)}"]`);
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'nearest' });
    }
  }, [open, initialSelectedSkill, catalog]);

  const privateSkills = catalog?.private ?? [];
  const sharedSkills = catalog?.shared ?? [];
  const privateCount = catalog?.counts.private ?? privateSkills.length;
  const sharedCount = catalog?.counts.shared ?? sharedSkills.length;
  const totalCount = privateCount + sharedCount;
  const indexVisible = catalog?.counts.indexVisible ?? 0;
  const overLimit = indexVisible > SKILL_INDEX_NAME_ONLY_ABOVE;

  const filteredSkills = useMemo(() => {
    const base: SkillEntry[] =
      filter === 'private'
        ? privateSkills
        : filter === 'shared'
          ? sharedSkills
          : [...privateSkills, ...sharedSkills];
    const q = query.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    );
  }, [filter, privateSkills, sharedSkills, query]);

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClassName="max-w-2xl"
      contentClassName={MOBILE_SHEET_CLASS}
      title={
        <div className="flex items-center gap-2.5 min-w-0">
          <BotAvatarIcon avatar={activeBot.avatar} name={activeBot.name} size="md" />
          <div className="min-w-0 flex-1">
            <div className="truncate">{t('dialogs.botSkills.title', { name: activeBot.name })}</div>
          </div>
        </div>
      }
      description={
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="tabular-nums">{t('dialogs.botSkills.summary', { total: totalCount, priv: privateCount, shared: sharedCount })}</span>
          {catalog && (
            <span className="tabular-nums text-[var(--text-muted)]">{t('dialogs.botSkills.indexCount', { count: indexVisible })}</span>
          )}
        </span>
      }
      subheader={
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-2.5 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            {/* 搜索框 */}
            <div className="relative flex-1 min-w-[180px]">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--text-muted)]" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('dialogs.botSkills.searchPlaceholder')}
                aria-label={t('dialogs.botSkills.searchAria')}
                className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] pl-8 pr-7 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)]"
              />
              {query && (
                <button
                  type="button"
                  aria-label={t('dialogs.modelPicker.clearAria')}
                  onClick={() => setQuery('')}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            {/* 来源筛选 + 刷新 */}
            <div className="flex items-center gap-1">
              {(
                [
                  { id: 'all', label: t('dialogs.botSkills.filterAll', { count: totalCount }) },
                  { id: 'private', label: t('dialogs.botSkills.filterPrivate', { count: privateCount }) },
                  { id: 'shared', label: t('dialogs.botSkills.filterShared', { count: sharedCount }) },
                ] as const
              ).map((tab) => {
                const active = filter === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setFilter(tab.id)}
                    aria-pressed={active}
                    className={`px-2.5 py-1 rounded-[var(--radius-md)] text-[11px] font-medium tabular-nums transition-colors cursor-pointer whitespace-nowrap ${
                      active
                        ? 'bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)]'
                        : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}

              <button
                type="button"
                aria-label={t('dialogs.botSkills.refreshAria')}
                disabled={loading}
                onClick={reload}
                className="inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>
        </div>
      }
      footer={
        <div className="flex w-full items-center justify-between gap-2 pb-safe">
          <span className="text-[11px] text-[var(--text-muted)] truncate">
            {t('dialogs.botSkills.footerHint')}
          </span>
          <Button variant="primary" size="xs" onClick={() => onOpenChange(false)}>
            {t('common.close')}
          </Button>
        </div>
      }
    >
      <div ref={listRef} className="space-y-3">
        {overLimit && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-[var(--radius-lg)] border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-800 dark:text-amber-200"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              {t('dialogs.botSkills.overWarnBefore')}<strong>{indexVisible}</strong>{t('dialogs.botSkills.overWarnAfter', { limit: SKILL_INDEX_NAME_ONLY_ABOVE })}
            </span>
          </div>
        )}

        {loading && !catalog ? (
          <div className="space-y-2">
            {[0, 1, 2, 3].map((idx) => (
              <div key={idx} className="h-12 rounded-[var(--radius-lg)] bg-[var(--bg-surface-2)] animate-pulse" />
            ))}
          </div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
            <AlertCircle className="h-5 w-5 text-rose-500" />
            <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">
              {error}
            </p>
            <Button variant="outline" size="xs" onClick={reload}>
              <RefreshCw className="h-3 w-3" />
              <span>{t('common.retry')}</span>
            </Button>
          </div>
        ) : totalCount === 0 ? (
          <div className="rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-8 text-center space-y-1.5">
            <Sparkles className="h-5 w-5 mx-auto text-[var(--text-muted)] opacity-60" />
            <div className="text-xs font-medium text-[var(--text-secondary)]">{t('dialogs.botSkills.emptyTitle')}</div>
            <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
              {t('dialogs.botSkills.emptyHintBefore')}<span className="font-mono">SKILL.md</span>{t('dialogs.botSkills.emptyHintAfter')}
            </p>
          </div>
        ) : filteredSkills.length === 0 ? (
          <div className="rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-8 text-center space-y-2">
            <div className="text-xs text-[var(--text-muted)]">
              {query.trim()
                ? t('dialogs.botSkills.noMatch', { query: query.trim() })
                : filter === 'private'
                  ? t('dialogs.botSkills.noPrivate')
                  : t('dialogs.botSkills.noShared')}
            </div>
            {query.trim() && (
              <Button variant="outline" size="xs" onClick={() => setQuery('')}>
                {t('dialogs.botSkills.clearFilter')}
              </Button>
            )}
          </div>
        ) : (
          <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            {filteredSkills.map((skill) => {
              const isSelected =
                initialSelectedSkill?.name === skill.name && initialSelectedSkill?.source === skill.source;
              return (
                <SkillRow
                  key={`${skill.source}:${skill.name}`}
                  skill={skill}
                  defaultExpanded={isSelected}
                  highlighted={isSelected}
                  showDir
                />
              );
            })}
          </div>
        )}

        {catalog?.roots && (
          <section
            aria-label={t('dialogs.botSkills.dirAria')}
            className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 space-y-1.5"
          >
            <div className="text-[10.5px] font-medium text-[var(--text-muted)]">{t('dialogs.botSkills.dirTitle')}</div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] text-[var(--text-muted)]">{t('dialogs.botSkills.privateLabel')}</span>
              <CopyPath value={catalog.roots.private} />
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] text-[var(--text-muted)]">{t('dialogs.botSkills.sharedLabel')}</span>
              <CopyPath value={catalog.roots.shared} />
              <CopyPath value={catalog.roots.agents} />
              <CopyPath value={catalog.roots.builtin} />
            </div>
          </section>
        )}
      </div>
    </DialogShell>
  );
};

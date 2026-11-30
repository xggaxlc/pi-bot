import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, RefreshCw, Search, Sparkles, X } from 'lucide-react';
import type { BotConfig, SkillCatalog, SkillEntry } from '../../types';
import { api } from '../../lib/api';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { Button } from '../../ui/Button';
import { DialogShell } from '../../ui/DialogShell';
import { CopyPath, SKILL_INDEX_NAME_ONLY_ABOVE, SkillRow } from '../settings/SkillRow';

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
  const [catalog, setCatalog] = useState<SkillCatalog | null>(initialCatalog);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<SkillsFilter>(initialFilter);
  const [query, setQuery] = useState('');
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setFilter(initialFilter);
    setQuery('');
    setError('');
    if (initialCatalog) {
      setCatalog(initialCatalog);
    }
  }, [open, initialFilter, initialCatalog]);

  const reload = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const next = await api<SkillCatalog>(`/api/skills/${encodeURIComponent(activeBot.id)}`);
      setCatalog(next);
      onCatalogLoaded?.(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取技能失败');
    } finally {
      setLoading(false);
    }
  }, [activeBot.id, onCatalogLoaded]);

  useEffect(() => {
    if (!open) return;
    if (!initialCatalog || initialCatalog.botId !== activeBot.id) {
      void reload();
    }
  }, [open, activeBot.id, initialCatalog, reload]);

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
            <div className="truncate">可用技能 · {activeBot.name}</div>
          </div>
        </div>
      }
      description={
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="tabular-nums">共 {totalCount} 个可用技能（私有 {privateCount} · 共享 {sharedCount}）</span>
          {catalog && (
            <span className="tabular-nums text-[var(--text-muted)]">· 进提示词索引 {indexVisible} 个</span>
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
                placeholder="搜索技能名称或描述…"
                aria-label="搜索可用技能"
                className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] pl-8 pr-7 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)]"
              />
              {query && (
                <button
                  type="button"
                  aria-label="清空搜索"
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
                  { id: 'all', label: `全部 ${totalCount}` },
                  { id: 'private', label: `私有 ${privateCount}` },
                  { id: 'shared', label: `共享 ${sharedCount}` },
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
                aria-label="刷新技能列表"
                disabled={loading}
                onClick={() => void reload()}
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
            点击任意技能可展开完整描述与目录路径
          </span>
          <Button variant="primary" size="xs" onClick={() => onOpenChange(false)}>
            关闭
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
              当前可见技能共 <strong>{indexVisible}</strong> 个（已超 {SKILL_INDEX_NAME_ONLY_ABOVE} 个上限），系统提示词索引已自动降级为仅列名称、省略描述。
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
            <Button variant="outline" size="xs" onClick={() => void reload()}>
              <RefreshCw className="h-3 w-3" />
              <span>重试</span>
            </Button>
          </div>
        ) : totalCount === 0 ? (
          <div className="rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-8 text-center space-y-1.5">
            <Sparkles className="h-5 w-5 mx-auto text-[var(--text-muted)] opacity-60" />
            <div className="text-xs font-medium text-[var(--text-secondary)]">当前没有可用技能</div>
            <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
              把包含 <span className="font-mono">SKILL.md</span> 的技能目录放到私有或共享技能目录即可生效。
            </p>
          </div>
        ) : filteredSkills.length === 0 ? (
          <div className="rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-8 text-center space-y-2">
            <div className="text-xs text-[var(--text-muted)]">
              {query.trim()
                ? `没有匹配「${query.trim()}」的技能`
                : filter === 'private'
                  ? '该智能体暂未配置私有技能'
                  : '暂无共享技能'}
            </div>
            {query.trim() && (
              <Button variant="outline" size="xs" onClick={() => setQuery('')}>
                清除搜索条件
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
            aria-label="技能目录路径"
            className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 space-y-1.5"
          >
            <div className="text-[10.5px] font-medium text-[var(--text-muted)]">技能目录（点击路径复制）</div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] text-[var(--text-muted)]">私有：</span>
              <CopyPath value={catalog.roots.private} />
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] text-[var(--text-muted)]">共享：</span>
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

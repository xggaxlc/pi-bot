import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { api } from '../../lib/api';
import type { SkillCatalog } from '../../types';
import { CopyPath, SKILL_INDEX_NAME_ONLY_ABOVE, SkillRow } from './SkillRow';
import { useI18n } from '../../lib/i18n';

/**
 * Settings tab: the skills every bot shares, from `~/.agents/skills`. Read-only by design — skills are
 * directories on disk, and this panel's job is to show what is there and where. The private half belongs
 * to the bot editor (`EditBotModal`), both read from the same `GET /api/skills/:botId` payload.
 */
export const SkillsTab: React.FC<{ botId: string | null }> = ({ botId }) => {
  const { t } = useI18n();
  const [data, setData] = useState<SkillCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!botId) {
      setData(null);
      return;
    }
    setLoading(true);
    setError('');
    try {
      setData(await api<SkillCatalog>(`/api/skills/${encodeURIComponent(botId)}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('settings.skills.loadFailed'));
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [botId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!botId) {
    return (
      <div className="h-full min-h-[180px] flex flex-col items-center justify-center gap-1 text-center text-[var(--text-muted)] select-none">
        <span className="text-xs text-[var(--text-secondary)]">{t('settings.skills.selectBotTitle')}</span>
        <span className="text-[11px]">{t('settings.skills.selectBotHint')}</span>
      </div>
    );
  }

  if (loading && !data) {
    return (
      <div className="space-y-3">
        <div className="h-4 w-28 rounded bg-[var(--bg-surface-2)] animate-pulse" />
        <div className="h-3 w-64 rounded bg-[var(--bg-surface-2)] animate-pulse" />
        <div className="space-y-2 pt-2">
          {[0, 1, 2, 3].map((row) => (
            <div key={row} className="h-9 rounded-[var(--radius-lg)] bg-[var(--bg-surface-2)] animate-pulse" />
          ))}
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="h-full min-h-[180px] flex flex-col items-center justify-center gap-2 text-center">
        <AlertCircle className="w-4 h-4 text-rose-500" />
        <p className="text-[12px] text-rose-600 dark:text-rose-400">{error}</p>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[11.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
        >
          <RefreshCw className="w-3 h-3" />
          {t('common.retry')}
        </button>
      </div>
    );
  }

  const shared = data?.shared ?? [];
  // 本 tab 只谈共享来源：N = 共享条目数，K = 其中会进提示词的（非 hidden）。私有那半在 Bot 编辑面板。
  const visible = shared.filter((skill) => !skill.hidden).length;
  const indexVisible = data?.counts.indexVisible ?? visible;
  const overLimit = indexVisible > SKILL_INDEX_NAME_ONLY_ABOVE;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="text-xs font-semibold text-[var(--text-primary)]">{t('settings.skills.heading')}</h3>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
            {t('settings.skills.sharedCountBadge', { count: data?.counts.shared ?? shared.length })}
          </span>
          <span
            className={`rounded-full px-2 py-0.5 text-[10.5px] ${
              overLimit
                ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
            }`}
          >
            {t('settings.skills.visibleCountBadge', { count: visible })}
          </span>
        </div>
      </div>

      {overLimit && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-[var(--radius-lg)] border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-700 dark:text-amber-300"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            {t('settings.skills.overLimitA')}<strong className="font-semibold">{indexVisible}</strong>{t('settings.skills.overLimitB')}
            {SKILL_INDEX_NAME_ONLY_ABOVE}{t('settings.skills.overLimitC')}
            <span className="font-mono">SKILL.md</span>{t('settings.skills.overLimitD')}<span className="font-mono">hidden: true</span>.
          </span>
        </div>
      )}

      <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
        {t('settings.skills.sharedIntro1')}<span className="font-mono">{data?.roots.shared ?? t('settings.skills.defaultSharedDir')}</span>
        {t('settings.skills.sharedIntro2')}<span className="font-mono">{data?.roots.agents ?? '~/.agents/skills'}</span>
        {t('settings.skills.sharedIntro3')}<span className="font-mono">{data?.roots.builtin ?? 'skills/'}</span>
        {t('settings.skills.sharedIntro4')}
      </p>

      <section className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <div className="flex items-center gap-1.5">
            <h4 className="text-[11px] font-medium text-[var(--text-secondary)]">{t('settings.skills.sharedTitle')}</h4>
            <span className="rounded-full bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">{t('settings.skills.readOnlyTag')}</span>
          </div>
          {data && (
            <span className="flex flex-wrap items-center gap-1.5">
              <CopyPath value={data.roots.shared} />
              <CopyPath value={data.roots.agents} />
              <CopyPath value={data.roots.builtin} />
            </span>
          )}
        </div>

        {shared.length === 0 ? (
          <p className="rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-6 text-center text-[11px] leading-relaxed text-[var(--text-muted)]">
            {t('settings.skills.emptyA')}<span className="font-mono">{data?.roots.shared ?? t('settings.skills.defaultSharedDir')}</span>
            {t('settings.skills.emptyB')}
          </p>
        ) : (
          <div className="space-y-2.5">
            {shared.map((skill) => (
              <div key={`${skill.source}:${skill.name}`} className="overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-[var(--shadow-xs)]">
                <SkillRow skill={skill} />
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};

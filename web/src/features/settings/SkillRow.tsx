import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Copy } from 'lucide-react';
import type { SkillEntry } from '../../types';
import { useI18n } from '../../lib/i18n';
import { copyText } from '../../lib/clipboard';

/** 与后端 `src/domain/skills-index.ts` 的 `SKILL_INDEX_NAME_ONLY_ABOVE` 保持一致：可见技能超过 100 个时只列名字。 */
export const SKILL_INDEX_NAME_ONLY_ABOVE = 100;

/**
 * A path shown as clickable monospace text: one click copies it, and the label flips to 已复制 for a moment
 * (or 复制失败 when the browser refused the write — see `lib/clipboard`).
 */
export const CopyPath: React.FC<{ value: string; className?: string }> = ({ value, className = '' }) => {
  const { t } = useI18n();
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const onCopy = async () => {
    // 统一走 `lib/clipboard`：局域网 http 也能复制；写不进去就显示「复制失败」（路径仍可手动选中）。
    const ok = await copyText(value);
    setCopyState(ok ? 'copied' : 'failed');
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopyState('idle');
      copyTimerRef.current = null;
    }, ok ? 1600 : 2200);
  };

  return (
    <button
      type="button"
      onClick={() => void onCopy()}
      title={copyState === 'failed' ? t('common.copyFailedHint') : t('settings.skills.copyItem', { value })}
      aria-label={
        copyState === 'failed'
          ? t('common.copyFailed')
          : t('settings.skills.copyPathAria', { value })
      }
      className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] ${className}`}
    >
      <span className="truncate">{value}</span>
      {copyState === 'copied' ? (
        <span className="flex-shrink-0 text-emerald-600 dark:text-emerald-400">{t('ws.project.copied')}</span>
      ) : copyState === 'failed' ? (
        <span className="flex-shrink-0 text-rose-600 dark:text-rose-400">{t('common.copyFailed')}</span>
      ) : (
        <Copy className="h-3 w-3 flex-shrink-0 opacity-60" />
      )}
    </button>
  );
};

const chip = 'flex-shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium';

/**
 * One skill row: a tap toggles the description between one clamped line and the full text. Read-only —
 * skills are files on disk, this panel only shows where they are.
 */
export const SkillRow: React.FC<{
  skill: SkillEntry;
  defaultExpanded?: boolean;
  highlighted?: boolean;
  showDir?: boolean;
}> = ({ skill, defaultExpanded = false, highlighted = false, showDir = false }) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(defaultExpanded);
  useEffect(() => {
    if (defaultExpanded) setExpanded(true);
  }, [defaultExpanded]);
  const own = skill.source === 'bot';

  return (
    <button
      type="button"
      data-skill-key={`${skill.source}:${skill.name}`}
      onClick={() => setExpanded((prev) => !prev)}
      aria-expanded={expanded}
      title={expanded ? t('settings.skills.collapseDesc') : t('settings.skills.expandDesc')}
      className={`block w-full min-w-0 px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer ${
        // 被私有同名覆盖的共享项：整行降透明度，一眼看出它不会进提示词
        skill.overriddenBy ? 'opacity-60' : ''
      } ${
        highlighted ? 'bg-[color-mix(in_srgb,var(--accent-brand-soft)_65%,transparent)]' : ''
      }`}
    >
      <span className="flex min-w-0 items-start gap-1.5">
        <ChevronDown
          className={`mt-0.5 h-3 w-3 flex-shrink-0 text-[var(--text-muted)] transition-transform ${
            expanded ? 'rotate-180' : ''
          }`}
        />
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1">
          <span className="max-w-full truncate font-mono text-[11.5px] text-[var(--text-primary)]">{skill.name}</span>
          <span className={`${chip} ${own ? 'bg-[var(--accent-brand)] text-[var(--accent-brand-fg)]' : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'}`}>
            {own ? t('settings.skills.srcPrivate') : skill.source === 'shared' ? t('settings.skills.srcShared') : skill.source === 'agents' ? '~/.agents' : t('settings.skills.srcBuiltin')}
          </span>
          {skill.hidden && (
            <span className={`${chip} bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300`} title={t('settings.skills.hiddenHint')}>
              {t('settings.skills.hiddenBadge')}
            </span>
          )}
          {skill.overridesShared && (
            <span className="text-[10.5px] text-amber-700 dark:text-amber-300">{t('settings.skills.overridesShared')}</span>
          )}
          {skill.overriddenBy && (
            <span className="text-[10.5px] text-[var(--text-muted)]">
              {skill.overriddenBySource === 'shared'
                ? t('settings.skills.overriddenShared')
                : skill.overriddenBySource === 'agents'
                  ? t('settings.skills.overriddenAgents')
                  : t('settings.skills.overriddenPrivate')}
            </span>
          )}
          {/* K-d: who saved this file and when. Absent on hand-written skills, so the row stays as it was. */}
          {skill.origin && (
            <span className="text-[10.5px] text-[var(--text-muted)]" title={t('settings.skills.originTitle')}>
              {skill.origin}
            </span>
          )}
          {skill.updated && (
            <span className="text-[10.5px] text-[var(--text-muted)]" title={t('settings.skills.updatedTitle')}>
              {skill.updated}
            </span>
          )}
        </span>
      </span>
      <span
        className={`mt-0.5 ml-[18px] break-words text-[11px] leading-relaxed text-[var(--text-secondary)] ${
          expanded ? 'block line-clamp-none' : 'line-clamp-1'
        }`}
      >
        {skill.description || t('settings.skills.noDesc')}
      </span>
      {expanded && showDir && skill.dir && (
        <span className="mt-1 ml-[18px] block font-mono text-[10px] text-[var(--text-muted)] break-all">
          {skill.dir}
        </span>
      )}
    </button>
  );
};

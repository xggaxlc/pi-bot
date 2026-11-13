import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Copy } from 'lucide-react';
import type { SkillEntry } from '../../types';

/**
 * A path shown as clickable monospace text: one click copies it, and the label flips to 已复制 for a moment.
 * The repo had no shared helper (`MessageRenderer`'s copy lives inside a code block), so this is the small one.
 */
export const CopyPath: React.FC<{ value: string; className?: string }> = ({ value, className = '' }) => {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1600);
    } catch {
      // clipboard blocked (insecure origin / denied): the path is still selectable text
    }
  };

  return (
    <button
      type="button"
      onClick={() => void onCopy()}
      title={`复制 ${value}`}
      aria-label={`复制路径 ${value}`}
      className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 ${className}`}
    >
      <span className="truncate">{value}</span>
      {copied ? (
        <span className="flex-shrink-0 text-emerald-600">已复制</span>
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
export const SkillRow: React.FC<{ skill: SkillEntry }> = ({ skill }) => {
  const [expanded, setExpanded] = useState(false);
  const own = skill.source === 'bot';

  return (
    <button
      type="button"
      onClick={() => setExpanded((prev) => !prev)}
      aria-expanded={expanded}
      title={expanded ? '收起描述' : '展开全文'}
      className={`block w-full min-w-0 px-2.5 py-2 text-left transition-colors hover:bg-zinc-50/80 ${
        // 被私有同名覆盖的共享项：整行降透明度，一眼看出它不会进提示词
        skill.overriddenBy ? 'opacity-60' : ''
      }`}
    >
      <span className="flex min-w-0 items-start gap-1.5">
        <ChevronDown
          className={`mt-0.5 h-3 w-3 flex-shrink-0 text-zinc-400 transition-transform ${
            expanded ? 'rotate-180' : ''
          }`}
        />
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1">
          <span className="max-w-full truncate font-mono text-[11.5px] text-zinc-800">{skill.name}</span>
          <span className={`${chip} ${own ? 'bg-zinc-900 text-white' : 'bg-zinc-100 text-zinc-600'}`}>
            {own ? '私有' : skill.source === 'shared' ? '实例共享' : '~/.agents'}
          </span>
          {skill.hidden && (
            <span className={`${chip} bg-amber-50 text-amber-700`} title="不参与自动调用">
              不在提示词中
            </span>
          )}
          {skill.overridesShared && (
            <span className="text-[10.5px] text-amber-700">覆盖共享同名项</span>
          )}
          {skill.overriddenBy && (
            <span className="text-[10.5px] text-zinc-500">
              {skill.overriddenBySource === 'shared' ? '被实例共享同名覆盖' : '被私有同名覆盖'}
            </span>
          )}
          {/* K-d: who saved this file and when. Absent on hand-written skills, so the row stays as it was. */}
          {skill.origin && (
            <span className="text-[10.5px] text-zinc-500" title="frontmatter origin：谁写的这份技能">
              {skill.origin}
            </span>
          )}
          {skill.updated && (
            <span className="text-[10.5px] text-zinc-400" title="frontmatter updated：最后一次保存日期">
              {skill.updated}
            </span>
          )}
        </span>
      </span>
      <span
        className={`mt-0.5 ml-[18px] break-words text-[11px] leading-relaxed text-zinc-500 ${
          expanded ? 'line-clamp-none' : 'line-clamp-1'
        }`}
      >
        {skill.description || '（无描述）'}
      </span>
    </button>
  );
};

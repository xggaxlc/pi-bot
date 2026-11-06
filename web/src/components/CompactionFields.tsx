import React from 'react';
import type { CompactionPolicy } from '../types';

export const COMPACTION_BOUNDS = {
  reserveTokens: [1024, 500_000],
  keepRecentTokens: [1000, 500_000],
  backgroundTokens: [0, 500_000],
} as const;

const FIELDS = [
  {
    key: 'reserveTokens',
    label: '预留',
    hint: '上下文超过「窗口减去这个数」就开始压缩。',
  },
  {
    key: 'keepRecentTokens',
    label: '保留近期',
    hint: '压缩后，最近这段原文原样留下。',
  },
  {
    key: 'backgroundTokens',
    label: '后台提前量',
    hint: '比阻塞线再早这么多就在后台压缩。0 表示不提前。',
  },
] as const;

export interface CompactionDraft {
  enabled: boolean;
  reserveTokens: string;
  keepRecentTokens: string;
  backgroundTokens: string;
}

export function draftFromPolicy(policy: CompactionPolicy): CompactionDraft {
  return {
    enabled: policy.enabled,
    reserveTokens: String(policy.reserveTokens),
    keepRecentTokens: String(policy.keepRecentTokens),
    backgroundTokens: String(policy.backgroundTokens),
  };
}

export function parseCompactionDraft(draft: CompactionDraft): { ok: true; policy: CompactionPolicy } | { ok: false; error: string } {
  const policy = { enabled: draft.enabled } as CompactionPolicy;
  for (const field of FIELDS) {
    const raw = draft[field.key].trim();
    if (!/^\d+$/.test(raw)) return { ok: false, error: `${field.label} 需要是整数` };
    const value = Number(raw);
    const [min, max] = COMPACTION_BOUNDS[field.key];
    if (value < min || value > max) return { ok: false, error: `${field.label} 需要是 ${min} 到 ${max} 的整数` };
    policy[field.key] = value;
  }
  return { ok: true, policy };
}

export const CompactionFields: React.FC<{
  idPrefix: string;
  draft: CompactionDraft;
  onChange: (draft: CompactionDraft) => void;
}> = ({ idPrefix, draft, onChange }) => {
  return (
    <div className="space-y-3">
      <label htmlFor={`${idPrefix}-enabled`} className="flex items-start gap-2 text-zinc-800">
        <input
          id={`${idPrefix}-enabled`}
          name={`${idPrefix}-enabled`}
          type="checkbox"
          className="mt-0.5 accent-emerald-600"
          checked={draft.enabled}
          onChange={(e) => onChange({ ...draft, enabled: e.target.checked })}
        />
        <span>
          <span className="block font-medium">自动压缩</span>
          <span className="block text-[11px] text-zinc-400 font-normal leading-relaxed">
            关掉后不再按阈值自动压缩。上下文真的满了，仍会压缩一次，避免发不出去。
          </span>
        </span>
      </label>

      {FIELDS.map((field) => {
        const id = `${idPrefix}-${field.key}`;
        return (
          <div key={field.key}>
            <label htmlFor={id} className="block font-medium text-zinc-700 mb-1">
              {field.label}
            </label>
            <input
              id={id}
              name={id}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              value={draft[field.key]}
              onChange={(e) => onChange({ ...draft, [field.key]: e.target.value.replace(/[^\d]/g, '') })}
              aria-describedby={`${id}-hint`}
              className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs text-zinc-800 outline-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
            />
            <p id={`${id}-hint`} className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
              {field.hint}
            </p>
          </div>
        );
      })}
    </div>
  );
};

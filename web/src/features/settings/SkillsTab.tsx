import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { api } from '../../lib/api';
import type { SkillCatalog } from '../../types';
import { CopyPath, SkillRow } from './SkillRow';

/**
 * Settings tab: the skills every bot shares, from `~/.agents/skills`. Read-only by design — skills are
 * directories on disk, and this panel's job is to show what is there and where. The private half belongs
 * to the bot editor (`EditBotModal`), both read from the same `GET /api/skills/:botId` payload.
 */
export const SkillsTab: React.FC<{ botId: string | null }> = ({ botId }) => {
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
      setError(err instanceof Error ? err.message : '读取技能失败');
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
      <div className="h-full min-h-[180px] flex flex-col items-center justify-center gap-1 text-center text-zinc-400 select-none">
        <span className="text-xs">先选择一个 Bot</span>
        <span className="text-[11px]">技能清单要按 Bot 读取（私有目录因 Bot 而异）</span>
      </div>
    );
  }

  if (loading && !data) {
    return (
      <div className="space-y-3">
        <div className="h-4 w-28 rounded bg-zinc-100 animate-pulse" />
        <div className="h-3 w-64 rounded bg-zinc-100 animate-pulse" />
        <div className="space-y-2 pt-2">
          {[0, 1, 2, 3].map((row) => (
            <div key={row} className="h-9 rounded-xl bg-zinc-50 animate-pulse" />
          ))}
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="h-full min-h-[180px] flex flex-col items-center justify-center gap-2 text-center">
        <AlertCircle className="w-4 h-4 text-red-500" />
        <p className="text-[12px] text-red-600">{error}</p>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-zinc-200 text-[11.5px] text-zinc-700 hover:bg-zinc-50"
        >
          <RefreshCw className="w-3 h-3" />
          重试
        </button>
      </div>
    );
  }

  const shared = data?.shared ?? [];
  // 本 tab 只谈共享来源：N = 共享条目数，K = 其中会进提示词的（非 hidden）。私有那半在 Bot 编辑面板。
  const visible = shared.filter((skill) => !skill.hidden).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="font-medium text-zinc-800">技能</h3>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[10.5px] text-zinc-600">
            共享 {data?.counts.shared ?? shared.length}
          </span>
          <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10.5px] text-emerald-700">
            进提示词 {visible}
          </span>
        </div>
      </div>

      <p className="text-[11px] leading-relaxed text-zinc-400">
        所有 Bot 共享的技能，来自实例共享目录 <span className="font-mono">{data?.roots.shared ?? '数据目录/skills'}</span>
        （Bot 提升技能时经你批准写入，或你手工放入）和 <span className="font-mono">{data?.roots.agents ?? '~/.agents/skills'}</span>
        （只读）；同名时实例共享优先。每个 Bot 自己的私有技能在它的编辑面板里。
      </p>

      <section className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <div className="flex items-center gap-1.5">
            <h4 className="text-[11px] font-medium text-zinc-600">共享</h4>
            <span className="rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10px] text-zinc-500">只读</span>
          </div>
          {data && (
            <span className="flex flex-wrap items-center gap-1.5">
              <CopyPath value={data.roots.shared} />
              <CopyPath value={data.roots.agents} />
            </span>
          )}
        </div>

        {shared.length === 0 ? (
          <p className="rounded-xl border border-dashed border-zinc-200 px-3 py-6 text-center text-[11px] leading-relaxed text-zinc-400">
            这里还没有共享技能。把技能放进 <span className="font-mono">{data?.roots.shared ?? '数据目录/skills'}</span>
            /&lt;name&gt;/SKILL.md 即可，所有 Bot 下次对话就能用。
          </p>
        ) : (
          <div className="divide-y divide-zinc-100 overflow-hidden rounded-xl border border-zinc-200/90">
            {shared.map((skill) => (
              <SkillRow key={`${skill.source}:${skill.name}`} skill={skill} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
};

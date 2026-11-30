import { useCallback, useEffect, useRef, useState } from 'react';
import type { SkillCatalog } from '../../types';
import { api } from '../../lib/api';
import { createSkillsCatalogGate, type CatalogLoadMode } from '../../lib/skillsCatalogGate';

export interface SkillsCatalogState {
  catalog: SkillCatalog | null;
  loading: boolean;
  error: string;
  /** 手动刷新（刷新按钮 / 失败重试）：总是重新拉一次。 */
  reload: () => void;
}

export interface UseSkillsCatalogParams {
  open: boolean;
  botId: string;
  initialCatalog?: SkillCatalog | null;
  onCatalogLoaded?: (catalog: SkillCatalog) => void;
}

/**
 * `BotSkillsModal` 的目录数据：进弹窗自动补拉一次、手动刷新随时重拉、在途请求不叠加。
 *
 * 判断全在 `lib/skillsCatalogGate.ts`（纯函数，可单测）；这里只负责把结果写进 state。
 * `onCatalogLoaded` / `botId` 走 ref：父组件把回调写成内联箭头函数时每次渲染都是新身份，
 * 放进 effect 依赖就会把「一次开合补拉一次」变成「父组件每渲染一次补拉一次」（#568 review P2）。
 */
export function useSkillsCatalog({
  open,
  botId,
  initialCatalog = null,
  onCatalogLoaded,
}: UseSkillsCatalogParams): SkillsCatalogState {
  const gateRef = useRef(createSkillsCatalogGate<SkillCatalog>());
  const onLoadedRef = useRef(onCatalogLoaded);
  onLoadedRef.current = onCatalogLoaded;
  const botIdRef = useRef(botId);
  botIdRef.current = botId;

  const [catalog, setCatalog] = useState<SkillCatalog | null>(initialCatalog);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback((mode: CatalogLoadMode) => {
    const target = botIdRef.current;
    const { started, outcome } = gateRef.current.load(mode, () =>
      api<SkillCatalog>(`/api/skills/${encodeURIComponent(target)}`),
    );
    if (started) {
      setLoading(true);
      setError('');
    }
    void outcome.then((result) => {
      if (result.status === 'skipped') return;
      if (started) setLoading(false);
      if (result.status === 'loaded') {
        setCatalog(result.value);
        onLoadedRef.current?.(result.value);
      } else {
        setError(result.error instanceof Error ? result.error.message : '读取技能失败');
      }
    });
  }, []);

  // 开合切换 / 换 Bot = 新周期：允许再自动补拉一次，上一轮的报错不再挂着。
  useEffect(() => {
    gateRef.current.reset();
    setLoading(false);
    setError('');
  }, [open, botId]);

  useEffect(() => {
    if (!open) return;
    // 父组件已经喂了同一个 Bot 的目录就不必再拉（喂来的目录可能晚一拍到，到了再收下）。
    if (initialCatalog && initialCatalog.botId === botId) {
      setCatalog(initialCatalog);
      return;
    }
    load('auto');
  }, [open, botId, initialCatalog, load]);

  const reload = useCallback(() => {
    load('manual');
  }, [load]);

  return { catalog, loading, error, reload };
}

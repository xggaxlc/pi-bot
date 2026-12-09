import { useCallback, useEffect, useRef, useState } from 'react';
import type { SkillCatalog } from '../../types';
import { api } from '../../lib/api';
import { createSkillsCatalogGate, type CatalogLoadMode } from '../../lib/skillsCatalogGate';
import { t } from '../../lib/i18n';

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
 *
 * 换 Bot 的竞态：`gate.reset()` 只清标记、**不取消**已发出的请求，旧 Bot 的 `/api/skills/:id`
 * 可能后到。所以每次 `reset`（开合 / 换 Bot）都 `++` 一个 generation，请求回来只在 generation
 * 相等时才写 `catalog` / `loading` / `error` —— 旧请求的结果直接丢，不把新 Bot 的目录覆盖掉，
 * 也不会把新请求的 loading 提前关掉。
 */
export function useSkillsCatalog({
  open,
  botId,
  initialCatalog = null,
  onCatalogLoaded,
}: UseSkillsCatalogParams): SkillsCatalogState {
  const gateRef = useRef(createSkillsCatalogGate<SkillCatalog>());
  /** 周期代际：开合 / 换 Bot 时 ++，旧代际的请求结果一律丢弃。 */
  const generationRef = useRef(0);
  const onLoadedRef = useRef(onCatalogLoaded);
  onLoadedRef.current = onCatalogLoaded;
  const botIdRef = useRef(botId);
  botIdRef.current = botId;

  const [catalog, setCatalog] = useState<SkillCatalog | null>(initialCatalog);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  /** 最近一次真正写进 state 的目录：`initialCatalog` 换对象身份但内容相同（同一 Bot）时不必再 set。 */
  const catalogRef = useRef<SkillCatalog | null>(catalog);
  catalogRef.current = catalog;

  const load = useCallback((mode: CatalogLoadMode) => {
    const generation = generationRef.current;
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
      // 旧代际（已经关掉 / 换了 Bot）的请求后到：结果直接丢，不写 state
      if (generationRef.current !== generation) return;
      if (started) setLoading(false);
      if (result.status === 'loaded') {
        setCatalog(result.value);
        onLoadedRef.current?.(result.value);
      } else {
        setError(result.error instanceof Error ? result.error.message : t('dialogs.botSkills.loadFailed'));
      }
    });
  }, []);

  // 开合切换 / 换 Bot = 新周期：允许再自动补拉一次，上一轮的报错与在途结果都不再算数。
  useEffect(() => {
    generationRef.current += 1;
    gateRef.current.reset();
    setLoading(false);
    setError('');
  }, [open, botId]);

  // 依赖收到 `initialCatalog?.botId`：父组件每次渲染传一个新对象（同一 Bot、同一内容）时不该再跑一遍
  // （那会白 setCatalog 一次、白渲染一轮），只有真的换了 Bot 才重新判断。
  const initialCatalogBotId = initialCatalog?.botId ?? null;

  useEffect(() => {
    if (!open) return;
    // 父组件已经喂了同一个 Bot 的目录就不必再拉（喂来的目录可能晚一拍到，到了再收下）。
    if (initialCatalog && initialCatalog.botId === botId) {
      if (catalogRef.current !== initialCatalog) setCatalog(initialCatalog);
      return;
    }
    load('auto');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initialCatalog 只按 botId 判等，见上面的注释
  }, [open, botId, initialCatalogBotId, load]);

  const reload = useCallback(() => {
    load('manual');
  }, [load]);

  return { catalog, loading, error, reload };
}

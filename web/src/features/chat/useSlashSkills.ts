import { useCallback, useEffect, useRef, useState } from 'react';
import type { SkillCatalog, SkillEntry } from '../../types';
import { api } from '../../lib/api';
import { activeSkillsFromCatalog } from '../../lib/slashCommands';

const EMPTY_SKILLS: SkillEntry[] = [];

/**
 * 斜杠菜单用的技能目录。按 Bot 缓存，切换时先亮缓存再后台刷新；
 * 请求序号挡住过期回包，2 秒内不重复拉。
 */
export function useSlashSkills(activeBotId: string | undefined): {
  visibleSkills: readonly SkillEntry[];
  visibleSkillsLoading: boolean;
  refreshSlashSkills: () => void;
} {
  const [skillsState, setSkillsState] = useState<{
    botId: string | undefined;
    skills: SkillEntry[];
    loading: boolean;
  }>({ botId: activeBotId, skills: EMPTY_SKILLS, loading: false });
  const skillsCacheRef = useRef<Map<string, SkillEntry[]>>(new Map());
  const lastSkillsFetchRef = useRef<Map<string, number>>(new Map());
  const requestSeqRef = useRef<Map<string, number>>(new Map());
  const inFlightRef = useRef<Set<string>>(new Set());
  const activeBotIdRef = useRef(activeBotId);
  activeBotIdRef.current = activeBotId;
  const loadBotSkills = useCallback(async (botId: string, showLoading: boolean) => {
    if (inFlightRef.current.has(botId)) return;
    inFlightRef.current.add(botId);
    lastSkillsFetchRef.current.set(botId, Date.now());
    const seq = (requestSeqRef.current.get(botId) ?? 0) + 1;
    requestSeqRef.current.set(botId, seq);

    if (showLoading) {
      setSkillsState((prev) => ({
        botId,
        skills: prev.botId === botId ? prev.skills : EMPTY_SKILLS,
        loading: true,
      }));
    }
    try {
      const catalog = await api<SkillCatalog>(`/api/skills/${encodeURIComponent(botId)}`);
      if (requestSeqRef.current.get(botId) !== seq) return;
      const next = activeSkillsFromCatalog(catalog);
      skillsCacheRef.current.set(botId, next);
      if (activeBotIdRef.current === botId) {
        setSkillsState({ botId, skills: next, loading: false });
      }
    } catch {
      lastSkillsFetchRef.current.delete(botId);
      if (requestSeqRef.current.get(botId) !== seq) return;
      if (activeBotIdRef.current === botId) {
        setSkillsState((prev) => ({
          botId,
          skills: prev.botId === botId ? prev.skills : EMPTY_SKILLS,
          loading: false,
        }));
      }
    } finally {
      if (requestSeqRef.current.get(botId) === seq) {
        inFlightRef.current.delete(botId);
      }
    }
  }, []);

  useEffect(() => {
    const botId = activeBotId;
    if (!botId) {
      setSkillsState({ botId: undefined, skills: EMPTY_SKILLS, loading: false });
      return;
    }
    const cached = skillsCacheRef.current.get(botId);
    if (cached) {
      setSkillsState({ botId, skills: cached, loading: false });
      void loadBotSkills(botId, false);
    } else {
      void loadBotSkills(botId, true);
    }
  }, [activeBotId, loadBotSkills]);

  const refreshSlashSkills = useCallback(() => {
    const botId = activeBotIdRef.current;
    if (!botId || inFlightRef.current.has(botId)) return;
    const lastAt = lastSkillsFetchRef.current.get(botId) ?? 0;
    if (Date.now() - lastAt < 2000) return;
    void loadBotSkills(botId, false);
  }, [loadBotSkills]);

  const currentBotId = activeBotId;
  const cachedForCurrent = currentBotId ? skillsCacheRef.current.get(currentBotId) : undefined;
  const visibleSkills = !currentBotId
    ? EMPTY_SKILLS
    : skillsState.botId === currentBotId
      ? skillsState.skills
      : (cachedForCurrent ?? EMPTY_SKILLS);
  const visibleSkillsLoading = !currentBotId
    ? false
    : skillsState.botId === currentBotId
      ? skillsState.loading
      : cachedForCurrent === undefined;

  return { visibleSkills, visibleSkillsLoading, refreshSlashSkills };
}

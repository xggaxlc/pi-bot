import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getUpdateStatus } from '../lib/api';
import { shouldPollUpdate, shouldShowUpdateBadge } from '../lib/updateBadge';

/**
 * 侧栏版本号旁的「可更新」角标。
 *
 * 它只是提示：**绝不触发升级**，点击行为和版本号按钮一致（打开「设置-关于」，升级由用户在那里自己点）。
 * 判断规则全在 `lib/updateBadge.ts`（纯函数），这个文件只负责定时去问一次、然后渲染。
 */

/** 定时器粒度：每分钟醒一次，真正的查询节奏由 `shouldPollUpdate` 卡（默认 12 分钟）。 */
const TICK_MS = 60_000;

/**
 * 轮询更新状态，返回是否该显示角标。
 *
 * 节奏：挂载时查一次，之后每 `TICK_MS` 醒来看够不够 TTL；页面在后台（`document.hidden`）时完全不查，
 * 切回前台时由 `visibilitychange` 触发同一个判断——距上次查询超过 TTL 才补查。
 * 查询失败一律静默：不弹错、不重试轰炸（下一次机会就是下一个 TTL）。
 */
export function useUpdateBadge(): boolean {
  const [hasUpdate, setHasUpdate] = useState(false);
  /** 上次查询的**开始**时间；`null` = 这次会话还没查过。 */
  const lastCheckedAtRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);

  const check = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    lastCheckedAtRef.current = Date.now();
    try {
      const result = await getUpdateStatus();
      setHasUpdate(shouldShowUpdateBadge(result));
    } catch {
      // 静默：拿不到结果（网络/服务端异常）时保持上一次结论，不弹错也不立刻重试。
    } finally {
      inFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    const poll = () => {
      const hidden = typeof document !== 'undefined' && document.hidden;
      if (shouldPollUpdate({ now: Date.now(), lastCheckedAt: lastCheckedAtRef.current, hidden })) {
        void check();
      }
    };

    // 启动查一次（页面一开始就在后台时先不查，切回前台再补）。
    poll();
    const timer = setInterval(poll, TICK_MS);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', poll);
    }
    return () => {
      clearInterval(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', poll);
      }
    };
  }, [check]);

  return hasUpdate;
}

import { useI18n } from '../lib/i18n';

/** 角标本体：一颗很小的琥珀色圆点，克制到只在有更新时出现。 */
export const UpdateBadgeDot: React.FC = () => {
  const { t } = useI18n();
  return (
    <span
      role="img"
      aria-label={t('dialogs.updateBadge.label')}
      className="ml-0.5 inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full bg-amber-500 dark:bg-amber-400 ring-2 ring-amber-500/25"
    />
  );
};

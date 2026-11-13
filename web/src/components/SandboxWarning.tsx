import React, { useEffect, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { api } from '../lib/api';
import type { SandboxStatus, SecurityPayload } from '../types';

/**
 * 侧栏底部的「命令沙箱不可用」提示（D233 补充）。只在**不可用且没被关掉**时出现，点击进「设置 → 安全」看原因和修复
 * 命令。`required` 且不可用（本机 bash 全部拒绝）用红色，其余琥珀色。
 *
 * 挂载时查一次，之后每 10 分钟（页面在后台时不查）；查询失败静默。用缓存的探测结果，不触发服务端重探。
 */
const POLL_MS = 10 * 60_000;

export function sandboxWarningOf(status: SandboxStatus | null | undefined): 'blocking' | 'degraded' | null {
  if (!status || status.available || status.mode === 'off') return null;
  return status.mode === 'required' ? 'blocking' : 'degraded';
}

export function useSandboxWarning(): 'blocking' | 'degraded' | null {
  const [level, setLevel] = useState<'blocking' | 'degraded' | null>(null);
  useEffect(() => {
    let cancelled = false;
    const check = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      api<SecurityPayload>('/api/security')
        .then((payload) => {
          if (!cancelled) setLevel(sandboxWarningOf(payload.sandbox));
        })
        .catch(() => {
          /* 静默 */
        });
    };
    check();
    const timer = setInterval(check, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);
  return level;
}

export const SandboxWarningButton: React.FC<{ level: 'blocking' | 'degraded'; collapsed?: boolean; onClick: () => void }> = ({ level, collapsed = false, onClick }) => {
  const label = level === 'blocking' ? '命令沙箱不可用，本机命令已全部拒绝' : '命令沙箱不可用';
  return (
    <button
      type="button"
      aria-label={`${label}，点击查看修复办法`}
      title={`${label}，点击查看修复办法`}
      onClick={onClick}
      className={`flex items-center gap-1 px-1.5 py-1 rounded-[var(--radius-sm)] text-[11px] font-medium cursor-pointer hover:bg-[var(--bg-hover)] ${
        level === 'blocking' ? 'text-rose-600 dark:text-rose-400' : 'text-amber-700 dark:text-amber-300'
      }`}
    >
      <ShieldAlert className="w-3.5 h-3.5 flex-shrink-0" />
      {!collapsed && <span>{level === 'blocking' ? '沙箱不可用·已拒绝命令' : '沙箱不可用'}</span>}
    </button>
  );
};

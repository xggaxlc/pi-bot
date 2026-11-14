import React from 'react';
import { AlertTriangle, Clock } from 'lucide-react';
import type { StaleWorkItem, StaleWorkReport } from '../../types';

/**
 * 「卡住但没人知道」的运行行（G-31）。
 *
 * 只看 props，不自己取数：`/api/system/stale-work` 的请求在 `AboutTab` 里发一次（打开面板时），数据形状与
 * 判据都在服务端（`src/runtime/stale-work.ts`）。三种状态分开说：
 *
 *   1. **查不到**（网络 / 500 / `ok:false`）→ 明说「这不代表没有」，不能显示成「一切正常」；
 *   2. 真没有 → 不渲染（面板平时不该多一块）；
 *   3. 有 → 逐条列 id、标题、多久没动、为什么判它卡住、怎么清。
 *
 * 这些行的共同点：看板写着 `running`，harness 那边已经没人能推进它（任务没了 / 定义接不了 / 该唤醒没人叫），
 * 于是它**永久占着并发名额**，不取消就再也不会有结果。
 */
export const StaleWorkNotice: React.FC<{
  report: StaleWorkReport | null;
  /** 请求本身失败时的文案；`null` / 省略 = 没失败。 */
  error?: string | null;
}> = ({ report, error }) => {
  if (error) {
    return (
      <div className="flex items-start gap-3 p-3.5 rounded-[var(--radius-lg)] bg-amber-500/10 border border-amber-500/25">
        <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
        <div className="min-w-0">
          <div className="text-xs font-semibold text-amber-900 dark:text-amber-200">暂时查不到卡住的任务</div>
          <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5 break-words">
            {error}。这不代表没有——需要的时候刷新一次面板重查。
          </p>
        </div>
      </div>
    );
  }
  if (!report) return null;
  if (!report.ok) {
    return (
      <div className="flex items-start gap-3 p-3.5 rounded-[var(--radius-lg)] bg-amber-500/10 border border-amber-500/25">
        <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
        <div className="min-w-0">
          <div className="text-xs font-semibold text-amber-900 dark:text-amber-200">无法判断有没有卡住的任务</div>
          <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5 break-words">
            {report.error || '未能读取当前正在执行的任务列表'}。这一次的结论是「没查成」，不是「没有」。
          </p>
        </div>
      </div>
    );
  }
  if (report.total === 0) return null;

  const age = (item: StaleWorkItem): string => {
    const minutes = Math.max(1, Math.round(item.ageMs / 60_000));
    if (minutes < 60) return `${minutes} 分钟`;
    const hours = Math.round(minutes / 6) / 10;
    return `${hours} 小时`;
  };
  const label: Record<StaleWorkItem['kind'], string> = { task: '任务', subagent: '分身', schedule: '定时任务' };

  return (
    <div className="rounded-[var(--radius-lg)] border border-amber-500/25 bg-amber-500/10 p-4 space-y-3">
      <div className="flex items-start gap-3">
        <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
        <div className="min-w-0">
          <div className="text-xs font-semibold text-amber-900 dark:text-amber-200">
            有 {report.total} 个运行中的任务卡住了，不会再有任何进展
          </div>
          <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5">
            这些任务仍在占用 Bot 的同时执行名额，若不取消可能会影响新任务排队。详情如下：
          </p>
        </div>
      </div>
      <ul className="space-y-2">
        {report.items.map((item) => (
          <li
            key={`${item.kind}:${item.id}`}
            className="rounded-[var(--radius-md)] bg-[var(--bg-elevated)] border border-amber-500/25 px-3 py-2 space-y-1"
          >
            <div className="flex items-center gap-2 flex-wrap text-xs">
              <span className="font-semibold text-amber-900 dark:text-amber-200">
                [{label[item.kind]}] {item.id}
              </span>
              <span className="inline-flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-300">
                <Clock className="w-3 h-3" />
                {`${age(item)}没动`}
              </span>
              {item.botName && <span className="text-[11px] text-[var(--text-muted)]">{item.botName}</span>}
              {item.title && <span className="text-[11px] text-[var(--text-secondary)] truncate">{item.title}</span>}
            </div>
            <p className="text-[11px] text-amber-800 dark:text-amber-300 break-words">{item.detail}</p>
            <p className="text-[11px] text-[var(--text-muted)]">怎么清：{item.action}</p>
          </li>
        ))}
      </ul>
      {report.truncated && (
        <p className="text-[11px] text-amber-700 dark:text-amber-300">只列了前 {report.items.length} 条，还有更多没列出。</p>
      )}
    </div>
  );
};

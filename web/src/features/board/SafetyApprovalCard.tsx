import React from 'react';
import { ApprovalRequest } from '../../types';
import { ShieldAlert, Check, X, ShieldCheck } from 'lucide-react';

interface SafetyApprovalCardProps {
  approval: ApprovalRequest;
  /** 申请方 Bot 的显示名；找不到这只 Bot 时才退回 `approval.botId`。 */
  botName?: string;
  onDecide: (id: string, decision: 'allow' | 'deny' | 'always') => Promise<void>;
  loading?: boolean;
}

export const SafetyApprovalCard: React.FC<SafetyApprovalCardProps> = ({
  approval,
  botName,
  onDecide,
  loading = false,
}) => {
  const [deciding, setDeciding] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const handleDecision = async (decision: 'allow' | 'deny' | 'always') => {
    setDeciding(decision);
    setError(null);
    try {
      await onDecide(approval.id, decision);
    } catch {
      setError('审批提交失败，请重试。');
    } finally {
      setDeciding(null);
    }
  };

  const command =
    typeof approval.args?.command === 'string'
      ? approval.args.command
      : typeof approval.args?.cmd === 'string'
      ? approval.args.cmd
      : null;

  return (
    <div className="bg-[var(--bg-elevated)] border border-[var(--border-subtle)] border-l-[3px] border-l-amber-500 rounded-2xl p-3.5 sm:p-4 shadow-xs space-y-3 my-2.5 sm:my-3 animate-in fade-in zoom-in-98 duration-150">
      {/* 头部标题与状态胶囊 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 sm:gap-2 text-[var(--text-primary)] font-semibold text-xs sm:text-[13.5px] min-w-0">
          <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 flex-shrink-0" />
          <span className="truncate">
            <strong className="font-semibold text-[var(--text-primary)]">{botName || approval.botId}</strong> 申请执行{' '}
            <code className="text-[11px] sm:text-xs bg-amber-500/12 text-amber-800 dark:text-amber-300 px-1.5 py-0.5 rounded-md font-mono">
              {approval.tool}
            </code>
          </span>
        </div>

        <span className="text-[10.5px] sm:text-[11px] font-medium bg-amber-500/12 text-amber-800 dark:text-amber-300 px-2 py-0.5 rounded-full border border-amber-500/25 flex-shrink-0">
          待审批
        </span>
      </div>

      {/* 命令描述或原因 */}
      <div className="text-xs text-[var(--text-secondary)] leading-relaxed">
        {command ? (
          <div className="space-y-1">
            <span className="text-[var(--text-muted)] font-normal">执行命令: </span>
            <span className="font-mono text-[var(--text-primary)] break-all select-all font-medium text-[11.5px]">
              {command}
            </span>
          </div>
        ) : (
          <div className="space-y-1">
            <span className="text-[var(--text-muted)] font-normal">权限类别: </span>
            <span className="font-medium text-[var(--text-primary)]">{approval.capability || approval.reason || '危险调用'}</span>
          </div>
        )}
      </div>

      {/* 详细参数预览框 */}
      <div className="bg-[var(--bg-code)] text-[var(--text-code)] border border-[var(--border-subtle)] rounded-xl p-3 overflow-x-auto text-[11.5px] font-mono shadow-2xs select-text">
        <pre className="whitespace-pre-wrap break-all leading-normal">
          {JSON.stringify(approval.args, null, 2)}
        </pre>
      </div>

      {error && (
        <div className="text-xs text-rose-600 dark:text-rose-400" data-testid="approval-submit-error" role="alert">
          {error}
        </div>
      )}

      {/* 底部审批操作按钮群（失败后同一组按钮即重试） */}
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        <button
          type="button"
          onClick={() => handleDecision('allow')}
          disabled={loading || Boolean(deciding)}
          className="flex items-center gap-1.5 px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white rounded-xl text-xs font-medium transition-colors shadow-xs cursor-pointer disabled:opacity-50"
        >
          <Check className="w-3.5 h-3.5" />
          <span>{deciding === 'allow' ? '允许中…' : '允许'}</span>
        </button>

        <button
          type="button"
          onClick={() => handleDecision('always')}
          disabled={loading || Boolean(deciding)}
          className="flex items-center gap-1.5 px-3.5 py-1.5 bg-[var(--bg-surface-2)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] border border-[var(--border-subtle)] rounded-xl text-xs font-medium transition-colors shadow-2xs cursor-pointer disabled:opacity-50"
        >
          <ShieldCheck className="w-3.5 h-3.5 text-[var(--text-muted)]" />
          <span>{deciding === 'always' ? '设置中…' : '此 Bot 始终允许'}</span>
        </button>

        <button
          type="button"
          onClick={() => handleDecision('deny')}
          disabled={loading || Boolean(deciding)}
          className="flex items-center gap-1.5 px-3.5 py-1.5 bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 border border-rose-500/25 rounded-xl text-xs font-medium transition-colors cursor-pointer disabled:opacity-50"
        >
          <X className="w-3.5 h-3.5" />
          <span>{deciding === 'deny' ? '拒绝中…' : '拒绝'}</span>
        </button>
      </div>
    </div>
  );
};

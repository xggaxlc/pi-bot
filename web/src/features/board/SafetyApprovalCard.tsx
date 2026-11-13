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

  const handleDecision = async (decision: 'allow' | 'deny' | 'always') => {
    setDeciding(decision);
    try {
      await onDecide(approval.id, decision);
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
    <div className="bg-amber-50/70 border border-amber-200/90 rounded-2xl p-3.5 sm:p-5 shadow-xs space-y-3 sm:space-y-3.5 my-2.5 sm:my-3 animate-in fade-in zoom-in-98 duration-150">
      {/* 头部标题与状态胶囊 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 sm:gap-2 text-zinc-900 font-semibold text-xs sm:text-[13.5px] min-w-0">
          <ShieldAlert className="w-4 h-4 text-amber-600 flex-shrink-0" />
          <span className="truncate">
            <strong className="font-semibold text-zinc-900">{botName || approval.botId}</strong> 申请执行{' '}
            <code className="text-[11px] sm:text-xs bg-amber-100/80 text-amber-900 px-1.5 py-0.5 rounded-md font-mono">
              {approval.tool}
            </code>
          </span>
        </div>

        <span className="text-[10.5px] sm:text-[11px] font-medium bg-amber-100 text-amber-800 px-2 py-0.5 rounded-full border border-amber-200/60 flex-shrink-0">
          待审批
        </span>
      </div>

      {/* 命令描述或原因 */}
      <div className="text-xs text-zinc-700 leading-relaxed">
        {command ? (
          <div className="space-y-1.5">
            <span className="text-zinc-500 font-normal">执行命令: </span>
            <span className="font-mono text-zinc-800 break-all select-all font-medium text-[11.5px]">
              {command}
            </span>
          </div>
        ) : (
          <div className="space-y-1">
            <span className="text-zinc-500 font-normal">权限类别: </span>
            <span className="font-medium text-zinc-800">{approval.capability || approval.reason || '危险调用'}</span>
          </div>
        )}
      </div>

      {/* 详细参数预览框 (复刻截图 1) */}
      <div className="bg-white/90 border border-zinc-200/80 rounded-xl p-3 overflow-x-auto text-[11.5px] font-mono text-zinc-800 shadow-2xs select-text">
        <pre className="whitespace-pre-wrap break-all leading-normal">
          {JSON.stringify(approval.args, null, 2)}
        </pre>
      </div>

      {/* 底部审批操作按钮群 (复刻截图 1) */}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <button
          type="button"
          onClick={() => handleDecision('allow')}
          disabled={loading || Boolean(deciding)}
          className="flex items-center gap-1.5 px-4 py-1.5 bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white rounded-xl text-xs font-medium transition-colors shadow-xs cursor-pointer disabled:opacity-50"
        >
          <Check className="w-3.5 h-3.5" />
          <span>{deciding === 'allow' ? '允许中…' : '允许'}</span>
        </button>

        <button
          type="button"
          onClick={() => handleDecision('always')}
          disabled={loading || Boolean(deciding)}
          className="flex items-center gap-1.5 px-3.5 py-1.5 bg-white hover:bg-zinc-50 text-zinc-700 border border-zinc-200/90 rounded-xl text-xs font-medium transition-colors shadow-2xs cursor-pointer disabled:opacity-50"
        >
          <ShieldCheck className="w-3.5 h-3.5 text-zinc-500" />
          <span>{deciding === 'always' ? '设置中…' : '此 Bot 始终允许'}</span>
        </button>

        <button
          type="button"
          onClick={() => handleDecision('deny')}
          disabled={loading || Boolean(deciding)}
          className="flex items-center gap-1.5 px-3.5 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-600 border border-rose-200/80 rounded-xl text-xs font-medium transition-colors cursor-pointer disabled:opacity-50"
        >
          <X className="w-3.5 h-3.5" />
          <span>{deciding === 'deny' ? '拒绝中…' : '拒绝'}</span>
        </button>
      </div>
    </div>
  );
};

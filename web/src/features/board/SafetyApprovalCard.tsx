import React from 'react';
import { ApprovalRequest } from '../../types';
import { ShieldAlert, Check, X, ShieldCheck, ChevronRight } from 'lucide-react';
import { useI18n, type MessageKey } from '../../lib/i18n';
import { FileApprovalPreview, parseFileApprovalArgs } from './FileApprovalPreview';

/**
 * Approval rows written before plugin-provided source labels only stored `source: 'feishu'`
 * (no `sourceLabel`); map known legacy source ids to their localized display label.
 */
const LEGACY_SOURCE_LABEL_KEYS: Readonly<Record<string, MessageKey>> = {
  feishu: 'ws.approval.legacySourceFeishu',
};

interface SafetyApprovalCardProps {
  approval: ApprovalRequest;
  /** 申请方 Bot 的显示名；找不到这只 Bot 时才退回 `approval.botId`。 */
  botName?: string;
  onDecide?: (id: string, decision: 'allow' | 'deny' | 'always') => Promise<void>;
  loading?: boolean;
}

export const SafetyApprovalCard: React.FC<SafetyApprovalCardProps> = ({
  approval,
  botName,
  onDecide,
  loading = false,
}) => {
  const { t } = useI18n();
  const [deciding, setDeciding] = React.useState<string | null>(null);
  const [decisionError, setDecisionError] = React.useState('');

  const canDecide = typeof onDecide === 'function';
  const handleDecision = async (decision: 'allow' | 'deny' | 'always') => {
    if (!onDecide) return;
    setDeciding(decision);
    setDecisionError('');
    try {
      await onDecide(approval.id, decision);
    } catch (err) {
      setDecisionError(err instanceof Error ? err.message : String(err));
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

  const evalScript =
    approval.tool === 'browser_eval' && typeof approval.args?.script === 'string' ? approval.args.script : null;

  const fileView = React.useMemo(
    () => parseFileApprovalArgs(approval.tool, approval.args),
    [approval.tool, approval.args],
  );
  const hasFileExtras = fileView !== null && Object.keys(fileView.extraArgs).length > 0;

  // 参数详情不再重复整段脚本或已结构化展示的文件内容；若有额外未知参数，默认展开确保不隐藏任何影响审批判断的字段。
  // 只折叠不省略挡不住撑爆——折叠的 <details> 内容仍在 DOM 里，整页高度照样被长脚本拉爆。
  const paramsDetailArgs =
    fileView !== null
      ? fileView.extraArgs
      : evalScript !== null && approval.args && typeof approval.args === 'object'
        ? Object.fromEntries(Object.entries(approval.args).filter(([key]) => key !== 'script'))
        : approval.args;
  const showParamsDetail = fileView === null || hasFileExtras;

  const sourceBadge =
    approval.source?.kind === 'subagent'
      ? `${t('ws.approval.srcSubagent')}${approval.source.title ? ` · ${approval.source.title}` : ''}`
      : approval.source?.kind === 'assignment'
      ? `${t('ws.approval.srcTask')}${approval.source.title ? ` · ${approval.source.title}` : ''}`
      : approval.source?.kind === 'routine'
      ? `${t('ws.approval.srcRoutine')}${approval.source.title ? ` · ${approval.source.title}` : ''}`
      : approval.source?.kind === 'swarm'
      ? `${t('ws.approval.srcSwarm')}${approval.source.title ? ` · ${approval.source.title}` : ''}`
      : null;
  const requester =
    approval.requestedBy &&
    typeof approval.requestedBy.source === 'string' &&
    approval.requestedBy.source.trim() !== '' &&
    approval.requestedBy.source.trim() !== 'web' &&
    (approval.requestedBy.role === 'owner' ||
      approval.requestedBy.role === 'member' ||
      approval.requestedBy.role === 'external')
      ? approval.requestedBy
      : null;

  const requesterText = (() => {
    if (!requester) return null;
    const rawSource = requester.source.trim();
    const legacyKey = LEGACY_SOURCE_LABEL_KEYS[rawSource];
    const sourceLabel = requester.sourceLabel?.trim() || (legacyKey ? t(legacyKey) : rawSource);
    if (requester.role === 'owner') {
      return t('ws.approval.fromOwnerSource', { source: sourceLabel });
    }
    if (requester.role === 'external') {
      return t('ws.approval.fromExternalSource', { source: sourceLabel, name: requester.name });
    }
    return t('ws.approval.fromMemberSource', { source: sourceLabel, name: requester.name });
  })();

  return (
    <div className="bg-[var(--bg-elevated)] border border-[var(--border-subtle)] border-l-[3px] border-l-amber-500 rounded-[var(--radius-lg)] p-3.5 sm:p-4 shadow-xs space-y-3 my-2.5 sm:my-3 animate-dialog-in transition-[border-color,box-shadow] duration-200">
      {/* 头部标题与状态胶囊 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 sm:gap-2 text-[var(--text-primary)] font-semibold text-xs sm:text-[13.5px] min-w-0">
          <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 flex-shrink-0" />
          <span className="truncate">
            <strong className="font-semibold text-[var(--text-primary)]">{botName || approval.botId}</strong> {t('ws.approval.requestExec')}{' '}
            <code className="text-[11px] sm:text-xs bg-amber-500/12 text-amber-800 dark:text-amber-300 px-1.5 py-0.5 rounded-[var(--radius-xs)] font-mono">
              {approval.tool}
            </code>
          </span>
        </div>

        <div className="flex items-center gap-1.5 flex-shrink-0">
          {sourceBadge && (
            <span
              className="text-[10.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)] px-2 py-0.5 rounded-full border border-[var(--border-subtle)] max-w-[160px] truncate"
              title={sourceBadge}
            >
              {sourceBadge}
            </span>
          )}
          <span className="text-[10.5px] sm:text-[11px] font-medium bg-amber-500/12 text-amber-800 dark:text-amber-300 px-2 py-0.5 rounded-full border border-amber-500/25">
            {t('ws.approval.pending')}
          </span>
        </div>
      </div>

      {requesterText && (
        <div className="text-[11px] text-[var(--text-muted)] leading-relaxed">
          {requesterText}
        </div>
      )}

      {/* 命令描述或原因 */}
      <div className="text-xs text-[var(--text-secondary)] leading-relaxed">
        {command ? (
          <div className="space-y-1">
            <div>
              <span className="text-[var(--text-muted)] font-normal">{t('ws.approval.cmdLabel')}</span>
              <span className="font-mono text-[var(--text-primary)] break-all select-all font-medium text-[11.5px]">
                {command}
              </span>
            </div>
            {approval.reason && (
              <div className="text-[11px] text-[var(--text-muted)]">{approval.reason}</div>
            )}
          </div>
        ) : (
          <div className="space-y-1">
            <span className="text-[var(--text-muted)] font-normal">{t('ws.approval.permLabel')}</span>
            <span className="font-medium text-[var(--text-primary)]">{approval.capability || approval.reason || t('ws.approval.dangerous')}</span>
          </div>
        )}
      </div>

      {/* 文件写入/编辑：显示文件路径（远程带机器名）与写入内容/改动对比，不整段 JSON.stringify */}
      {fileView !== null && <FileApprovalPreview view={fileView} />}

      {/* 页面内执行脚本：脚本完整展示且限高滚动，不截断——没有长度上限，看不完就在框里滚 */}
      {evalScript !== null && (
        <div className="space-y-1">
          <div className="text-[11px] text-[var(--text-muted)]">{t('ws.approval.scriptLabel')}</div>
          <pre className="max-h-[40vh] overflow-auto whitespace-pre-wrap break-all rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[11.5px] font-mono text-[var(--text-primary)] leading-normal select-text">
            {evalScript}
          </pre>
        </div>
      )}

      {/* 详细参数：已有命令展示时默认折叠；browser_eval 脚本已单独展示、详情里也不重复脚本，默认折叠；
          文件操作无额外参数时不再重复整段 JSON，有额外参数时默认展开以免隐藏影响审批判断的字段；
          其余非命令类工具目标路径/URL全在 args 里，默认展开供核查 */}
      {showParamsDetail && (
        <details
          open={hasFileExtras || (!command && evalScript === null)}
          className="group rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
        >
          <summary className="cursor-pointer select-none list-none flex items-center gap-1.5 px-3 py-2 text-[11.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] marker:content-none [&::-webkit-details-marker]:hidden">
            <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] transition-transform group-open:rotate-90 shrink-0" aria-hidden="true" />
            <span>{t('ws.approval.paramsDetail')}</span>
          </summary>
          <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-code,#191816)] text-[var(--text-code,#e7e5e4)] px-3 pb-3 overflow-x-auto text-[11.5px] font-mono select-text">
            <pre className="max-h-[40vh] overflow-auto whitespace-pre-wrap break-all leading-normal pt-2">
              {JSON.stringify(paramsDetailArgs, null, 2)}
            </pre>
          </div>
        </details>
      )}

      {/* 底部审批操作按钮群 */}
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        <button
          type="button"
          onClick={() => handleDecision('allow')}
          disabled={!canDecide || loading || Boolean(deciding)}
          className="flex items-center gap-1.5 px-3.5 py-1.5 bg-[var(--accent-brand-fill,var(--accent-brand))] hover:brightness-95 active:brightness-90 text-[var(--accent-brand-fg)] rounded-[var(--radius-sm)] text-xs font-medium transition-[filter] shadow-xs cursor-pointer disabled:opacity-50"
        >
          <Check className="w-3.5 h-3.5" />
          <span>{deciding === 'allow' ? t('ws.approval.allowing') : t('ws.approval.allow')}</span>
        </button>

        <button
          type="button"
          onClick={() => handleDecision('always')}
          disabled={!canDecide || loading || Boolean(deciding)}
          className="flex items-center gap-1.5 px-3.5 py-1.5 bg-[var(--bg-surface-2)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] border border-[var(--border-subtle)] rounded-[var(--radius-sm)] text-xs font-medium transition-colors shadow-xs cursor-pointer disabled:opacity-50"
        >
          <ShieldCheck className="w-3.5 h-3.5 text-[var(--text-muted)]" />
          <span>{deciding === 'always' ? t('ws.approval.setting') : t('ws.approval.alwaysAllow')}</span>
        </button>

        <button
          type="button"
          onClick={() => handleDecision('deny')}
          disabled={!canDecide || loading || Boolean(deciding)}
          className="flex items-center gap-1.5 px-3.5 py-1.5 bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 border border-rose-500/25 rounded-[var(--radius-sm)] text-xs font-medium transition-colors cursor-pointer disabled:opacity-50"
        >
          <X className="w-3.5 h-3.5" />
          <span>{deciding === 'deny' ? t('ws.approval.denying') : t('ws.approval.deny')}</span>
        </button>
      </div>
      {decisionError && (
        <p className="mt-1.5 text-[11px] text-rose-600 dark:text-rose-400 break-words">{decisionError}</p>
      )}
    </div>
  );
};

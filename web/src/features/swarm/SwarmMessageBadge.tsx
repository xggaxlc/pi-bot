import React from 'react';
import { CheckCircle2, RotateCcw } from 'lucide-react';
import type { SwarmMessageView } from '../../types';
import type { MessageKey } from '../../lib/i18n';

export type SwarmTranslate = (key: MessageKey, params?: Record<string, string | number>) => string;

export function swarmMsgKindLabel(kind: string, t: SwarmTranslate): string {
  switch (kind) {
    case 'brief':
    case 'update':
    case 'question':
    case 'handoff':
    case 'verdict':
    case 'user_note':
    case 'system':
    case 'model_switch':
      return t(`swarm.msgKind.${kind}`);
    default:
      return kind;
  }
}

export function swarmVerdictLabel(msg: Pick<SwarmMessageView, 'kind' | 'verdict'>, t: SwarmTranslate): string {
  if (msg.kind === 'verdict' && msg.verdict === 'pass') return t('swarm.verdict.pass');
  if (msg.kind === 'verdict' && msg.verdict === 'fail') return t('swarm.verdict.fail');
  return swarmMsgKindLabel(msg.kind, t);
}

export const SwarmMessageBadge: React.FC<{
  msg: Pick<SwarmMessageView, 'kind' | 'verdict'>;
  isAutoFallback?: boolean;
  t: SwarmTranslate;
  compact?: boolean;
}> = ({ msg, isAutoFallback = false, t, compact = false }) => {
  const textSize = compact ? 'text-[11px] leading-none' : 'text-[10px]';
  if (!isAutoFallback && msg.kind === 'verdict' && msg.verdict === 'pass') {
    return (
      <span
        data-testid="swarm-msg-verdict-pass"
        className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 font-medium whitespace-nowrap shrink-0 ${textSize}`}
      >
        <CheckCircle2 className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
        <span>{t('swarm.verdict.pass')}</span>
      </span>
    );
  }
  if (!isAutoFallback && msg.kind === 'verdict' && msg.verdict === 'fail') {
    return (
      <span
        data-testid="swarm-msg-verdict-fail"
        className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-orange-500/15 text-orange-700 dark:text-orange-300 border border-orange-500/30 font-medium whitespace-nowrap shrink-0 ${textSize}`}
      >
        <RotateCcw className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
        <span>{t('swarm.verdict.fail')}</span>
      </span>
    );
  }
  return (
    <span className={`px-1.5 py-0.5 rounded bg-[var(--bg-hover)] text-[var(--text-secondary)] whitespace-nowrap shrink-0 ${textSize}`}>
      {isAutoFallback ? t('swarm.board.autoSummary') : swarmMsgKindLabel(msg.kind, t)}
    </span>
  );
};

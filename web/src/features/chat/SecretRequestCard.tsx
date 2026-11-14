import React, { useState } from 'react';
import { Ban, Check, Eye, EyeOff, KeyRound, Lock } from 'lucide-react';
import { submitSecretRequest } from '../../lib/api';
import type { SecretRequestView } from '../../types';

export interface SecretRequestCardProps {
  request: SecretRequestView;
  showId?: boolean;
  onResolved?: (resolved: SecretRequestView) => void;
}

function formatClock(at?: number): string {
  if (!at || at <= 0) return '';
  const date = new Date(at);
  return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`;
}

export const SecretRequestCard: React.FC<SecretRequestCardProps> = ({
  request,
  showId = false,
  onResolved,
}) => {
  const [value, setValue] = useState('');
  const [visible, setVisible] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [localResolved, setLocalResolved] = useState<SecretRequestView | null>(null);

  const effective = request.status !== 'pending' ? request : localResolved ?? request;

  if (effective.status === 'provided') {
    const time = formatClock(effective.resolvedAt);
    return (
      <div
        className="my-1.5 pl-11 flex justify-start max-w-full min-w-0"
        data-secret-request-card=""
        data-secret-request-status="provided"
      >
        <div className="min-w-0">
          <p className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
            <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>
              已安全保存凭据 <code className="font-mono text-[11px]">{effective.keyName}</code>
              {effective.label ? `（${effective.label}）` : ''}
              {time ? ` · ${time}` : ''}
            </span>
            {showId ? <span className="text-[var(--text-muted)] font-mono">#{effective.id}</span> : null}
          </p>
        </div>
      </div>
    );
  }

  if (effective.status === 'declined') {
    const time = formatClock(effective.resolvedAt);
    return (
      <div
        className="my-1.5 pl-11 flex justify-start max-w-full min-w-0"
        data-secret-request-card=""
        data-secret-request-status="declined"
      >
        <div className="min-w-0">
          <p className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
            <Ban className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            <span>
              已拒绝提供凭据 <code className="font-mono text-[11px]">{effective.keyName}</code>
              {time ? ` · ${time}` : ''}
            </span>
            {showId ? <span className="text-[var(--text-muted)] font-mono">#{effective.id}</span> : null}
          </p>
        </div>
      </div>
    );
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pending || !value.trim()) return;
    const secretPayload = value;
    setPending(true);
    setError('');
    try {
      const res = await submitSecretRequest(effective.id, { value: secretPayload });
      setValue('');
      setVisible(false);
      setLocalResolved(res.request);
      onResolved?.(res.request);
    } catch (err) {
      setValue('');
      setVisible(false);
      const conflictReq = (err as { request?: SecretRequestView } | null)?.request;
      if (conflictReq && (conflictReq.status === 'provided' || conflictReq.status === 'declined')) {
        setLocalResolved(conflictReq);
        onResolved?.(conflictReq);
        return;
      }
      setError(err instanceof Error ? err.message : '提交失败，请重试');
    } finally {
      setPending(false);
    }
  };

  const handleDecline = async () => {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      const res = await submitSecretRequest(effective.id, { decline: true });
      setValue('');
      setVisible(false);
      setLocalResolved(res.request);
      onResolved?.(res.request);
    } catch (err) {
      setValue('');
      setVisible(false);
      const conflictReq = (err as { request?: SecretRequestView } | null)?.request;
      if (conflictReq && (conflictReq.status === 'provided' || conflictReq.status === 'declined')) {
        setLocalResolved(conflictReq);
        onResolved?.(conflictReq);
        return;
      }
      setError(err instanceof Error ? err.message : '操作失败，请重试');
    } finally {
      setPending(false);
    }
  };

  return (
    <div
      className="my-1.5 pl-11 flex justify-start max-w-full min-w-0"
      data-secret-request-card=""
      data-secret-request-status="pending"
    >
      <div className="border border-[var(--border-subtle)] border-l-[3px] border-l-indigo-500 bg-[var(--bg-elevated)] shadow-2xs overflow-hidden max-w-xl max-w-full min-w-0 rounded-2xl w-full">
        <form onSubmit={handleSubmit} className="p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-indigo-700 dark:text-indigo-300">
              <KeyRound className="w-3.5 h-3.5 shrink-0" />
              <span>安全凭据输入</span>
              {showId ? <span className="text-[var(--text-muted)] font-mono">#{effective.id}</span> : null}
            </div>
            <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
              <Lock className="w-2.5 h-2.5 text-[var(--text-muted)]" />
              {effective.keyName}
            </span>
          </div>

          <div className="space-y-1">
            {effective.label ? (
              <div className="text-[12.5px] font-medium text-[var(--text-primary)] break-words">
                {effective.label}
              </div>
            ) : null}
            {effective.reason ? (
              <p className="text-xs text-[var(--text-secondary)] whitespace-pre-wrap break-words leading-relaxed">
                {effective.reason}
              </p>
            ) : null}
          </div>

          <div className="relative flex items-center">
            <input
              type={visible ? 'text' : 'password'}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              disabled={pending}
              autoComplete="new-password"
              spellCheck={false}
              placeholder={`输入 ${effective.keyName}（提交后仅存于本机隔离凭据库，模型不可见原文）`}
              aria-label={`输入凭据 ${effective.keyName}`}
              className="w-full px-3 py-1.5 pr-9 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)]"
            />
            <button
              type="button"
              onClick={() => setVisible((prev) => !prev)}
              disabled={pending}
              aria-label={visible ? '隐藏凭据' : '显示凭据'}
              className="absolute right-2 p-1 rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              {visible ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            </button>
          </div>

          {error ? (
            <p className="text-[11px] text-rose-600 dark:text-rose-400 break-words" role="alert">
              {error}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <span className="text-[10.5px] text-[var(--text-muted)]">
              仅用于本地 bash 执行环境变量，提交后自动清空输入
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleDecline}
                disabled={pending}
                className="px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 transition-colors cursor-pointer"
              >
                拒绝
              </button>
              <button
                type="submit"
                disabled={pending || !value.trim()}
                className="px-3 py-1 rounded-lg bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 disabled:opacity-50 transition-opacity cursor-pointer"
              >
                {pending ? '提交中…' : '安全提交'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};

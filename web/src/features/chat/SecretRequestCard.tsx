import React, { useState } from 'react';
import { Ban, Check, KeyRound, Lock } from 'lucide-react';
import { SecretInput } from '../../components/SecretInput';
import { Button } from '../../ui/Button';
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
        className="my-2 pl-11 flex justify-start max-w-full min-w-0"
        data-secret-request-card=""
        data-secret-request-status="provided"
      >
        <div className="min-w-0 max-w-xl border-l-2 border-emerald-500/45 pl-3 py-0.5">
          <p className="inline-flex items-start gap-1.5 text-[12px] leading-snug text-[var(--text-secondary)] max-w-full min-w-0">
            <Check className="w-3.5 h-3.5 mt-0.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              已安全保存凭据{' '}
              <code className="rounded-xs bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[11.5px] text-[var(--text-primary)] break-all">
                {effective.keyName}
              </code>
              {effective.label ? `（${effective.label}）` : ''}
              {time ? <span className="text-[var(--text-muted)]">{` · ${time}`}</span> : null}
              {showId ? <span className="ml-1.5 text-[var(--text-muted)] font-mono text-[11px]">#{effective.id}</span> : null}
            </span>
          </p>
        </div>
      </div>
    );
  }

  if (effective.status === 'declined') {
    const time = formatClock(effective.resolvedAt);
    return (
      <div
        className="my-2 pl-11 flex justify-start max-w-full min-w-0"
        data-secret-request-card=""
        data-secret-request-status="declined"
      >
        <div className="min-w-0 max-w-xl border-l-2 border-[var(--border-strong)] pl-3 py-0.5">
          <p className="inline-flex items-start gap-1.5 text-[12px] leading-snug text-[var(--text-secondary)] max-w-full min-w-0">
            <Ban className="w-3.5 h-3.5 mt-0.5 text-[var(--text-muted)] shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              已拒绝提供凭据{' '}
              <code className="rounded-xs bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[11.5px] text-[var(--text-primary)] break-all">
                {effective.keyName}
              </code>
              {time ? <span className="text-[var(--text-muted)]">{` · ${time}`}</span> : null}
              {showId ? <span className="ml-1.5 text-[var(--text-muted)] font-mono text-[11px]">#{effective.id}</span> : null}
            </span>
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
      className="my-3 pl-11 flex justify-start max-w-full min-w-0"
      data-secret-request-card=""
      data-secret-request-status="pending"
    >
      <div className="w-full max-w-xl min-w-0 overflow-hidden rounded-[var(--radius-lg)] border border-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)] bg-[var(--bg-elevated)] shadow-md ring-1 ring-[color-mix(in_srgb,var(--accent-brand)_14%,transparent)]">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-[color-mix(in_srgb,var(--accent-brand)_18%,transparent)] bg-[var(--accent-brand-soft)]">
          <div className="flex items-center gap-2 min-w-0">
            <span className="inline-flex h-5 w-5 items-center justify-center rounded-xs bg-[var(--accent-brand-soft)] text-[var(--accent-brand-fill,var(--accent-brand))] shrink-0">
              <KeyRound className="w-3.5 h-3.5" />
            </span>
            <span className="text-[12px] font-semibold tracking-tight text-[var(--text-primary)]">
              安全凭据输入
            </span>
            {showId ? (
              <span className="text-[11px] text-[var(--text-secondary)] font-mono truncate">#{effective.id}</span>
            ) : null}
          </div>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--accent-brand-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent-brand-fill,var(--accent-brand))] shrink-0">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-brand)] animate-pulse" aria-hidden="true" />
            <span>待输入</span>
          </span>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-3.5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              {effective.label ? (
                <>
                  <h4 className="min-w-0 max-w-full text-[15px] font-semibold leading-[1.45] tracking-[-0.01em] text-[var(--text-primary)] [overflow-wrap:anywhere]">
                    {effective.label}
                  </h4>
                  <code className="inline-flex items-start gap-1 max-w-full min-w-0 rounded-xs border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[11.5px] font-medium text-[var(--text-secondary)] break-all">
                    <Lock className="w-3 h-3 mt-0.5 text-[var(--text-muted)] shrink-0" />
                    <span className="min-w-0 break-all">{effective.keyName}</span>
                  </code>
                </>
              ) : (
                <h4 className="inline-flex items-start gap-1.5 max-w-full min-w-0 font-mono text-[15px] font-semibold leading-[1.45] text-[var(--text-primary)] break-all">
                  <Lock className="w-3.5 h-3.5 mt-1 text-[var(--accent-brand)] shrink-0" />
                  <span className="min-w-0 break-all">{effective.keyName}</span>
                </h4>
              )}
            </div>
            {effective.reason ? (
              <p className="mt-1.5 text-[13px] text-[var(--text-secondary)] whitespace-pre-wrap [overflow-wrap:anywhere] leading-[1.6]">
                {effective.reason}
              </p>
            ) : null}
          </div>

          <div className="space-y-2">
            <SecretInput
              value={value}
              onChange={setValue}
              disabled={pending}
              placeholder={`输入 ${effective.keyName} 的值…`}
              ariaLabel={`输入凭据 ${effective.keyName}`}
              toggleLabel="凭据"
              revealed={visible}
              onRevealedChange={setVisible}
              className="w-full h-10 px-3.5 pr-10 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] !font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] outline-none transition-all focus-visible:border-[var(--accent-brand)] focus-visible:ring-2 focus-visible:ring-primary/25"
              toggleClassName="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed"
            />
            <p className="flex items-start gap-1.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
              <Lock className="w-3 h-3 mt-0.5 text-[var(--accent-brand)] shrink-0" />
              <span>提交后仅存于本机隔离凭据库，模型不可见原文，仅用于本地 bash 执行并自动清空输入</span>
            </p>
          </div>

          {error ? (
            <p className="text-[12px] text-rose-600 dark:text-rose-400 [overflow-wrap:anywhere]" role="alert">
              {error}
            </p>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-3 border-t border-[var(--border-subtle)]">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleDecline}
              disabled={pending}
              className="text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              拒绝
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={pending || !value.trim()}
            >
              {pending ? '提交中…' : '安全提交'}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
};

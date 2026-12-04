import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  Check,
  ExternalLink,
  KeyRound,
  Loader2,
  X,
} from 'lucide-react';
import {
  cancelMcpOAuth,
  completeMcpOAuth,
  getMcpOAuthAttempt,
  startMcpOAuth,
} from '../../lib/api';
import { resolveSafeHttpUrl } from '../../lib/safeUrl';
import { usePresence } from '../../lib/usePresence';
import type { McpServerStatus } from '../../types';

interface McpOAuthModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  server: McpServerStatus | null;
  onAuthorized: () => void | Promise<void>;
}

type OAuthPhase = 'starting' | 'pending' | 'completing' | 'authorized' | 'error';

export function safeMcpAuthorizationUrl(rawUrl: string | undefined): string | null {
  return resolveSafeHttpUrl(rawUrl, { allowCredentials: false }) ?? null;
}

export const McpOAuthAuthorizationAction: React.FC<{ authorizationUrl?: string }> = ({
  authorizationUrl,
}) => {
  const safeUrl = safeMcpAuthorizationUrl(authorizationUrl);
  if (safeUrl) {
    return (
      <a
        href={safeUrl}
        target="_blank"
        rel="noopener noreferrer"
        referrerPolicy="no-referrer"
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] font-medium text-xs hover:opacity-90 transition-opacity"
      >
        <ExternalLink className="w-3.5 h-3.5" />
        <span>打开授权页面</span>
      </a>
    );
  }
  return (
    <p role="alert" className="text-[11px] text-rose-600 dark:text-rose-400">
      未检测到有效的授权链接，请取消后重试。
    </p>
  );
};

export const McpOAuthModal: React.FC<McpOAuthModalProps> = ({
  open,
  onOpenChange,
  server,
  onAuthorized,
}) => {
  const [phase, setPhase] = useState<OAuthPhase>('starting');
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const [authorizationUrl, setAuthorizationUrl] = useState<string>('');
  const [redirectUrlHint, setRedirectUrlHint] = useState<string>('');
  const [pastedRedirectUrl, setPastedRedirectUrl] = useState('');
  const [error, setError] = useState<string | null>(null);

  const activeAttemptRef = useRef<{ serverName: string; attemptId: string } | null>(null);
  const onAuthorizedRef = useRef(onAuthorized);
  onAuthorizedRef.current = onAuthorized;
  const serverName = server?.name ?? '';

  const finishSuccess = useCallback(async () => {
    activeAttemptRef.current = null;
    setPhase('authorized');
    await onAuthorizedRef.current();
  }, []);

  useEffect(() => {
    if (!open || !serverName) return;
    let cancelled = false;
    setPhase('starting');
    setAttemptId(null);
    setAuthorizationUrl('');
    setRedirectUrlHint('');
    setPastedRedirectUrl('');
    setError(null);
    activeAttemptRef.current = null;

    void (async () => {
      try {
        const res = await startMcpOAuth(serverName);
        if (cancelled) {
          if (res.status === 'pending') {
            void cancelMcpOAuth(serverName, res.attemptId).catch(() => {});
          }
          return;
        }
        if (res.status === 'authorized') {
          await finishSuccess();
          return;
        }
        activeAttemptRef.current = { serverName, attemptId: res.attemptId };
        setAttemptId(res.attemptId);
        setAuthorizationUrl(res.authorizationUrl);
        setRedirectUrlHint(res.redirectUrl);
        setPhase('pending');
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : '发起 OAuth 授权失败');
        setPhase('error');
      }
    })();

    return () => {
      cancelled = true;
      const pending = activeAttemptRef.current;
      if (pending) {
        activeAttemptRef.current = null;
        void cancelMcpOAuth(pending.serverName, pending.attemptId).catch(() => {});
      }
    };
  }, [open, serverName, finishSuccess]);

  useEffect(() => {
    if (!open || phase !== 'pending' || !serverName || !attemptId) return;
    let stopped = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const scheduleNext = () => {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void pollOnce();
      }, 1500);
    };

    const pollOnce = async () => {
      if (stopped || inFlight) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return;
      }
      inFlight = true;
      try {
        const view = await getMcpOAuthAttempt(serverName, attemptId);
        if (stopped) return;
        if (view.status === 'authorized') {
          await finishSuccess();
          return;
        }
        if (view.status === 'error' || view.status === 'cancelled') {
          activeAttemptRef.current = null;
          setError(view.error || '授权已取消或失败');
          setPhase('error');
          return;
        }
      } catch (err) {
        if (stopped) return;
        const status = (err as { status?: number } | null)?.status;
        if (status === 404 || status === 400) {
          activeAttemptRef.current = null;
          setError(err instanceof Error ? err.message : 'OAuth 授权会话已失效');
          setPhase('error');
          return;
        }
      } finally {
        inFlight = false;
      }
      scheduleNext();
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (timer) clearTimeout(timer);
        void pollOnce();
      }
    };

    scheduleNext();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [open, phase, serverName, attemptId, finishSuccess]);

  const handleManualComplete = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!server || !attemptId || !pastedRedirectUrl.trim()) return;
    setPhase('completing');
    setError(null);
    try {
      const res = await completeMcpOAuth(server.name, {
        attemptId,
        redirectUrl: pastedRedirectUrl.trim(),
      });
      if (res.status === 'authorized') {
        await finishSuccess();
      } else {
        setError(res.error || '完成授权失败');
        setPhase('pending');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '完成授权失败');
      setPhase('pending');
    }
  };

  const { present, visible } = usePresence(open, 150);

  if (!present) return null;

  return (
    <Dialog.Root open={visible} onOpenChange={onOpenChange}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          forceMount
          className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        <Dialog.Content
          forceMount
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[calc(100vw-2rem)] sm:w-full max-w-md bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] shadow-[var(--shadow-lg)] border border-[var(--border-subtle)] z-50 flex flex-col max-h-[85vh] overflow-hidden outline-none data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none"
        >
          <div className="p-4 border-b border-[var(--border-subtle)] flex items-center justify-between shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] flex items-center justify-center shrink-0">
                <KeyRound className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)] truncate">
                  MCP OAuth 授权 · {server?.name ?? ''}
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-[var(--text-muted)] mt-0.5 truncate">
                  授权后令牌存入隔离凭据区并在过期前自动刷新
                </Dialog.Description>
              </div>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                className="rounded-full p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                aria-label="关闭"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <div className="p-4 space-y-3.5 text-xs overflow-y-auto overscroll-contain">
            {error && (
              <div
                role="alert"
                className="p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-[var(--radius-md)] flex items-start gap-2 text-red-700 dark:text-red-300"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-500" />
                <span className="text-[11px] leading-relaxed break-all">{error}</span>
              </div>
            )}

            {phase === 'starting' && (
              <div className="py-6 flex flex-col items-center justify-center gap-2 text-[var(--text-muted)]">
                <Loader2 className="w-5 h-5 animate-spin" />
                <span>正在准备 OAuth 授权链接…</span>
              </div>
            )}

            {phase === 'authorized' && (
              <div className="py-4 px-3 rounded-[var(--radius-md)] bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200 flex items-center gap-2.5">
                <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span>OAuth 授权已完成，MCP 服务连接已同步刷新。</span>
              </div>
            )}

            {(phase === 'pending' || phase === 'completing') && (
              <div className="space-y-3">
                <div className="p-3 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] space-y-2">
                  <p className="text-[11.5px] text-[var(--text-secondary)] leading-relaxed">
                    1. 点击下方按钮在新标签页完成登录授权；授权完成后页面会自动检测并连接服务。
                  </p>
                  <McpOAuthAuthorizationAction authorizationUrl={authorizationUrl} />
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)] pt-1">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    <span>等待浏览器回调中…</span>
                  </div>
                </div>

                <form onSubmit={handleManualComplete} className="space-y-2 pt-1 border-t border-[var(--border-subtle)]">
                  <label className="block text-[11px] font-medium text-[var(--text-secondary)]">
                    2. 远程访问无法自动跳转本机回调时，可粘贴授权后浏览器地址栏的完整回调 URL：
                  </label>
                  {redirectUrlHint && (
                    <p className="text-[10.5px] text-[var(--text-muted)] font-mono break-all">
                      预期回调前缀: {redirectUrlHint}
                    </p>
                  )}
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={pastedRedirectUrl}
                      onChange={(e) => setPastedRedirectUrl(e.target.value)}
                      placeholder="http://127.0.0.1:.../callback?code=...&state=..."
                      className="flex-1 h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)]"
                    />
                    <button
                      type="submit"
                      disabled={phase === 'completing' || !pastedRedirectUrl.trim()}
                      className="px-3 h-8 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 font-medium whitespace-nowrap cursor-pointer"
                    >
                      {phase === 'completing' ? '提交中…' : '完成授权'}
                    </button>
                  </div>
                </form>
              </div>
            )}
          </div>

          <div className="p-3 border-t border-[var(--border-subtle)] flex items-center justify-end bg-[var(--bg-surface-2)] shrink-0">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="px-3.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] rounded-[var(--radius-sm)] transition-colors cursor-pointer"
            >
              {phase === 'authorized' ? '完成' : '关闭'}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

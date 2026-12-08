import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  Check,
  ExternalLink,
  KeyRound,
  Loader2,
  Terminal,
  X,
} from 'lucide-react';
import { SecretInput } from '../../components/SecretInput';
import {
  cancelAcpAuth,
  getAcpAuthAttempt,
  startAcpAuth,
  submitAcpAuthCode,
  testAcpAgent,
} from '../../lib/api';
import { usePresence } from '../../lib/usePresence';
import type {
  AcpAgentStatus,
  AcpAuthAttemptView,
  AcpAuthMethodView,
} from '../../types';

export function safeAcpAuthUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export interface AcpAuthModalViewProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agentName: string;
  methods: AcpAuthMethodView[];
  loadingMethods: boolean;
  attempt: AcpAuthAttemptView | null;
  selectedMethodId: string | null;
  code: string;
  submittingCode: boolean;
  error: string | null;
  onSelectMethod: (methodId: string) => void;
  onCodeChange: (value: string) => void;
  onSubmitCode: (e: React.FormEvent) => void;
  onRetry: () => void;
  onClose: () => void;
}

function authMethodRank(method: AcpAuthMethodView): number {
  if (method.id === 'terminal-login' || method.type === 'terminal') return 0;
  if (method.id === 'oauth-personal') return 1;
  if (method.id === 'oauth-business') return 2;
  if (method.id === 'internal') return 10;
  if (method.id === 'external') return 11;
  if (method.id === 'iOA') return 12;
  if (method.id === 'selfhosted') return 13;
  return 20;
}

export function sortAcpAuthMethods(
  methods: readonly AcpAuthMethodView[],
): AcpAuthMethodView[] {
  return methods
    .map((method, index) => ({ method, index }))
    .sort((a, b) => authMethodRank(a.method) - authMethodRank(b.method) || a.index - b.index)
    .map((item) => item.method);
}

function methodLabel(method: AcpAuthMethodView): string {
  if (method.id === 'terminal-login' || method.type === 'terminal') {
    return '网页授权码登录（当前浏览器 / 远程 / 手机通用）';
  }
  if (method.id === 'oauth-personal') {
    return '服务端本机浏览器登录（仅 pi-bot 运行在当前电脑时可用）';
  }
  if (method.id === 'oauth-business') return 'Gemini Enterprise 企业账号登录';
  if (method.id === 'gemini-api-key') return '使用 GEMINI_API_KEY 环境变量';
  if (
    method.id === 'api-key' ||
    method.id === 'codex-api-key' ||
    method.id === 'openai-api-key'
  ) {
    return '使用 API Key 认证（或沿用本机自定义服务商）';
  }
  if (method.id === 'chat-gpt' || method.id === 'chatgpt') {
    return 'ChatGPT 订阅账号登录';
  }
  if (method.id === 'internal' && /wechat/i.test(method.name)) {
    return '微信登录（CodeBuddy 中国版）';
  }
  if (method.id === 'external' && /google|github/i.test(method.name)) {
    return 'Google / GitHub 登录（CodeBuddy 国际版）';
  }
  if (method.id === 'iOA') {
    return '腾讯 iOA 登录（CodeBuddy iOA 版）';
  }
  if (method.id === 'selfhosted') {
    return '企业私有部署域名登录（CodeBuddy）';
  }
  return method.name;
}

function methodHint(method: AcpAuthMethodView): string | undefined {
  if (method.id === 'terminal-login' || method.type === 'terminal') {
    return '在当前浏览器打开官方授权页并粘贴授权码完成登录，不会拉起远程服务器浏览器。';
  }
  if (method.id === 'oauth-personal') {
    return '会在部署 pi-bot 的机器上打开浏览器窗口；远程访问请改选上方「网页授权码登录」。';
  }
  if (
    method.id === 'api-key' ||
    method.id === 'codex-api-key' ||
    method.id === 'openai-api-key'
  ) {
    return '使用环境变量中的 API Key（如 OPENAI_API_KEY / CODEX_API_KEY）；若已在 ~/.codex/config.toml 配好其他模型服务商，可直接点「测试」使用，无需重复登录。';
  }
  if (method.id === 'chat-gpt' || method.id === 'chatgpt') {
    return '使用 ChatGPT 账号授权登录；若使用自定义模型或 API Key，无需选择此项。';
  }
  if (method.id === 'internal' && /wechat/i.test(method.name)) {
    return '点击后将生成官方微信登录链接，可直接在当前浏览器（含远程电脑/手机）打开扫码登录，无需在部署机操作；若已在本机 CLI 登录或配置了 CODEBUDDY_API_KEY，可直接点「测试」使用。';
  }
  if (method.id === 'external' && /google|github/i.test(method.name)) {
    return '点击后将生成官方授权链接，可直接在当前浏览器（含远程设备）打开完成 Google / GitHub 登录；若已在本机 CLI 登录，可直接点「测试」使用。';
  }
  if (method.id === 'iOA') {
    return '使用企业 iOA 账号完成授权登录；若已在本机 CLI 登录，可直接点「测试」使用。';
  }
  if (method.id === 'selfhosted') {
    return '使用企业自建 CodeBuddy 服务域名完成登录。';
  }
  return method.description;
}

export const AcpAuthModalView: React.FC<AcpAuthModalViewProps> = ({
  open,
  onOpenChange,
  agentName,
  methods,
  loadingMethods,
  attempt,
  code,
  submittingCode,
  error,
  onSelectMethod,
  onCodeChange,
  onSubmitCode,
  onRetry,
  onClose,
}) => {
  const safeUrl = safeAcpAuthUrl(attempt?.authorizationUrl);
  const orderedMethods = sortAcpAuthMethods(methods);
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
              账号授权 · {agentName}
            </Dialog.Title>
            <Dialog.Description className="text-[11px] text-[var(--text-muted)] mt-0.5 truncate">
              凭据仅由官方 ACP 进程自身保管，pi-bot 不存储您的账号令牌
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

        {loadingMethods && !attempt && (
          <div className="py-6 flex flex-col items-center justify-center gap-2 text-[var(--text-muted)]">
            <Loader2 className="w-5 h-5 animate-spin" />
            <span>正在探测智能体支持的登录方式…</span>
          </div>
        )}

        {!loadingMethods && !attempt && (
          <div className="space-y-2">
            <p className="text-[11.5px] text-[var(--text-secondary)]">
              {orderedMethods.some((m) => m.id === 'terminal-login' || m.type === 'terminal')
                ? '请选择授权方式（推荐优先使用第一项，在当前浏览器即可直接完成授权）：'
                : '请选择授权方式：'}
            </p>
            {orderedMethods.length === 0 ? (
              <p className="text-[11.5px] text-[var(--text-muted)]">
                未检测到可用登录方式，请先确认命令可正常启动。
              </p>
            ) : (
              <div className="space-y-2">
                {orderedMethods.map((method, idx) => {
                  const isRecommended =
                    idx === 0 && (method.id === 'terminal-login' || method.type === 'terminal');
                  const hint = methodHint(method);
                  return (
                    <button
                      key={method.id}
                      type="button"
                      onClick={() => onSelectMethod(method.id)}
                      className={`w-full text-left p-3 rounded-[var(--radius-md)] border transition-colors cursor-pointer ${
                        isRecommended
                          ? 'border-[var(--accent-brand)] bg-[color-mix(in_srgb,var(--accent-brand)_6%,transparent)] hover:bg-[color-mix(in_srgb,var(--accent-brand)_10%,transparent)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] hover:border-[var(--border-strong)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                          <span className="font-medium text-xs text-[var(--text-primary)]">
                            {methodLabel(method)}
                          </span>
                          {isRecommended && (
                            <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[color-mix(in_srgb,var(--accent-brand)_12%,transparent)] text-[var(--accent-brand)] shrink-0">
                              推荐
                            </span>
                          )}
                        </div>
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--bg-surface-2)] text-[10px] font-mono text-[var(--text-muted)] shrink-0">
                          {method.type === 'terminal' && <Terminal className="w-2.5 h-2.5" />}
                          <span>{method.id}</span>
                        </span>
                      </div>
                      {hint && (
                        <p className="text-[11px] text-[var(--text-muted)] mt-1 leading-relaxed">
                          {hint}
                        </p>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {attempt?.status === 'pending' && (
          <div className="py-6 flex flex-col items-center justify-center gap-2.5 text-center text-[var(--text-secondary)]">
            <Loader2 className="w-5 h-5 animate-spin text-[var(--accent-brand)]" />
            <span className="leading-relaxed">
              {attempt.promptMessage || '正在执行官方登录流程…'}
            </span>
            {safeUrl && (
              <a
                href={safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                referrerPolicy="no-referrer"
                className="mt-1 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] font-medium text-xs hover:opacity-90 transition-opacity"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>打开官方授权页面</span>
              </a>
            )}
            <button
              type="button"
              onClick={onRetry}
              className="mt-1 px-3 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              取消并切换其他登录方式
            </button>
          </div>
        )}

        {attempt?.status === 'waiting_code' && (
          <div className="space-y-3">
            <div className="p-3 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] space-y-2">
              <p className="text-[11.5px] text-[var(--text-secondary)] leading-relaxed">
                1. 点击下方按钮打开官方授权页面并登录您的账号：
              </p>
              {safeUrl ? (
                <a
                  href={safeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  referrerPolicy="no-referrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] font-medium text-xs hover:opacity-90 transition-opacity"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>打开官方授权页面</span>
                </a>
              ) : (
                <p role="alert" className="text-[11px] text-rose-600 dark:text-rose-400">
                  未检测到有效的 HTTPS 授权链接，请取消后重试。
                </p>
              )}
            </div>

            <form onSubmit={onSubmitCode} className="space-y-2 pt-1 border-t border-[var(--border-subtle)]">
              <label
                htmlFor="acp-auth-code"
                className="block text-[11px] font-medium text-[var(--text-secondary)]"
              >
                2. 将授权完成后页面给出的授权码（或完整跳转 URL）粘贴到下方提交：
              </label>
              <div className="flex items-center gap-2">
                <SecretInput
                  id="acp-auth-code"
                  value={code}
                  onChange={onCodeChange}
                  disabled={submittingCode}
                  placeholder="粘贴授权码…"
                  toggleLabel="授权码"
                  maxLength={4096}
                  wrapperClassName="relative flex-1 flex items-center min-w-0"
                  toggleClassName="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  className="w-full h-8 pl-2.5 pr-8 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)]"
                />
                <button
                  type="submit"
                  disabled={submittingCode || !code.trim()}
                  className="px-3 h-8 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] hover:opacity-90 disabled:opacity-50 font-medium whitespace-nowrap cursor-pointer"
                >
                  {submittingCode ? '提交中…' : '提交授权码'}
                </button>
              </div>
            </form>
          </div>
        )}

        {attempt?.status === 'authorized' && (
          <div className="py-4 px-3 rounded-[var(--radius-md)] bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200 flex items-center gap-2.5">
            <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>{attempt.promptMessage || '授权已完成，ACP 智能体已就绪。'}</span>
          </div>
        )}

        {(attempt?.status === 'error' || attempt?.status === 'cancelled') && (
          <div className="space-y-2">
            <p className="text-[11.5px] text-[var(--text-secondary)]">
              {attempt.error || '授权未完成，请重新尝试。'}
            </p>
            <button
              type="button"
              onClick={onRetry}
              className="px-3 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              重新选择授权方式
            </button>
          </div>
        )}
      </div>

      <div className="p-3 border-t border-[var(--border-subtle)] flex items-center justify-end bg-[var(--bg-surface-2)] shrink-0">
        <button
          type="button"
          onClick={onClose}
          className="px-3.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] rounded-[var(--radius-sm)] transition-colors cursor-pointer"
        >
          {attempt?.status === 'authorized' ? '完成' : '关闭'}
        </button>
      </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

export interface AcpAuthModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agent: AcpAgentStatus | null;
  onAuthorized: (agentId?: string) => void | Promise<void>;
}

export const AcpAuthModal: React.FC<AcpAuthModalProps> = ({
  open,
  onOpenChange,
  agent,
  onAuthorized,
}) => {
  const [methods, setMethods] = useState<AcpAuthMethodView[]>(agent?.authMethods ?? []);
  const [loadingMethods, setLoadingMethods] = useState(false);
  const [attempt, setAttempt] = useState<AcpAuthAttemptView | null>(null);
  const [selectedMethodId, setSelectedMethodId] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [submittingCode, setSubmittingCode] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeAttemptRef = useRef<{ agentId: string; attemptId: string } | null>(null);
  const onAuthorizedRef = useRef(onAuthorized);
  onAuthorizedRef.current = onAuthorized;
  const agentId = agent?.id ?? '';

  const finishSuccess = useCallback(async (view: AcpAuthAttemptView) => {
    activeAttemptRef.current = null;
    setAttempt(view);
    await onAuthorizedRef.current(agentId);
  }, [agentId]);

  useEffect(() => {
    if (!open || !agentId) return;
    let cancelled = false;
    setAttempt(null);
    setSelectedMethodId(null);
    setCode('');
    setError(null);
    activeAttemptRef.current = null;

    if (agent?.authMethods && agent.authMethods.length > 0) {
      setMethods(agent.authMethods);
      setLoadingMethods(false);
    } else {
      setMethods([]);
      setLoadingMethods(true);
      void (async () => {
        try {
          const res = await testAcpAgent(agentId);
          if (cancelled) return;
          const nextMethods = res.status?.authMethods ?? [];
          setMethods(nextMethods);
          if (res.ok && res.status && !res.status.needsAuth) {
            setError(null);
          } else if (nextMethods.length === 0 && res.error) {
            setError(res.error);
          }
        } catch (err) {
          if (cancelled) return;
          setError(err instanceof Error ? err.message : '探测 ACP 授权方式失败');
        } finally {
          if (!cancelled) setLoadingMethods(false);
        }
      })();
    }

    return () => {
      cancelled = true;
      const pending = activeAttemptRef.current;
      if (pending) {
        activeAttemptRef.current = null;
        void cancelAcpAuth(pending.agentId, pending.attemptId).catch(() => {});
      }
    };
  }, [open, agentId, agent?.authMethods]);

  const handleSelectMethod = async (methodId: string) => {
    if (!agentId) return;
    setSelectedMethodId(methodId);
    setError(null);
    setCode('');
    try {
      const view = await startAcpAuth(agentId, methodId);
      if (view.status === 'authorized') {
        await finishSuccess(view);
        return;
      }
      if (view.status === 'pending' || view.status === 'waiting_code') {
        activeAttemptRef.current = { agentId, attemptId: view.attemptId };
      }
      setAttempt(view);
    } catch (err) {
      setError(err instanceof Error ? err.message : '发起授权失败');
    }
  };

  useEffect(() => {
    if (!open || !agentId || !attempt) return;
    if (attempt.status !== 'pending' && attempt.status !== 'waiting_code') return;

    let stopped = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const scheduleNext = () => {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void pollOnce();
      }, 1200);
    };

    const pollOnce = async () => {
      if (stopped || inFlight) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return;
      }
      inFlight = true;
      try {
        const view = await getAcpAuthAttempt(agentId, attempt.attemptId);
        if (stopped) return;
        if (view.status === 'authorized') {
          await finishSuccess(view);
          return;
        }
        setAttempt(view);
        if (view.status === 'error' || view.status === 'cancelled') {
          activeAttemptRef.current = null;
          setError(view.error || '授权已取消或失败');
          return;
        }
      } catch (err) {
        if (stopped) return;
        const status = (err as { status?: number } | null)?.status;
        if (status === 404 || status === 400) {
          activeAttemptRef.current = null;
          setError(err instanceof Error ? err.message : '授权会话已失效');
          setAttempt((prev) => (prev ? { ...prev, status: 'error', error: '授权会话已失效' } : null));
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
  }, [open, agentId, attempt?.attemptId, attempt?.status, finishSuccess]);

  const handleSubmitCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!agentId || !attempt || !code.trim()) return;
    setSubmittingCode(true);
    setError(null);
    try {
      const view = await submitAcpAuthCode(agentId, {
        attemptId: attempt.attemptId,
        code: code.trim(),
      });
      setCode('');
      if (view.status === 'authorized') {
        await finishSuccess(view);
      } else {
        setAttempt(view);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交授权码失败');
    } finally {
      setSubmittingCode(false);
    }
  };

  const handleRetry = () => {
    const pending = activeAttemptRef.current;
    activeAttemptRef.current = null;
    if (pending) {
      void cancelAcpAuth(pending.agentId, pending.attemptId).catch(() => {});
    }
    setAttempt(null);
    setSelectedMethodId(null);
    setCode('');
    setError(null);
  };

  return (
    <AcpAuthModalView
      open={open}
      onOpenChange={onOpenChange}
      agentName={agent?.name ?? ''}
      methods={methods}
      loadingMethods={loadingMethods}
      attempt={attempt}
      selectedMethodId={selectedMethodId}
      code={code}
      submittingCode={submittingCode}
      error={error}
      onSelectMethod={(methodId) => void handleSelectMethod(methodId)}
      onCodeChange={setCode}
      onSubmitCode={(e) => void handleSubmitCode(e)}
      onRetry={handleRetry}
      onClose={() => onOpenChange(false)}
    />
  );
};

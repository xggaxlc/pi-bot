import React, { useState } from 'react';
import { Eye, EyeOff, KeyRound, ShieldCheck } from 'lucide-react';
import { PiBotLogo } from '../../components/PiBotLogo';
import { loginWithPassword, redirectPendingOAuthReturn } from '../../lib/auth';
import { useI18n } from '../../lib/i18n';
import { cn } from '../../lib/utils';

export interface PasswordLoginScreenProps {
  onAuthenticated: () => void | Promise<void>;
}

export const PasswordLoginScreen: React.FC<PasswordLoginScreenProps> = ({ onAuthenticated }) => {
  const { t } = useI18n();
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    const trimmed = password.trim();
    if (!trimmed) {
      setError(t('auth.required'));
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const result = await loginWithPassword(trimmed);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setPassword('');
      if (redirectPendingOAuthReturn()) return;
      await onAuthenticated();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex h-full h-[100dvh] w-full items-center justify-center bg-[var(--bg-canvas)] text-[var(--text-primary)] font-sans px-5">
      <div className="w-full max-w-sm rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-6 shadow-[var(--shadow-sm)] space-y-5 animate-in fade-in">
        <div className="flex flex-col items-center text-center space-y-2">
          <div className="flex h-12 w-12 items-center justify-center rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] shadow-[var(--shadow-xs)]">
            <PiBotLogo size={26} />
          </div>
          <div className="space-y-1">
            <h1 className="text-base font-semibold tracking-tight text-[var(--text-primary)]">
              {t('auth.title')}
            </h1>
            <p className="text-xs text-[var(--text-muted)] leading-relaxed">
              {t('auth.subtitle')}
            </p>
          </div>
        </div>

        <form
          method="post"
          action="/api/auth/login"
          onSubmit={(e) => void handleSubmit(e)}
          className="space-y-4"
        >
          {/* 隐藏固定用户名以触发 iCloud 钥匙串 / 1Password / Chrome 密码管理器与指纹/面容自动填充 */}
          <input
            type="text"
            name="username"
            autoComplete="username"
            defaultValue="pi-bot"
            readOnly
            tabIndex={-1}
            aria-hidden="true"
            className="sr-only"
          />

          <div className="space-y-1.5">
            <label htmlFor="pibot-access-password" className="sr-only">
              {t('auth.label')}
            </label>
            <div className="relative flex items-center">
              <KeyRound className="pointer-events-none absolute left-3 h-4 w-4 text-[var(--text-muted)]" />
              <input
                id="pibot-access-password"
                name="password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (error) setError(null);
                }}
                placeholder={t('auth.placeholder')}
                autoFocus
                required
                disabled={submitting}
                className={cn(
                  'w-full rounded-[var(--radius-md)] border bg-[var(--bg-surface)] py-2 pl-9 pr-9 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none transition-colors',
                  error
                    ? 'border-rose-500/60 focus:border-rose-500'
                    : 'border-[var(--border-subtle)] focus:border-[var(--accent-brand)]',
                )}
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                className="absolute right-2.5 inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
              >
                {showPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400"
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting || !password.trim()}
            className="w-full inline-flex items-center justify-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent-brand-fill,var(--accent-brand))] px-4 py-2 text-xs font-medium text-[var(--accent-brand-fg)] hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed transition-[filter,opacity] cursor-pointer"
          >
            {submitting ? t('auth.verifying') : t('auth.submit')}
          </button>
        </form>

        <div className="flex items-center justify-center gap-1.5 pt-1 text-[11px] text-[var(--text-muted)]">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[var(--accent-brand)]" />
          <span>{t('auth.footerHint')}</span>
        </div>
      </div>
    </div>
  );
};

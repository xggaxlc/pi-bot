import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, KeyRound, Loader2, ShieldAlert, ShieldCheck } from 'lucide-react';
import { fetchPasswordStatus, setOrChangePassword, type PasswordStatus } from '../../lib/api/auth';
import {
  EMPTY_PASSWORD_DRAFT,
  passwordCardMode,
  reloadForRelogin,
  validatePasswordDraft,
  type PasswordCardMode,
  type PasswordDraft,
} from '../../lib/passwordSettings';
import { useI18n } from '../../lib/i18n';

/**
 * 设置 → 安全 页里的「访问密码」卡片（D-auth-password）。
 *
 * 分两层（与 `MemoryTab` / `UsageTab` 一致）：`PasswordSettingsView` 只吃状态、没有 effect、不发请求，
 * 单测用 `renderToStaticMarkup` 直接喂三种来源就能钉住显示口径；`PasswordSettingsCard` 才是取数与提交那一层。
 *
 * 三态由服务端 `source` 决定，前端不自己推断：
 * - `none`  → 未启用：风险提示 + 设置密码表单；
 * - `file`  → 已启用：修改密码表单（原密码 / 新密码 / 确认），旧版明文时提示「改完自动升级为哈希」；
 * - `env`   → 只读：密码来自部署环境变量，这里不放任何表单，也不提供「关闭密码」。
 *
 * **成功后一律重载页面**：服务端不签新 Cookie，所有会话（含当前浏览器）已失效，留在设置页只会到处 401。
 */

export type PasswordCardState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; info: PasswordStatus };

export interface PasswordSettingsViewProps {
  state: PasswordCardState;
  draft: PasswordDraft;
  onDraftChange: (patch: Partial<PasswordDraft>) => void;
  onSubmit: () => void;
  onRetry?: () => void;
  submitting?: boolean;
  formError?: string | null;
  notice?: string | null;
}

const INPUT_CLASS =
  'w-full px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] '
  + 'text-xs text-[var(--text-primary)] outline-none transition-colors focus:border-[var(--border-strong)] '
  + 'disabled:opacity-60';

const SUBMIT_CLASS =
  'px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--accent-brand)] bg-[var(--accent-brand)] '
  + 'text-xs font-medium text-[var(--accent-brand-fg)] hover:opacity-90 transition-opacity cursor-pointer '
  + 'disabled:opacity-60 disabled:cursor-not-allowed';

/** 一个受控密码输入：「当前密码」走 `current-password`，新密码走 `new-password`。 */
const PasswordField: React.FC<{
  id: string;
  label: string;
  autoComplete: 'current-password' | 'new-password';
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}> = ({ id, label, autoComplete, value, onChange, disabled }) => (
  <label className="flex flex-col gap-1" htmlFor={id}>
    <span className="text-[11px] text-[var(--text-secondary)]">{label}</span>
    <input
      id={id}
      type="password"
      name={id}
      autoComplete={autoComplete}
      className={INPUT_CLASS}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    />
  </label>
);

export const PasswordSettingsView: React.FC<PasswordSettingsViewProps> = ({
  state,
  draft,
  onDraftChange,
  onSubmit,
  onRetry,
  submitting = false,
  formError,
  notice,
}) => {
  const { t } = useI18n();
  const header = (
    <div>
      <h3 className="text-[13px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
        <KeyRound className="size-4 text-[var(--text-muted)] shrink-0" />
        <span>{t('settings.password.title')}</span>
      </h3>
      <p className="mt-1 text-xs text-[var(--text-secondary)] leading-relaxed">
        {t('settings.password.descPrefix')}<code className="text-[11px]">/api/*</code>{t('settings.password.descSuffix')}
      </p>
    </div>
  );

  if (state.status === 'loading') {
    return (
      <section className="pt-5 border-t border-[var(--border-subtle)] space-y-3">
        {header}
        <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]" data-testid="password-status-loading">
          <Loader2 className="size-3.5 animate-spin" />
          {t('settings.password.loading')}
        </div>
      </section>
    );
  }

  if (state.status === 'error') {
    return (
      <section className="pt-5 border-t border-[var(--border-subtle)] space-y-3">
        {header}
        <div className="flex flex-col gap-2 text-xs" data-testid="password-status-error">
          <span className="flex items-center gap-1.5 text-rose-600 dark:text-rose-400">
            <AlertCircle className="size-3.5" />
            {state.message || t('settings.password.loadFailed')}
          </span>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="self-start px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              {t('settings.reload')}
            </button>
          )}
        </div>
      </section>
    );
  }

  const current = state.info;
  const mode: PasswordCardMode = passwordCardMode(current);

  return (
    <section
      className="pt-5 border-t border-[var(--border-subtle)] space-y-3"
      data-testid="password-settings-card"
      data-mode={mode}
    >
      {header}

      {mode === 'set' && (
        <div
          className="flex items-start gap-2 rounded-[var(--radius-md)] border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-700 dark:text-amber-300"
          data-testid="password-disabled-warning"
        >
          <ShieldAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>{t('settings.password.disabledHint')}</span>
        </div>
      )}

      {mode === 'managed' && (
        <div className="space-y-2 text-xs leading-relaxed text-[var(--text-secondary)]" data-testid="password-managed">
          <p className="flex items-center gap-1.5 text-[var(--text-primary)]">
            <ShieldCheck className="size-3.5 text-[var(--accent-brand)]" />
            {t('settings.password.managedTitle')}
          </p>
          <p>
            {t('settings.password.managedDesc')}
          </p>
        </div>
      )}

      {mode !== 'managed' && (
        <form
          className="space-y-3"
          data-testid="password-form"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          {mode === 'change' && (
            <PasswordField
              id="current-password"
              label={t('settings.password.currentLabel')}
              autoComplete="current-password"
              value={draft.currentPassword}
              disabled={submitting}
              onChange={(value) => onDraftChange({ currentPassword: value })}
            />
          )}
          <PasswordField
            id="new-password"
            label={mode === 'set' ? t('settings.password.newLabelSet') : t('settings.password.newLabelChange')}
            autoComplete="new-password"
            value={draft.newPassword}
            disabled={submitting}
            onChange={(value) => onDraftChange({ newPassword: value })}
          />
          <PasswordField
            id="confirm-password"
            label={t('settings.password.confirmLabel')}
            autoComplete="new-password"
            value={draft.confirmPassword}
            disabled={submitting}
            onChange={(value) => onDraftChange({ confirmPassword: value })}
          />

          {current.source === 'file' && !current.hashed && (
            <p className="text-[11px] leading-relaxed text-[var(--text-muted)]" data-testid="password-legacy-note">
              {t('settings.password.legacyHint')}
            </p>
          )}

          {formError && (
            <p className="text-[11px] text-rose-600 dark:text-rose-400" data-testid="password-form-error">
              {formError}
            </p>
          )}
          {notice && (
            <p className="text-[11px] text-[var(--text-secondary)]" data-testid="password-notice">
              {notice}
            </p>
          )}

          <div className="flex items-center gap-2">
            <button type="submit" className={SUBMIT_CLASS} disabled={submitting}>
              {submitting ? t('settings.password.submitting') : mode === 'set' ? t('settings.password.setBtn') : t('settings.password.changeBtn')}
            </button>
            <span className="text-[11px] text-[var(--text-muted)]">
              {t('settings.password.reloginHint')}
            </span>
          </div>
        </form>
      )}
    </section>
  );
};

/** 取数 + 提交那一层。挂载即读一次状态；成功后重载页面回登录页。 */
export const PasswordSettingsCard: React.FC = () => {
  const [state, setState] = useState<PasswordCardState>({ status: 'loading' });
  const { t } = useI18n();
  const [draft, setDraft] = useState<PasswordDraft>(EMPTY_PASSWORD_DRAFT);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });
    fetchPasswordStatus()
      .then((res) => {
        if (!cancelled) setState({ status: 'ready', info: res });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setState({ status: 'error', message: error instanceof Error ? error.message : t('settings.password.loadFailed') });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  const onDraftChange = useCallback((patch: Partial<PasswordDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setFormError(null);
    setNotice(null);
  }, []);

  const onSubmit = useCallback(() => {
    if (state.status !== 'ready' || submitting) return;
    const mode = passwordCardMode(state.info);
    const invalid = validatePasswordDraft(mode, draft);
    if (invalid) {
      setFormError(invalid);
      return;
    }
    setSubmitting(true);
    setFormError(null);
    setNotice(null);
    setOrChangePassword({
      newPassword: draft.newPassword,
      ...(mode === 'change' ? { currentPassword: draft.currentPassword } : {}),
    })
      .then(() => {
        setNotice(t('settings.password.updated'));
        // 重载而不是改本地状态：服务端已经清掉 Cookie，页面此刻的登录态早就无效了。
        reloadForRelogin();
      })
      .catch((error: unknown) => {
        setSubmitting(false);
        setFormError(error instanceof Error ? error.message : t('settings.password.updateFailed'));
      });
  }, [draft, state, submitting]);

  return (
    <PasswordSettingsView
      state={state}
      draft={draft}
      onDraftChange={onDraftChange}
      onSubmit={onSubmit}
      onRetry={() => setReloadToken((token) => token + 1)}
      submitting={submitting}
      formError={formError}
      notice={notice}
    />
  );
};

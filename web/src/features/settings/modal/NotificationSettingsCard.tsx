import React, { useState } from 'react';
import { Bell, BellOff, Check, Info, Send } from 'lucide-react';
import {
  disableNotifications,
  requestAndEnableNotifications,
  sendTestNotification,
  useNotificationSettings,
  type NotificationSupportStatus,
} from '../../../lib/notifications';
import { cn } from '../../../lib/utils';
import { t, useI18n } from '../../../lib/i18n';
import { formatNotificationHint } from '../../../lib/notifications/rules';
import { Switch } from '../../../ui/Switch';

function statusBadge(support: NotificationSupportStatus, active: boolean): {
  label: string;
  tone: string;
} {
  if (active) {
    return {
      label: t('notifications.badge.active'),
      tone: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
    };
  }
  if (support === 'insecure') {
    return {
      label: t('notifications.badge.insecure'),
      tone: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25',
    };
  }
  if (support === 'denied') {
    return {
      label: t('notifications.badge.denied'),
      tone: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25',
    };
  }
  if (support === 'unsupported') {
    return {
      label: t('notifications.badge.unsupported'),
      tone: 'bg-[var(--bg-subtle)] text-[var(--text-muted)] border-[var(--border-subtle)]',
    };
  }
  if (support === 'granted') {
    return {
      label: t('notifications.badge.grantedOff'),
      tone: 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
    };
  }
  return {
    label: t('notifications.badge.default'),
    tone: 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
  };
}

export const NotificationSettingsCard: React.FC = () => {
  const { t } = useI18n();
  const state = useNotificationSettings();
  const localizedHint = formatNotificationHint(state.support, state.enabled);
  const [busy, setBusy] = useState(false);
  const [testFeedback, setTestFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const unavailable =
    state.support === 'insecure' || state.support === 'unsupported' || state.support === 'denied';
  const badge = statusBadge(state.support, state.active);

  const handleToggle = async () => {
    if (busy || unavailable) return;
    setTestFeedback(null);
    if (state.active) {
      disableNotifications();
      return;
    }
    setBusy(true);
    try {
      await requestAndEnableNotifications();
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async () => {
    if (busy || state.support !== 'granted') return;
    setBusy(true);
    setTestFeedback(null);
    try {
      const res = await sendTestNotification();
      setTestFeedback(
        res.ok
          ? { ok: true, text: t('notifications.test.sent') }
          : { ok: false, text: res.reason || t('notifications.test.failed') },
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-label={t('settings.general.notificationsAria')}
      className="py-5 last:pb-0 space-y-3.5"
    >
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2.5 sm:gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="text-[13px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
              {state.active ? (
                <Bell className="w-4 h-4 text-[var(--accent-brand)] shrink-0" />
              ) : (
                <BellOff className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
              )}
              <span>{t('settings.general.notificationsTitle')}</span>
            </h3>
            <span
              className={cn(
                'inline-flex items-center px-1.5 py-0.5 rounded-[var(--radius-sm)] text-[10.5px] font-medium border',
                badge.tone,
              )}
            >
              {badge.label}
            </span>
          </div>
          <p className="mt-1 text-[11.5px] text-[var(--text-muted)] leading-relaxed">
            {t('settings.general.notificationsDesc')}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {state.support === 'granted' && (
            <button
              type="button"
              onClick={() => void handleTest()}
              disabled={busy}
              className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 transition-colors cursor-pointer"
            >
              <Send className="w-3 h-3" />
              {t('settings.general.notificationsSendTest')}
            </button>
          )}
          <Switch
            checked={state.active}
            aria-label={state.active ? t('settings.general.notificationsDisableAria') : t('settings.general.notificationsEnableAria')}
            disabled={unavailable || busy}
            onClick={() => void handleToggle()}
          />
        </div>
      </div>

      <div
        className={cn(
          'flex items-start gap-2 rounded-[var(--radius-md)] px-3 py-2 text-[11.5px] leading-relaxed',
          unavailable
            ? 'bg-amber-500/8 border border-amber-500/20 text-amber-800 dark:text-amber-200'
            : 'bg-[color-mix(in_srgb,var(--bg-subtle)_60%,transparent)] text-[var(--text-muted)]',
        )}
      >
        <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
        <span>{localizedHint}</span>
      </div>

      {testFeedback && (
        <div
          className={cn(
            'flex items-center gap-1.5 text-[11px]',
            testFeedback.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400',
          )}
        >
          {testFeedback.ok && <Check className="w-3.5 h-3.5 shrink-0" />}
          <span>{testFeedback.text}</span>
        </div>
      )}
    </section>
  );
};

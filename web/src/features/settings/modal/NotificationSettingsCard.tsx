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

function statusBadge(support: NotificationSupportStatus, active: boolean): {
  label: string;
  tone: string;
} {
  if (active) {
    return {
      label: '已开启',
      tone: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
    };
  }
  if (support === 'insecure') {
    return {
      label: '需 HTTPS',
      tone: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25',
    };
  }
  if (support === 'denied') {
    return {
      label: '权限被拒',
      tone: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25',
    };
  }
  if (support === 'unsupported') {
    return {
      label: '不支持',
      tone: 'bg-[var(--bg-subtle)] text-[var(--text-muted)] border-[var(--border-subtle)]',
    };
  }
  if (support === 'granted') {
    return {
      label: '已关闭',
      tone: 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
    };
  }
  return {
    label: '未授权',
    tone: 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
  };
}

export const NotificationSettingsCard: React.FC = () => {
  const state = useNotificationSettings();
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
          ? { ok: true, text: '已发送测试通知' }
          : { ok: false, text: res.reason || '发送失败，请检查系统通知权限' },
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-label="浏览器系统通知"
      className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 shadow-[var(--shadow-xs)] space-y-3"
    >
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <div
            className={cn(
              'w-8 h-8 rounded-[var(--radius-md)] flex items-center justify-center shrink-0',
              state.active
                ? 'bg-[var(--accent-brand-soft)] text-[var(--accent-brand)]'
                : 'bg-[var(--bg-subtle)] text-[var(--text-muted)]',
            )}
          >
            {state.active ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-xs font-semibold text-[var(--text-primary)]">浏览器通知</h3>
              <span
                className={cn(
                  'inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-medium border',
                  badge.tone,
                )}
              >
                {badge.label}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
              页面退到后台或收到其他智能体的新回复、文件、审批请求与定时报告时弹出系统提醒。
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {state.support === 'granted' && (
            <button
              type="button"
              onClick={() => void handleTest()}
              disabled={busy}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 transition-colors cursor-pointer"
            >
              <Send className="w-3 h-3" />
              发送测试通知
            </button>
          )}
          <button
            type="button"
            role="switch"
            aria-checked={state.active}
            aria-label={state.active ? '关闭浏览器通知' : '开启浏览器通知'}
            disabled={unavailable || busy}
            onClick={() => void handleToggle()}
            className={cn(
              'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors',
              state.active
                ? 'bg-[var(--accent-brand)] border-[var(--accent-brand)]'
                : 'bg-[var(--bg-subtle)] border-[var(--border-subtle)]',
              unavailable || busy ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer',
            )}
          >
            <span
              className={cn(
                'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform',
                state.active ? 'translate-x-4' : 'translate-x-0.5',
              )}
            />
          </button>
        </div>
      </div>

      <div
        className={cn(
          'flex items-start gap-2 rounded-[var(--radius-md)] px-3 py-2 text-[11px] leading-relaxed',
          unavailable
            ? 'bg-amber-500/8 border border-amber-500/20 text-amber-800 dark:text-amber-200'
            : 'bg-[color-mix(in_srgb,var(--bg-subtle)_60%,transparent)] text-[var(--text-muted)]',
        )}
      >
        <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
        <span>{state.hint}</span>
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

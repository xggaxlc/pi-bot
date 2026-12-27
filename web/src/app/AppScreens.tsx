/**
 * 首屏的两道「门」：正在载入工作区、连不上工作区（从 `App.tsx` 里搬出来，**只是搬家**）。
 *
 * 为什么单拎出来：`App` 里这两块是纯展示 JSX —— 没有 hook、没有状态，只吃几个 prop（错误文案、重试回调）。
 * 它们夹在 `if (…) return (…)` 里，占了六十来行，把主组件的骨架（侧栏 / 对话区 / 弹窗接线）压到很下面。
 *
 * 搬的时候**一个字都没改**：类名、`role="status"` / `aria-live`、logo 尺寸、按钮文案都是原样，
 * 只是把 `loadBootstrap()` 收到了 `onRetry` 这一个 prop 上。
 */
import React from 'react';
import { useI18n } from '../lib/i18n';
import { PiBotLogo } from '../components/PiBotLogo';

/** 首屏载入：进场那圈 ping + 转圈 + 「正在载入工作区…」。`aria-live="polite"` 让读屏知道页面在等数据。 */
export function BootstrapLoadingScreen(): React.ReactElement {
  const { t } = useI18n();
  return (
    <div
      className="flex h-full h-[100dvh] w-full items-center justify-center bg-[var(--bg-canvas)] text-[var(--text-primary)] font-sans select-none"
      role="status"
      aria-live="polite"
    >
      <div className="flex flex-col items-center gap-4 px-6 text-center animate-in fade-in">
        <div className="relative flex items-center justify-center">
          <span
            aria-hidden="true"
            className="absolute inset-0 -m-2 rounded-full bg-[var(--accent-brand-soft)] animate-ping"
            style={{ animationDuration: '2s' }}
          />
          <div className="relative flex h-12 w-12 items-center justify-center rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-[var(--shadow-sm)]">
            <PiBotLogo size={26} />
          </div>
        </div>
        <div className="space-y-1">
          <div className="text-sm font-semibold tracking-tight text-[var(--text-primary)]">Pi-Bot</div>
          <div className="flex items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
            <span
              aria-hidden="true"
              className="h-3 w-3 animate-spin rounded-full border-[1.5px] border-[var(--border-strong)] border-t-[var(--accent-brand)]"
            />
            <span>{t('app.screen.loadingWorkspace')}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 连不上工作区：一句原因 + 「重新连接」。`error` 就是 `useAppBootstrap` 交回来的那句话，不在这里改写。 */
export function BootstrapErrorScreen({ error, onRetry }: { error: string; onRetry: () => void }): React.ReactElement {
  const { t } = useI18n();
  return (
    <div className="flex h-full h-[100dvh] w-full items-center justify-center bg-[var(--bg-canvas)] text-[var(--text-primary)] font-sans px-6">
      <div className="flex max-w-sm flex-col items-center gap-3 rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-6 text-center shadow-[var(--shadow-sm)]">
        <div className="flex h-11 w-11 items-center justify-center rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]">
          <PiBotLogo size={24} />
        </div>
        <div className="space-y-1">
          <div className="text-sm font-semibold text-[var(--text-primary)]">{t('app.screen.connectFailed')}</div>
          <p className="text-xs text-[var(--text-muted)] leading-relaxed">{error}</p>
        </div>
        <button
          type="button"
          onClick={onRetry}
          className="mt-1 inline-flex items-center justify-center rounded-[var(--radius-md)] bg-[var(--accent-brand-fill,var(--accent-brand))] px-4 py-1.5 text-xs font-medium text-[var(--accent-brand-fg)] hover:brightness-110 transition-[filter] cursor-pointer"
        >
          {t('app.screen.reconnect')}
        </button>
      </div>
    </div>
  );
}

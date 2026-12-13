import React, { useRef, useState } from 'react';
import { Image as ImageIcon, Trash2, Upload } from 'lucide-react';
import {
  PAGE_BACKGROUND_ACCEPT_ATTR,
  removePageBackground,
  setPageBackground,
  usePageBackground,
  type PageBackgroundError,
} from '../../../lib/pageBackground';
import { useI18n } from '../../../lib/i18n';
import type { MessageKey } from '../../../lib/i18n';
import { cn } from '../../../lib/utils';

const ERROR_KEYS: Record<PageBackgroundError, MessageKey> = {
  'unsupported-type': 'settings.general.pageBackgroundErrorType',
  empty: 'settings.general.pageBackgroundErrorEmpty',
  'too-large': 'settings.general.pageBackgroundErrorSize',
  'save-failed': 'settings.general.pageBackgroundErrorSave',
  'remove-failed': 'settings.general.pageBackgroundErrorRemove',
};

/**
 * 设置 → 外观主题 →「背景图」。
 *
 * 只负责选图/移除与错误提示：校验、存储、铺页全在 `lib/pageBackground.ts`，
 * 这样这里 SSR 渲染时不会碰 IndexedDB，测试也只需要对那份纯逻辑下断言。
 */
export const PageBackgroundCard: React.FC = () => {
  const { t } = useI18n();
  const { hasImage, previewUrl } = usePageBackground();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PageBackgroundError | null>(null);

  const handlePick = () => {
    if (busy) return;
    setError(null);
    inputRef.current?.click();
  };

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    // 清空 value：同一张图选第二次也要能触发 change（否则用户改完图想换回来时按钮像坏了）。
    event.target.value = '';
    if (file === null) return;
    setBusy(true);
    try {
      setError(await setPageBackground(file));
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async () => {
    if (busy) return;
    setBusy(true);
    try {
      setError(await removePageBackground());
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label={t('settings.general.pageBackgroundTitle')} className="space-y-2.5">
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
            <ImageIcon className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
            <span>{t('settings.general.pageBackgroundTitle')}</span>
          </h3>
          <p className="mt-1 text-[11.5px] text-[var(--text-muted)] leading-relaxed">
            {t('settings.general.pageBackgroundDesc')}
          </p>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
            {t('settings.general.pageBackgroundFormats')}
          </p>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={handlePick}
            disabled={busy}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 transition-colors cursor-pointer"
          >
            <Upload className="w-3 h-3" />
            {busy
              ? t('settings.general.pageBackgroundBusy')
              : hasImage
                ? t('settings.general.pageBackgroundReplace')
                : t('settings.general.pageBackgroundPick')}
          </button>
          {hasImage && (
            <button
              type="button"
              onClick={() => void handleRemove()}
              disabled={busy}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 transition-colors cursor-pointer"
            >
              <Trash2 className="w-3 h-3" />
              {t('settings.general.pageBackgroundRemove')}
            </button>
          )}
        </div>
      </div>


      {previewUrl !== null && (
        <img
          src={previewUrl}
          alt={t('settings.general.pageBackgroundTitle')}
          className="h-16 w-28 rounded-[var(--radius-md)] border border-[var(--border-subtle)] object-cover"
        />
      )}

      <p className="text-[11px] text-[var(--text-muted)]">
        {hasImage
          ? t('settings.general.pageBackgroundActive')
          : t('settings.general.pageBackgroundNone')}
      </p>

      {error !== null && (
        <p
          className={cn(
            'text-[11px] leading-relaxed text-rose-600 dark:text-rose-300',
            'rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/8 px-2.5 py-1.5',
          )}
        >
          {t(ERROR_KEYS[error])}
        </p>
      )}

      <input
        ref={inputRef}
        type="file"
        accept={PAGE_BACKGROUND_ACCEPT_ATTR}
        aria-label={t('settings.general.pageBackgroundPick')}
        onChange={(event) => void handleFileChange(event)}
        className="hidden"
      />
    </section>
  );
};

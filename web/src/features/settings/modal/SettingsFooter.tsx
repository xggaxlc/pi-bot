import React from 'react';
import { AlertCircle, Check, RotateCcw } from 'lucide-react';
import { Hint, clipHint } from '../../../components/Tooltip';
import { useI18n } from '../../../lib/i18n';
import { Button } from '../../../ui/Button';

interface SettingsFooterProps {
  retentionConfirm: string;
  error: string;
  saved: boolean;
  saving: boolean;
  disabled: boolean;
  /** 是否存在未保存改动。 */
  dirty?: boolean;
  /** 未保存改动的字段数。 */
  dirtyCount?: number;
  /** 当前所在页签自身是否有未保存改动。 */
  currentTabDirty?: boolean;
  /** 其他页签存在未保存改动时的页签名称列表。 */
  otherDirtyTabLabels?: string[];
  /** 兼容旧调用方：标记该页签本身不带保存按钮。 */
  transient?: boolean;
  onSave: (confirmRetention?: boolean) => void;
  /** 一键放弃所有未保存的修改。 */
  onReset?: () => void;
}

/**
 * 底部居中悬浮保存胶囊条（仅在有未保存改动、错误、二次确认或刚保存成功时浮出）。
 * 平时不占底栏高度，避免界面底部大面积留白。
 */
export const SettingsFooter: React.FC<SettingsFooterProps> = ({
  retentionConfirm,
  error,
  saved,
  saving,
  disabled,
  dirty = false,
  dirtyCount = 0,
  currentTabDirty = true,
  otherDirtyTabLabels = [],
  transient = false,
  onSave,
  onReset,
}) => {
  const { t } = useI18n();
  const hasUnsaved = dirty || transient;
  const showSavedOnly = saved && !hasUnsaved && !error && !retentionConfirm && !saving;

  // 只展示短暂的绿色「已保存」轻提示胶囊，不带冗余按钮。
  if (showSavedOnly) {
    return (
      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex justify-center px-4 pb-[calc(1rem_+_env(safe-area-inset-bottom,0px))] pt-2">
        <div
          data-testid="settings-unsaved-bar"
          role="status"
          className="pointer-events-auto inline-flex items-center gap-2 rounded-full border border-emerald-500/25 bg-[color-mix(in_srgb,var(--bg-elevated)_94%,transparent)] backdrop-blur-md px-3.5 py-1.5 shadow-[var(--shadow-lg)] animate-in fade-in slide-in-from-bottom-2 duration-150"
        >
          <span className="w-4 h-4 rounded-full bg-emerald-500/15 flex items-center justify-center shrink-0">
            <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
          </span>
          <span className="text-xs font-medium text-emerald-700 dark:text-emerald-300">
            {t('settings.footer.saved')}
          </span>
        </div>
      </div>
    );
  }

  const unsavedLabel = (() => {
    if (!currentTabDirty && otherDirtyTabLabels.length > 0) {
      return t('settings.footer.unsavedOtherTab', { tabs: otherDirtyTabLabels.join('、') });
    }
    if (dirtyCount > 1) {
      return t('settings.footer.unsavedCount', { count: dirtyCount });
    }
    if (dirtyCount === 1) {
      return t('settings.footer.unsavedOne');
    }
    return t('settings.footer.unsavedHint');
  })();

  const isExpandedCard = Boolean(retentionConfirm || error);

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex justify-center px-4 pb-[calc(1rem_+_env(safe-area-inset-bottom,0px))] pt-2">
      <div
        data-testid="settings-unsaved-bar"
        role={error || retentionConfirm ? 'alert' : 'status'}
        className={`pointer-events-auto flex items-center justify-between gap-3 max-w-full sm:max-w-[560px] border bg-[color-mix(in_srgb,var(--bg-elevated)_94%,transparent)] backdrop-blur-md shadow-[var(--shadow-lg)] animate-in fade-in slide-in-from-bottom-2 duration-150 ${
          isExpandedCard
            ? 'w-full sm:w-auto rounded-[var(--radius-lg)] px-3.5 py-2'
            : 'rounded-full pl-3.5 pr-1.5 py-1.5'
        } ${
          error
            ? 'border-rose-500/35'
            : retentionConfirm
              ? 'border-amber-500/35'
              : 'border-[var(--border-strong)]'
        }`}
      >
        <div className="min-w-0 flex items-center gap-2 text-xs">
          {retentionConfirm ? (
            <>
              <AlertCircle className="w-3.5 h-3.5 shrink-0 text-amber-500" />
              <span className="text-amber-700 dark:text-amber-300 truncate" aria-label={t('settings.footer.confirmAria')}>
                {retentionConfirm}
              </span>
            </>
          ) : error ? (
            <>
              <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-500" />
              <Hint label={clipHint(error)}>
                <span aria-label={t('settings.footer.saveFailedAria')} className="text-rose-600 dark:text-rose-400 truncate">
                  {error}
                </span>
              </Hint>
            </>
          ) : hasUnsaved ? (
            <>
              <span
                className="w-2 h-2 rounded-full bg-amber-500 shrink-0 shadow-[0_0_0_3px_rgba(245,158,11,0.18)]"
                aria-hidden="true"
              />
              <span className="text-[var(--text-primary)] font-medium truncate">
                {unsavedLabel}
              </span>
            </>
          ) : (
            <span className="text-[var(--text-muted)] truncate">{t('settings.footer.hint')}</span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {onReset && hasUnsaved && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onReset}
              disabled={saving}
              className="rounded-full px-2.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <RotateCcw className="w-3 h-3" />
              {t('settings.footer.reset')}
            </Button>
          )}
          {retentionConfirm ? (
            <Button
              type="button"
              variant="primary"
              size="xs"
              onClick={() => onSave(true)}
              disabled={saving}
              loading={saving}
              className="rounded-full px-3"
            >
              {t('settings.footer.confirmSave')}
            </Button>
          ) : (
            <Button
              type="button"
              variant="primary"
              size="xs"
              onClick={() => onSave()}
              disabled={disabled}
              loading={saving}
              className="rounded-full px-3"
            >
              {saving ? t('settings.footer.saving') : t('settings.footer.save')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
};

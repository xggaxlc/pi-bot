import React from 'react';
import { AlertCircle, Check } from 'lucide-react';
import { Hint, clipHint } from '../../../components/Tooltip';
import { Button } from '../../../ui/Button';

interface SettingsFooterProps {
  retentionConfirm: string;
  error: string;
  saved: boolean;
  saving: boolean;
  disabled: boolean;
  onSave: (confirmRetention?: boolean) => void;
}

export const SettingsFooter: React.FC<SettingsFooterProps> = ({
  retentionConfirm,
  error,
  saved,
  saving,
  disabled,
  onSave,
}) => (
  <div className="sticky bottom-0 z-10 px-4 sm:px-6 py-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface)_95%,transparent)] backdrop-blur-sm flex items-center justify-between gap-3 flex-shrink-0">
    <div className="min-w-0 flex items-center gap-1.5 text-[11px]">
      {retentionConfirm ? (
        <>
          <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 text-amber-500" />
          <span className="text-amber-700 dark:text-amber-300 truncate" aria-label="需要确认">
            {retentionConfirm}
          </span>
          <button
            type="button"
            onClick={() => onSave(true)}
            disabled={saving}
            className="shrink-0 rounded-[var(--radius-md)] border border-amber-500/40 bg-amber-500/10 px-2.5 py-0.5 text-[10.5px] font-medium text-amber-800 dark:text-amber-200 hover:bg-amber-500/20 disabled:cursor-not-allowed cursor-pointer transition-colors"
          >
            确认并保存
          </button>
        </>
      ) : error ? (
        <>
          <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 text-rose-500" />
          <Hint label={clipHint(error)}>
            <span aria-label="保存失败" className="text-rose-600 dark:text-rose-400 truncate">
              {error}
            </span>
          </Hint>
        </>
      ) : saved ? (
        <>
          <Check className="w-3.5 h-3.5 flex-shrink-0 text-emerald-600 dark:text-emerald-400" />
          <span className="text-emerald-700 dark:text-emerald-300 font-medium">已保存</span>
        </>
      ) : (
        <span className="text-[var(--text-muted)]">更改将写入全局配置</span>
      )}
    </div>
    <Button
      type="button"
      variant="primary"
      size="sm"
      onClick={() => onSave()}
      disabled={disabled}
      loading={saving}
    >
      {saving ? '保存中…' : '保存更改'}
    </Button>
  </div>
);

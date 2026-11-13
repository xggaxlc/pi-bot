import React from 'react';
import { AlertCircle, Check } from 'lucide-react';
import { Hint, clipHint } from '../../../components/Tooltip';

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
  <div className="px-4 sm:px-6 py-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] border-t border-zinc-100 bg-[#fafafa] flex items-center justify-between gap-3">
    <div className="min-w-0 flex items-center gap-1.5 text-[11px]">
      {retentionConfirm ? (
        <>
          <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 text-amber-500" />
          <span className="text-amber-700 truncate" aria-label="需要确认">
            {retentionConfirm}
          </span>
          <button
            type="button"
            onClick={() => onSave(true)}
            disabled={saving}
            className="shrink-0 rounded-lg border border-amber-300 px-2 py-0.5 text-[10.5px] text-amber-800 hover:bg-amber-50 disabled:cursor-not-allowed"
          >
            确认并保存
          </button>
        </>
      ) : error ? (
        <>
          <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 text-red-500" />
          <Hint label={clipHint(error)}>
            <span aria-label="保存失败" className="text-red-600 truncate">
              {error}
            </span>
          </Hint>
        </>
      ) : saved ? (
        <>
          <Check className="w-3.5 h-3.5 flex-shrink-0 text-emerald-600" />
          <span className="text-emerald-700">已保存</span>
        </>
      ) : null}
    </div>
    <button
      type="button"
      onClick={() => onSave()}
      disabled={disabled}
      className="px-4 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 disabled:bg-zinc-300 text-white text-xs font-medium transition-colors shadow-2xs cursor-pointer disabled:cursor-not-allowed whitespace-nowrap shrink-0"
    >
      {saving ? '保存中…' : '保存'}
    </button>
  </div>
);

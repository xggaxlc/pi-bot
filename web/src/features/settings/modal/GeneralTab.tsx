import React from 'react';
import { ChevronDown } from 'lucide-react';
import type { SettingSpec, SettingsPayload } from '../../../types';
import { SettingControl, displayValue } from '../SettingControl';

interface GeneralTabProps {
  specs: SettingSpec[];
  drafts: Record<string, string | boolean>;
  sources?: SettingsPayload['sources'];
  models: Array<{ id: string; provider: string }>;
  disabled: boolean;
  onDraftChange: (key: string, next: string | boolean) => void;
}

export const GeneralTab: React.FC<GeneralTabProps> = ({
  specs,
  drafts,
  sources,
  models,
  disabled,
  onDraftChange,
}) => {
  const renderModelDefault = (spec: SettingSpec) => {
    const value = String(drafts[spec.key] ?? '');
    const known = models.some((model) => `${model.provider}/${model.id}` === value);
    return (
      <div key={spec.key} className="space-y-1.5">
        <label htmlFor="setting-model-default" className="text-xs font-medium text-zinc-700">
          {spec.label}
        </label>
        <div className="relative">
          <select
            id="setting-model-default"
            value={value}
            disabled={disabled}
            onChange={(e) => onDraftChange(spec.key, e.target.value)}
            className="w-full h-8 appearance-none px-2.5 py-1.5 pr-8 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 outline-none focus:border-zinc-400 cursor-pointer hover:border-zinc-300 transition-colors disabled:bg-zinc-50"
          >
            <option value="">自动（跟随模型目录挑选）</option>
            {models.map((model) => (
              <option key={`${model.provider}/${model.id}`} value={`${model.provider}/${model.id}`}>
                {model.id}（{model.provider}）
              </option>
            ))}
            {value && !known && <option value={value}>{value}（不在目录里）</option>}
          </select>
          <ChevronDown className="w-3.5 h-3.5 text-zinc-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        </div>
        {spec.hint && <p className="text-[11px] text-zinc-400 leading-relaxed">{spec.hint}</p>}
        {sources?.[spec.key] === 'global' && (
          <p className="text-[10.5px] text-zinc-400">当前：{value || '自动'}</p>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      <div>
        <h3 className="font-medium text-zinc-800">模型</h3>
        <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
          会话窗口里可临时切换模型；这里只决定新会话的默认值。
        </p>
      </div>
      <div className="space-y-4">
        {specs.map((spec) =>
          spec.key === 'model.default' ? (
            renderModelDefault(spec)
          ) : (
            <SettingControl
              key={spec.key}
              spec={spec}
              draft={drafts[spec.key] ?? displayValue(spec, spec.default)}
              overridden={sources?.[spec.key] === 'global'}
              disabled={disabled}
              onChange={(next) => onDraftChange(spec.key, next)}
            />
          ),
        )}
      </div>
      {specs.length === 0 && (
        <p className="text-[11px] text-zinc-400">服务端没有 `general` 分组的设置项。</p>
      )}
    </div>
  );
};

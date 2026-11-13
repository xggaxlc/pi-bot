import React from 'react';
import { Eye, EyeOff } from 'lucide-react';
import type { ProviderSummary } from '../../../types';

interface ApiKeyFieldProps {
  label: React.ReactNode;
  apiKey: string;
  onApiKeyChange: (value: string) => void;
  showApiKey: boolean;
  onToggleShowApiKey: () => void;
  placeholder: string;
  provider?: ProviderSummary | null;
  badgeClassName?: string;
}

export const ApiKeyField: React.FC<ApiKeyFieldProps> = ({
  label,
  apiKey,
  onApiKeyChange,
  showApiKey,
  onToggleShowApiKey,
  placeholder,
  provider,
  badgeClassName = 'text-[10.5px]',
}) => (
  <div>
    <div className="flex flex-wrap items-center justify-between gap-1 mb-1">
      <label className="text-xs font-medium text-zinc-700">{label}</label>
      {provider?.hasKey && (
        <span
          className={`${badgeClassName} text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200/60 font-medium whitespace-nowrap shrink-0`}
        >
          {provider.apiKeyEnv ? `来自环境变量 $${provider.apiKeyEnv}` : `已配置: ${provider.apiKeyMask}`}
        </span>
      )}
    </div>
    <div className="relative">
      <input
        type={showApiKey ? 'text' : 'password'}
        value={apiKey}
        onChange={(e) => onApiKeyChange(e.target.value)}
        placeholder={placeholder}
        className="w-full h-8 pl-2.5 pr-8 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 placeholder:font-sans placeholder:text-[11px] focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-zinc-200 transition-all font-mono"
      />
      <button
        type="button"
        onClick={onToggleShowApiKey}
        className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600 p-0.5"
        tabIndex={-1}
      >
        {showApiKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
      </button>
    </div>
  </div>
);

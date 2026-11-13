import React from 'react';
import { ChevronDown } from 'lucide-react';
import type { ProviderSummary } from '../../../types';
import type { PresetProviderMeta } from '../presetProviders';
import { ApiKeyField } from './ApiKeyField';

interface PresetCredentialsSectionProps {
  id: string;
  provider?: ProviderSummary | null;
  selectedPreset: PresetProviderMeta | null;
  apiKey: string;
  onApiKeyChange: (value: string) => void;
  showApiKey: boolean;
  onToggleShowApiKey: () => void;
  baseUrl: string;
  onBaseUrlChange: (value: string) => void;
  showAdvancedUrl: boolean;
  onShowAdvancedUrlChange: (show: boolean) => void;
}

export const PresetCredentialsSection: React.FC<PresetCredentialsSectionProps> = ({
  id,
  provider,
  selectedPreset,
  apiKey,
  onApiKeyChange,
  showApiKey,
  onToggleShowApiKey,
  baseUrl,
  onBaseUrlChange,
  showAdvancedUrl,
  onShowAdvancedUrlChange,
}) => (
  <div className="space-y-3 pt-1">
    <ApiKeyField
      label={
        <>
          API Key 密钥 <span className="text-red-500">*</span>
        </>
      }
      apiKey={apiKey}
      onApiKeyChange={onApiKeyChange}
      showApiKey={showApiKey}
      onToggleShowApiKey={onToggleShowApiKey}
      placeholder={
        provider?.hasKey
          ? '留空保持原有密钥不变，输入新密钥以覆盖'
          : `输入 ${selectedPreset?.name || id} 的 API Key 或 $${selectedPreset?.envKeyHint || 'ENV_KEY'}`
      }
      provider={provider}
    />

    <div className="pt-0.5">
      {!showAdvancedUrl && !baseUrl ? (
        <button
          type="button"
          onClick={() => onShowAdvancedUrlChange(true)}
          className="text-[11px] text-zinc-500 hover:text-zinc-800 cursor-pointer inline-flex items-center gap-1 transition-colors"
        >
          <span>自定义代理端点 / Base URL (可选)</span>
          <ChevronDown className="w-3 h-3" />
        </button>
      ) : (
        <div className="space-y-1 animate-in fade-in">
          <div className="flex items-center justify-between text-[11px] text-zinc-500">
            <span>Base URL 端点 (可选):</span>
            <button
              type="button"
              onClick={() => {
                onShowAdvancedUrlChange(false);
                onBaseUrlChange('');
              }}
              className="text-zinc-400 hover:text-zinc-600 text-[10.5px]"
            >
              收起并恢复默认
            </button>
          </div>
          <input
            type="text"
            value={baseUrl}
            onChange={(e) => onBaseUrlChange(e.target.value)}
            placeholder={selectedPreset?.defaultBaseUrl || 'https://...'}
            className="w-full h-8 px-2.5 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 placeholder:font-sans placeholder:text-[11px] focus:outline-none focus:border-zinc-400 font-mono"
          />
        </div>
      )}
    </div>
  </div>
);

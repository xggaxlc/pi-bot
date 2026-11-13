import React from 'react';
import { ChevronDown } from 'lucide-react';
import type { ProviderSummary } from '../../../types';
import { ApiKeyField } from './ApiKeyField';
import { COMMON_APIS } from './providerFormHelpers';

interface CustomEndpointSectionProps {
  isCreate: boolean;
  id: string;
  onIdChange: (value: string) => void;
  name: string;
  onNameChange: (value: string) => void;
  apiProtocol: string;
  onApiProtocolChange: (value: string) => void;
  baseUrl: string;
  onBaseUrlChange: (value: string) => void;
  apiKey: string;
  onApiKeyChange: (value: string) => void;
  showApiKey: boolean;
  onToggleShowApiKey: () => void;
  provider?: ProviderSummary | null;
}

export const CustomEndpointSection: React.FC<CustomEndpointSectionProps> = ({
  isCreate,
  id,
  onIdChange,
  name,
  onNameChange,
  apiProtocol,
  onApiProtocolChange,
  baseUrl,
  onBaseUrlChange,
  apiKey,
  onApiKeyChange,
  showApiKey,
  onToggleShowApiKey,
  provider,
}) => (
  <>
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
      <div>
        <label className="block text-xs font-medium text-zinc-700 mb-1">
          厂商 ID <span className="text-red-500">*</span>
        </label>
        <input
          type="text"
          value={id}
          disabled={!isCreate}
          onChange={(e) => onIdChange(e.target.value.toLowerCase().replace(/[^a-z0-9_\-]/g, ''))}
          placeholder="例如：my-vllm、ollama"
          className="w-full h-8 px-2.5 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 placeholder:font-sans placeholder:text-[11px] focus:outline-none focus:border-zinc-400 disabled:bg-zinc-50 disabled:text-zinc-500 font-mono"
        />
        <p className="text-[10px] text-zinc-400 mt-0.5">小写字母、数字、下划线及连字符</p>
      </div>

      <div>
        <label className="block text-xs font-medium text-zinc-700 mb-1">显示名称</label>
        <input
          type="text"
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder="例如：本地 Ollama 服务"
          className="w-full h-8 px-2.5 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400"
        />
        <p className="text-[10px] text-zinc-400 mt-0.5">在界面展示的厂商别名</p>
      </div>
    </div>

    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
      <div>
        <label className="block text-xs font-medium text-zinc-700 mb-1">
          API 协议 <span className="text-red-500">*</span>
        </label>
        <div className="relative">
          <select
            value={apiProtocol}
            onChange={(e) => onApiProtocolChange(e.target.value)}
            className="w-full h-8 appearance-none px-2.5 py-1.5 pr-8 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 outline-none focus:border-zinc-400 cursor-pointer hover:border-zinc-300 transition-colors"
          >
            {COMMON_APIS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
          <ChevronDown className="w-3.5 h-3.5 text-zinc-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        </div>
      </div>

      <div>
        <label className="block text-xs font-medium text-zinc-700 mb-1">Base URL 端点</label>
        <input
          type="text"
          value={baseUrl}
          onChange={(e) => onBaseUrlChange(e.target.value)}
          placeholder="例如：http://localhost:11434/v1"
          className="w-full h-8 px-2.5 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 placeholder:font-sans placeholder:text-[11px] focus:outline-none focus:border-zinc-400 font-mono"
        />
      </div>
    </div>

    <ApiKeyField
      label="API Key 密钥 (可选)"
      apiKey={apiKey}
      onApiKeyChange={onApiKeyChange}
      showApiKey={showApiKey}
      onToggleShowApiKey={onToggleShowApiKey}
      placeholder={
        provider?.hasKey
          ? '留空保持原有密钥不变，输入新密钥覆盖'
          : '自建免认证端点可留空，或输入认证 Token'
      }
      provider={provider}
      badgeClassName="text-[10px]"
    />
  </>
);

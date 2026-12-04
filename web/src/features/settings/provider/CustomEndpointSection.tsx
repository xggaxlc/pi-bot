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
  onQuickTemplate?: (template: { id: string; name: string; api: string; baseUrl: string }) => void;
}

const QUICK_ENDPOINTS = [
  { id: 'ollama', name: '本地 Ollama', api: 'openai-completions', baseUrl: 'http://127.0.0.1:11434/v1' },
  { id: 'vllm', name: 'vLLM 本地服务', api: 'openai-completions', baseUrl: 'http://127.0.0.1:8000/v1' },
  { id: 'oneapi', name: 'OneAPI / NewAPI 聚合', api: 'openai-completions', baseUrl: 'https://your-gateway.example/v1' },
] as const;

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
  onQuickTemplate,
}) => {
  const idInputId = React.useId();
  const nameInputId = React.useId();
  const apiSelectId = React.useId();
  const baseUrlInputId = React.useId();
  return (
  <>
    {isCreate && onQuickTemplate && (
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-[var(--text-muted)]">快速模板：</span>
        {QUICK_ENDPOINTS.map((tpl) => (
          <button
            key={tpl.id}
            type="button"
            onClick={() => onQuickTemplate(tpl)}
            className="px-2 py-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
          >
            {tpl.name}
          </button>
        ))}
      </div>
    )}
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
      <div>
        <label htmlFor={idInputId} className="block text-xs font-medium text-[var(--text-secondary)] mb-1">
          厂商 ID <span className="text-red-500">*</span>
        </label>
        <input
          id={idInputId}
          name="provider-id"
          type="text"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          value={id}
          disabled={!isCreate}
          onChange={(e) => onIdChange(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ''))}
          placeholder="例如：my-vllm、ollama"
          className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] placeholder:font-sans placeholder:text-[11px] focus:outline-none focus:border-[var(--border-strong)] disabled:bg-[var(--bg-surface-2)] disabled:text-[var(--text-muted)] font-mono"
        />
        <p className="text-[10px] text-[var(--text-muted)] mt-0.5">小写字母、数字、下划线及连字符</p>
      </div>

      <div>
        <label htmlFor={nameInputId} className="block text-xs font-medium text-[var(--text-secondary)] mb-1">显示名称</label>
        <input
          id={nameInputId}
          name="provider-display-name"
          type="text"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder="例如：本地 Ollama 服务"
          className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)]"
        />
        <p className="text-[10px] text-[var(--text-muted)] mt-0.5">在界面展示的厂商别名</p>
      </div>
    </div>

    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
      <div>
        <label htmlFor={apiSelectId} className="block text-xs font-medium text-[var(--text-secondary)] mb-1">
          API 协议 <span className="text-red-500">*</span>
        </label>
        <div className="relative">
          <select
            id={apiSelectId}
            name="provider-api-protocol"
            value={apiProtocol}
            onChange={(e) => onApiProtocolChange(e.target.value)}
            className="w-full h-8 appearance-none px-2.5 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)] cursor-pointer hover:border-[var(--border-strong)] transition-colors"
          >
            {COMMON_APIS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
          <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        </div>
      </div>

      <div>
        <label htmlFor={baseUrlInputId} className="block text-xs font-medium text-[var(--text-secondary)] mb-1">Base URL 端点</label>
        <input
          id={baseUrlInputId}
          name="provider-base-url"
          type="text"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          value={baseUrl}
          onChange={(e) => onBaseUrlChange(e.target.value)}
          placeholder="例如：http://localhost:11434/v1"
          className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] placeholder:font-sans placeholder:text-[11px] focus:outline-none focus:border-[var(--border-strong)] font-mono"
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
};

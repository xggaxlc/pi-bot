import React from 'react';
import { Check, Plus, Search, Server, Sparkles, X } from 'lucide-react';
import type { PresetProviderMeta } from '../presetProviders';

interface ProviderModeTabsProps {
  mode: 'preset' | 'custom';
  onSelectPresetMode: () => void;
  onSelectCustomMode: () => void;
}

export const ProviderModeTabs: React.FC<ProviderModeTabsProps> = ({
  mode,
  onSelectPresetMode,
  onSelectCustomMode,
}) => (
  <div className="flex items-center p-1 bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] rounded-[var(--radius-md)]">
    <button
      type="button"
      onClick={onSelectPresetMode}
      className={`flex-1 py-1.5 px-3 rounded-[var(--radius-sm)] text-xs font-medium transition-all flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
        mode === 'preset' ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]' : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
      }`}
    >
      <Sparkles className="w-3.5 h-3.5 text-amber-500 shrink-0" />
      <span>官方预设 (API Key)</span>
    </button>
    <button
      type="button"
      onClick={onSelectCustomMode}
      className={`flex-1 py-1.5 px-3 rounded-[var(--radius-sm)] text-xs font-medium transition-all flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
        mode === 'custom' ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]' : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
      }`}
    >
      <Server className="w-3.5 h-3.5 text-purple-500 shrink-0" />
      <span>自定义端点 / Ollama</span>
    </button>
  </div>
);

interface PresetProviderSelectorProps {
  searchQuery: string;
  onSearchChange: (value: string) => void;
  filteredPresets: PresetProviderMeta[];
  selectedPreset: PresetProviderMeta | null;
  configuredIds?: ReadonlySet<string>;
  onSelectPreset: (preset: PresetProviderMeta) => void;
  onSwitchToCustom: (initialName?: string) => void;
}

export const PresetProviderSelector: React.FC<PresetProviderSelectorProps> = ({
  searchQuery,
  onSearchChange,
  filteredPresets,
  selectedPreset,
  configuredIds,
  onSelectPreset,
  onSwitchToCustom,
}) => (
  <div className="space-y-2.5">
    <search className="relative block">
      <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
      <input
        type="search"
        name="provider-search"
        aria-label="即时搜索厂商"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        enterKeyHint="search"
        value={searchQuery}
        onChange={(e) => onSearchChange(e.target.value)}
        placeholder="即时搜索厂商（如 DeepSeek, Claude, Gemini, 通义千问, Groq）..."
        className="w-full h-8 pl-8 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)] transition-all [&::-webkit-search-cancel-button]:appearance-none"
      />
      {searchQuery && (
        <button
          type="button"
          onClick={() => onSearchChange('')}
          aria-label="清除搜索"
          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] p-0.5 cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </search>

    {filteredPresets.length > 0 ? (
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto p-1 border border-[var(--border-subtle)] rounded-[var(--radius-md)] bg-[var(--bg-surface-2)]">
        {filteredPresets.map((preset) => {
          const isSelected = selectedPreset?.id === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              onClick={() => onSelectPreset(preset)}
              className={`text-left p-2 rounded-[var(--radius-sm)] border transition-all flex flex-col justify-between cursor-pointer ${
                isSelected
                  ? 'bg-[var(--bg-surface)] border-[var(--accent-brand)] ring-1 ring-[var(--accent-brand)] shadow-[var(--shadow-xs)]'
                  : 'bg-[var(--bg-surface)] border-[var(--border-subtle)] hover:border-[var(--border-strong)]'
              }`}
            >
              <div className="flex items-center justify-between gap-1 w-full">
                <span className="font-semibold text-[var(--text-primary)] text-xs truncate">{preset.name}</span>
                <div className="flex items-center gap-1 shrink-0">
                  {configuredIds?.has(preset.id) && (
                    <span className="px-1 py-0.2 rounded text-[9.5px] bg-emerald-50 text-emerald-700 border border-emerald-200/60 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60 whitespace-nowrap">
                      已配置
                    </span>
                  )}
                  <span className="px-1 py-0.2 rounded text-[9.5px] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] font-mono whitespace-nowrap">
                    {preset.id}
                  </span>
                </div>
              </div>
              <div className="flex items-center justify-between gap-1 mt-1 w-full">
                <span className="text-[10.5px] text-[var(--text-muted)] truncate whitespace-nowrap">
                  {preset.tag}{preset.supportsOAuth ? ' · 另支持订阅' : ''}
                </span>
                {isSelected && (
                  <span className="w-3.5 h-3.5 rounded-full bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] flex items-center justify-center shrink-0">
                    <Check className="w-2.5 h-2.5" />
                  </span>
                )}
              </div>
            </button>
          );
        })}
      </div>
    ) : (
      <div className="p-4 rounded-[var(--radius-md)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-center space-y-2">
        <p className="text-[var(--text-muted)] text-xs">
          未找到与「<span className="text-[var(--text-primary)] font-medium">{searchQuery}</span>」匹配的预设厂商
        </p>
        <button
          type="button"
          onClick={() => onSwitchToCustom(searchQuery)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 transition-opacity shadow-[var(--shadow-xs)] whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5 shrink-0" />
          <span>切换为「自定义端点 / Ollama」接入</span>
        </button>
      </div>
    )}

    {selectedPreset && (
      <div className="px-3 py-2 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="font-semibold text-[var(--text-primary)] text-xs whitespace-nowrap">
              已选厂商：{selectedPreset.name}
            </span>
            <span className="px-1.5 py-0.2 rounded text-[10px] bg-sky-50 dark:bg-sky-950/50 text-sky-700 dark:text-sky-300 border border-sky-200/60 dark:border-sky-800/60 font-medium whitespace-nowrap shrink-0">
              {selectedPreset.tag}
            </span>
          </div>
          <p className="text-[11px] text-[var(--text-muted)] truncate mt-0.5">{selectedPreset.description}</p>
        </div>
      </div>
    )}
  </div>
);

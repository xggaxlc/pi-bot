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
  <div className="flex items-center p-1 bg-zinc-100 rounded-xl">
    <button
      type="button"
      onClick={onSelectPresetMode}
      className={`flex-1 py-1.5 px-3 rounded-lg text-xs font-medium transition-all flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
        mode === 'preset' ? 'bg-white text-zinc-900 shadow-2xs' : 'text-zinc-600 hover:text-zinc-900'
      }`}
    >
      <Sparkles className="w-3.5 h-3.5 text-amber-500 shrink-0" />
      <span>主流官方厂商</span>
    </button>
    <button
      type="button"
      onClick={onSelectCustomMode}
      className={`flex-1 py-1.5 px-3 rounded-lg text-xs font-medium transition-all flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
        mode === 'custom' ? 'bg-white text-zinc-900 shadow-2xs' : 'text-zinc-600 hover:text-zinc-900'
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
  onSelectPreset: (preset: PresetProviderMeta) => void;
  onSwitchToCustom: (initialName?: string) => void;
}

export const PresetProviderSelector: React.FC<PresetProviderSelectorProps> = ({
  searchQuery,
  onSearchChange,
  filteredPresets,
  selectedPreset,
  onSelectPreset,
  onSwitchToCustom,
}) => (
  <div className="space-y-2.5">
    <div className="relative">
      <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
      <input
        type="text"
        value={searchQuery}
        onChange={(e) => onSearchChange(e.target.value)}
        placeholder="即时搜索厂商（如 DeepSeek, Claude, Gemini, 通义千问, Groq）..."
        className="w-full h-8 pl-8 pr-8 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-zinc-200 transition-all"
      />
      {searchQuery && (
        <button
          type="button"
          onClick={() => onSearchChange('')}
          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600 p-0.5"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>

    {filteredPresets.length > 0 ? (
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto p-0.5 border border-zinc-100 rounded-xl bg-zinc-50/50">
        {filteredPresets.map((preset) => {
          const isSelected = selectedPreset?.id === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              onClick={() => onSelectPreset(preset)}
              className={`text-left p-2 rounded-lg border transition-all flex flex-col justify-between ${
                isSelected
                  ? 'bg-white border-zinc-900 ring-1 ring-zinc-900 shadow-2xs'
                  : 'bg-white/80 border-zinc-200/80 hover:border-zinc-300 hover:bg-white'
              }`}
            >
              <div className="flex items-center justify-between gap-1 w-full">
                <span className="font-semibold text-zinc-900 text-xs truncate">{preset.name}</span>
                <span className="px-1 py-0.2 rounded text-[9.5px] bg-zinc-100 text-zinc-600 font-mono shrink-0 whitespace-nowrap">
                  {preset.id}
                </span>
              </div>
              <div className="flex items-center justify-between gap-1 mt-1 w-full">
                <span className="text-[10.5px] text-zinc-500 truncate whitespace-nowrap">{preset.tag}</span>
                {isSelected && (
                  <span className="w-3.5 h-3.5 rounded-full bg-zinc-900 text-white flex items-center justify-center shrink-0">
                    <Check className="w-2.5 h-2.5" />
                  </span>
                )}
              </div>
            </button>
          );
        })}
      </div>
    ) : (
      <div className="p-4 rounded-xl border border-dashed border-zinc-200 bg-zinc-50 text-center space-y-2">
        <p className="text-zinc-500 text-xs">
          未找到与「<span className="text-zinc-800 font-medium">{searchQuery}</span>」匹配的预设厂商
        </p>
        <button
          type="button"
          onClick={() => onSwitchToCustom(searchQuery)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 transition-colors shadow-2xs whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5 shrink-0" />
          <span>切换为「自定义端点 / Ollama」接入</span>
        </button>
      </div>
    )}

    {selectedPreset && (
      <div className="px-3 py-2 rounded-xl bg-zinc-50 border border-zinc-200/80 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="font-semibold text-zinc-900 text-xs whitespace-nowrap">
              已选厂商：{selectedPreset.name}
            </span>
            <span className="px-1.5 py-0.2 rounded text-[10px] bg-sky-50 text-sky-700 border border-sky-100 font-medium whitespace-nowrap shrink-0">
              {selectedPreset.tag}
            </span>
          </div>
          <p className="text-[11px] text-zinc-500 truncate mt-0.5">{selectedPreset.description}</p>
        </div>
      </div>
    )}
  </div>
);

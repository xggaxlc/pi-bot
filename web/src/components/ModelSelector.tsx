import React, { useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { ChevronUp, ChevronRight, Check, Sparkles, Cpu, Search, X } from 'lucide-react';
import { BotConfig, ModelInfo, ThinkingLevel } from '../types';

interface ModelSelectorProps {
  activeBot: BotConfig | null;
  availableModels: ModelInfo[];
  onUpdateBot: (botId: string, patch: Partial<BotConfig>) => Promise<void>;
}

/** Every level, weakest → strongest. Only used when a model does not report its own list. */
const THINKING_ORDER: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** id → label. The submenu is driven by what the model supports, this only names the entries. */
const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: 'Off (关闭推理)',
  minimal: 'Min',
  low: 'Low (标准)',
  medium: 'Medium (中等)',
  high: 'High (深度思考)',
  xhigh: 'XHigh',
  max: 'Max (极致推理)',
};

/**
 * Levels the model accepts, straight from the catalog (D30: the model is the only source of truth).
 * The full list is only a fallback for "no model object at all" — never for a model that reports nothing.
 */
const thinkingLevelsOf = (model: ModelInfo | undefined): ThinkingLevel[] =>
  model ? model.thinkingLevels : THINKING_ORDER;

/**
 * Same rule pi-ai applies server-side (`clampThinkingLevel`): the requested level if supported, else the
 * nearest *stronger* one, else the nearest weaker one, else the first supported level.
 */
const clampToModel = (level: ThinkingLevel, levels: ThinkingLevel[]): ThinkingLevel => {
  if (levels.includes(level)) return level;
  const from = THINKING_ORDER.indexOf(level);
  if (from === -1) return levels[0] ?? 'off';
  for (let i = from; i < THINKING_ORDER.length; i += 1) {
    if (levels.includes(THINKING_ORDER[i])) return THINKING_ORDER[i];
  }
  for (let i = from - 1; i >= 0; i -= 1) {
    if (levels.includes(THINKING_ORDER[i])) return THINKING_ORDER[i];
  }
  return levels[0] ?? 'off';
};

/** Default when the bot has no explicit level: the middle of the model's list, mirroring the backend. */
const middleLevel = (levels: ThinkingLevel[]): ThinkingLevel =>
  levels[Math.floor((levels.length - 1) / 2)] ?? 'medium';

export const ModelSelector: React.FC<ModelSelectorProps> = ({
  activeBot,
  availableModels = [],
  onUpdateBot,
}) => {
  const [searchQuery, setSearchQuery] = useState('');

  if (!activeBot) return null;

  const currentModelId = activeBot.model?.modelId || (availableModels[0]?.id ?? '默认模型');
  const currentModelObj = availableModels.find((m) => m.id === currentModelId);
  const currentModelName = currentModelObj?.name || currentModelId;
  const currentLevels = thinkingLevelsOf(currentModelObj);
  // What the model will really run at: `bot.yaml` may hold a level this model does not have.
  const requestedThinking = activeBot.thinkingLevel;
  const currentThinking = clampToModel(requestedThinking ?? middleLevel(currentLevels), currentLevels);
  const thinkingUnsupported = requestedThinking !== undefined && !currentLevels.includes(requestedThinking);

  /** Short form for the trigger and the selected row. `xhigh` used to fall through to "Low". */
  const formatThinkingLabel = (level: ThinkingLevel) => {
    switch (level) {
      case 'off':
        return 'Off';
      case 'minimal':
        return 'Min';
      case 'low':
        return 'Low';
      case 'medium':
        return 'Medium';
      case 'high':
        return 'High';
      case 'xhigh':
        return 'XHigh';
      case 'max':
        return 'Max';
      default:
        return level;
    }
  };

  const handleSelectModel = (modelId: string) => {
    const modelObj = availableModels.find((m) => m.id === modelId);
    if (!modelObj) return;
    onUpdateBot(activeBot.id, {
      model: { provider: modelObj.provider, modelId: modelObj.id },
    });
  };

  const handleSelectThinking = (level: ThinkingLevel) => {
    onUpdateBot(activeBot.id, {
      thinkingLevel: level,
    });
  };

  // 搜索过滤模型
  const filteredModels = availableModels.filter((m) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      m.name.toLowerCase().includes(q) ||
      m.provider.toLowerCase().includes(q) ||
      m.id.toLowerCase().includes(q)
    );
  });

  return (
    <DropdownMenu.Root onOpenChange={(open) => { if (!open) setSearchQuery(''); }}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 transition-colors select-none outline-none group cursor-pointer max-w-full"
        >
          <Cpu className="w-3.5 h-3.5 text-zinc-400 group-hover:text-zinc-600 flex-shrink-0" />
          <span className="font-semibold text-zinc-800 truncate max-w-[110px] xs:max-w-[150px] sm:max-w-[200px]">
            {currentModelName}
          </span>
          <span className="text-[11px] text-zinc-400 font-normal flex-shrink-0">
            {formatThinkingLabel(currentThinking)}
          </span>
          <ChevronUp className="w-3 h-3 text-zinc-400 group-hover:text-zinc-600 flex-shrink-0" />
        </button>
      </DropdownMenu.Trigger>

      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          sideOffset={8}
          collisionPadding={12}
          className="w-76 max-w-[calc(100vw-24px)] bg-white rounded-2xl shadow-xl border border-zinc-200 p-2 z-50 text-xs animate-in fade-in-50 zoom-in-95 outline-none select-none"
        >
          {/* 搜索框 */}
          <div className="relative mb-2">
            <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索模型 (如 claude, gemini, nova)..."
              className="w-full bg-zinc-50 border border-zinc-200 rounded-xl pl-8 pr-7 py-1.5 text-xs text-zinc-800 placeholder:text-zinc-400 outline-none focus:bg-white focus:border-zinc-300"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          {/* 标题 */}
          <div className="px-2 py-1 text-[11px] font-semibold text-zinc-400 uppercase tracking-wider flex items-center justify-between">
            <span>Model</span>
            {searchQuery && (
              <span className="font-normal lowercase text-[10px] text-zinc-400">
                找到 {filteredModels.length} 个
              </span>
            )}
          </div>

          {/* 模型列表 */}
          <div className="space-y-0.5 max-h-64 overflow-y-auto">
            {filteredModels.length === 0 ? (
              <div className="px-3 py-4 text-center text-zinc-400 text-xs">
                未找到匹配的模型
              </div>
            ) : (
              filteredModels.map((model) => {
                const isSelected = model.id === currentModelId;

                return (
                  <DropdownMenu.Sub key={model.id}>
                    <DropdownMenu.SubTrigger
                      onClick={() => handleSelectModel(model.id)}
                      className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-left cursor-pointer outline-none transition-colors ${
                        isSelected
                          ? 'bg-zinc-100 text-zinc-900 font-semibold'
                          : 'text-zinc-700 hover:bg-zinc-50'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="truncate">{model.name}</span>
                        {isSelected && (
                          <span className="text-[11px] text-zinc-400 font-normal">
                            {formatThinkingLabel(currentThinking)}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 text-zinc-400">
                        {isSelected && <Check className="w-3.5 h-3.5 text-zinc-800" />}
                        <ChevronRight className="w-3.5 h-3.5" />
                      </div>
                    </DropdownMenu.SubTrigger>

                    {/* 二级菜单：选择思考深度 */}
                    <DropdownMenu.Portal>
                      <DropdownMenu.SubContent
                        sideOffset={6}
                        className="w-44 bg-white rounded-2xl shadow-xl border border-zinc-200 p-1.5 z-50 text-xs animate-in fade-in-50 zoom-in-95 outline-none select-none"
                      >
                        <div className="px-3 py-1.5 text-[11px] font-semibold text-zinc-400 uppercase tracking-wider flex items-center gap-1">
                          <Sparkles className="w-3 h-3 text-amber-500" />
                          <span>思考深度</span>
                        </div>

                        {/* 该模型的真实档位；bot.yaml 里存的档位若不支持，明说实际会用哪个 */}
                        {isSelected && thinkingUnsupported && requestedThinking && (
                          <div className="mx-1 mb-1 rounded-lg bg-amber-50/80 border border-amber-200/70 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-800">
                            该模型不支持 {formatThinkingLabel(requestedThinking)}，实际使用{' '}
                            {formatThinkingLabel(currentThinking)}
                          </div>
                        )}

                        {thinkingLevelsOf(model).map((level) => {
                          const isLevelActive = isSelected && currentThinking === level;
                          return (
                            <DropdownMenu.Item
                              key={level}
                              onClick={() => {
                                handleSelectModel(model.id);
                                handleSelectThinking(level);
                              }}
                              className={`flex items-center justify-between px-3 py-1.5 rounded-xl cursor-pointer outline-none transition-colors ${
                                isLevelActive
                                  ? 'bg-zinc-100 text-zinc-900 font-semibold'
                                  : 'text-zinc-700 hover:bg-zinc-50'
                              }`}
                            >
                              <span>{THINKING_LABELS[level] ?? level}</span>
                              {isLevelActive && <Check className="w-3.5 h-3.5 text-zinc-800" />}
                            </DropdownMenu.Item>
                          );
                        })}
                      </DropdownMenu.SubContent>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Sub>
                );
              })
            )}
          </div>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
};

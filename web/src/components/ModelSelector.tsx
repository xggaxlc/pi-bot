import React, { useEffect, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { ChevronUp, ChevronDown, ChevronRight, Check, Sparkles, Cpu, Search, SlidersHorizontal, X } from 'lucide-react';
import { BotConfig, ModelInfo, ModelRef, ThinkingLevel } from '../types';
import { modelKey, modelLabel } from '../lib/modelIdentity';
import { buildMenuGroups } from '../lib/modelMenu';
import { useSlice } from '../store/useStore';
import { parseVisibleModels, VISIBLE_MODELS_SETTING } from '../../../src/contracts/model-visibility.js';
import {
  clampToModel,
  formatThinkingLabel,
  middleLevel,
  thinkingLevelsOf,
  THINKING_LABELS,
} from '../lib/modelThinking';
import {
  errorForScope,
  modelSelectorScope,
  pendingForScope,
  resolveModelSelectorState,
  selectionPatch,
  type ScopedError,
  type ScopedPending,
} from '../lib/modelSelectorState';

/** 一次模型 / 档位选择的回执：`ok: false` 时组件把乐观显示撤回去并把 `error` 写在菜单里。 */
export interface ModelSelectionResult {
  ok: boolean;
  error?: string;
}

interface ModelSelectorProps {
  activeBot: BotConfig | null;
  availableModels: ModelInfo[];
  /**
   * 选中一个模型 / 思考档。实现方（`ChatInputBar`）负责同时写 Bot 默认与**当前会话**的 `pi.agent`，
   * 回来告诉我们到底成没成 —— 这个回执是错的就不再乐观显示。
   */
  onSelectModel: (patch: { model?: ModelRef; thinkingLevel?: ThinkingLevel }) => Promise<ModelSelectionResult>;
  /** 当前会话实际在跑的模型（`liveState.model` = `pi.agent.model`）；没有会话 / 还没起来时是空。 */
  runtimeModel?: ModelRef | null;
  /** 当前会话实际用的思考档（`liveState.thinkingLevel`）。 */
  runtimeThinkingLevel?: ThinkingLevel | null;
  /** 当前会话 id：窗口换了，上一个窗口没回执的选择 / 报错就不能再显示。 */
  conversationId?: string | null;
  onManageModels?: () => void;
}

export const ModelSelector: React.FC<ModelSelectorProps> = ({
  activeBot,
  availableModels = [],
  onSelectModel,
  runtimeModel,
  runtimeThinkingLevel,
  conversationId,
  onManageModels,
}) => {
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedModelKey, setExpandedModelKey] = useState<string | null>(null);
  /**
   * 刚点、还没回执的那一次选择：先显示它，别出现「点完还是旧模型」而实际上已经切了。
   * 它带着**窗口归属**（Bot + 会话）：这个组件在切 Bot / 切会话时不卸载，不做归属判断的话 A 会话的选择
   * 会显示在 B 会话上，直到条件满足才消失。
   */
  const [pending, setPending] = useState<ScopedPending | null>(null);
  /** 请求失败时让用户看见原因（静默失败比显示错模型更糟）；同样按窗口归属。 */
  const [selectError, setSelectError] = useState<ScopedError | null>(null);
  const scope = modelSelectorScope(activeBot?.id, conversationId);
  // 切窗口时清掉属于上一个窗口的状态：归属判断已经保证不显示，这里连对象也不留（免得残留旧引用）。
  useEffect(() => {
    setPending(null);
    setSelectError(null);
  }, [scope]);
  const visibility = useSlice((state) => state.session.globalSettings[VISIBLE_MODELS_SETTING]);
  /** 全局默认模型 `model.default`（`provider/modelId`）：会话与 Bot 都没说自己用哪个时才是它。 */
  const globalDefault = useSlice((state) => state.session.globalSettings['model.default'] as string | undefined);

  // 实际模型追上 pending（服务端写完、SSE 把 `liveState` 推回来）时撤掉乐观值。
  const scopedPending = pendingForScope(pending, scope);
  const pendingModel = scopedPending?.model;
  const pendingThinking = scopedPending?.thinkingLevel;
  useEffect(() => {
    if (!pendingModel) return;
    if (
      resolveModelSelectorState({
        runtimeModel,
        runtimeThinkingLevel,
        availableModels,
        pending: { model: pendingModel, thinkingLevel: pendingThinking },
      }).pendingSettled
    ) {
      setPending(null);
    }
  }, [pendingModel, pendingThinking, runtimeModel, runtimeThinkingLevel, availableModels]);

  // `activeBot` 可能在切换 Bot 的瞬间为空：钩子必须先调，早退放在后面（hooks 顺序不能变）。
  if (!activeBot) return null;

  // Identity is the (provider, id) pair, not the bare id (C2/D122): two providers may declare the same id, and
  // `bot.yaml` stores the pair — matching on `id` alone saved the first provider no matter which option was clicked.
  // 显示口径（会话实际模型 → Bot 默认 → 全局默认 → 目录第一项）全在 `resolveModelSelectorState` 里，组件不自己推断。
  const state = resolveModelSelectorState({
    runtimeModel,
    runtimeThinkingLevel,
    botModel: activeBot.model,
    botThinkingLevel: activeBot.thinkingLevel,
    globalDefault,
    pending: scopedPending,
    availableModels,
  });
  const {
    currentModelKey,
    currentModelName,
    currentThinking,
    currentHasThinking,
    requestedThinking,
    thinkingUnsupported,
  } = state;

  /** 选择一次：先乐观显示，再等回执；失败就把乐观值撤掉并把原因留在菜单里。 */
  const applySelection = (patch: { model?: ModelRef; thinkingLevel?: ThinkingLevel }) => {
    // 只换档位时没有 `model`：乐观显示仍然需要「哪个模型 + 哪个新档」，用当前显示的那个。
    const model = patch.model ?? state.currentModelRef;
    if (model) setPending({ scope, model, thinkingLevel: patch.thinkingLevel ?? currentThinking });
    setSelectError(null);
    void (async () => {
      try {
        const result = await onSelectModel(patch);
        if (!result.ok) {
          // 会话那一侧没写进去：撤掉乐观值回到观察到的实际模型，别把界面留在假的新模型上。
          setPending(null);
          setSelectError({ scope, message: result.error ?? '切换失败' });
        } else if (result.error) {
          // 会话切成功了，只有 Bot 默认没保存：保留新显示（会话真的切了），只把原因说出来。
          setSelectError({ scope, message: result.error });
        }
      } catch (error) {
        setPending(null);
        setSelectError({ scope, message: error instanceof Error ? error.message : '切换失败' });
      }
    })();
  };

  const handleSelectModel = (model: ModelInfo) => {
    applySelection({ model: { provider: model.provider, modelId: model.id } });
  };

  const handleSelectModelAndThinking = (model: ModelInfo, level: ThinkingLevel) => {
    setExpandedModelKey(modelKey(model));
    applySelection(selectionPatch(model, level, requestedThinking));
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setSearchQuery('');
      // 打开弹窗时，如果当前选中的模型支持思考，默认纵向展开当前选中的模型；普通模型不展开
      setExpandedModelKey(currentHasThinking ? currentModelKey : null);
    }
    setOpen(nextOpen);
  };

  const handleModelClick = (model: ModelInfo) => {
    const key = modelKey(model);
    const levels = thinkingLevelsOf(model);
    const hasThinking = levels.length > 1;

    if (key !== currentModelKey) {
      handleSelectModel(model);
      // 普通模型点击直接选中，不展开；思考模型选中并展开
      setExpandedModelKey(hasThinking ? key : null);
    } else {
      // 点击已选中的模型：如果是思考模型则切换展开/折叠，普通模型不展开
      if (hasThinking) {
        setExpandedModelKey((prev) => (prev === key ? null : key));
      } else {
        setExpandedModelKey(null);
      }
    }
  };

  const handleToggleExpand = (e: React.MouseEvent, model: ModelInfo) => {
    e.stopPropagation();
    const key = modelKey(model);
    setExpandedModelKey((prev) => (prev === key ? null : key));
  };

  // 可见性过滤（设置里的勾选）先于分组与搜索：隐藏的模型不进菜单，但目录、当前会话与模型解析不受影响。
  // 唯一的例外是当前会话正在用的模型 —— 它永远在列表里（见 `buildMenuGroups`）。
  const allowed = parseVisibleModels(visibility);
  const modelGroups = buildMenuGroups(availableModels, searchQuery, allowed, currentModelKey);
  const matchCount = modelGroups.reduce((total, group) => total + group.models.length, 0);

  return (
    <DropdownMenu.Root open={open} onOpenChange={handleOpenChange}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors select-none outline-none group cursor-pointer max-w-full"
        >
          <Cpu className="w-3.5 h-3.5 text-[var(--text-muted)] group-hover:text-[var(--text-secondary)] shrink-0" />
          <span className="font-semibold text-[var(--text-primary)] truncate max-w-[110px] xs:max-w-[150px] sm:max-w-[200px]">
            {currentModelName}
          </span>
          {currentHasThinking && (
            <span className="text-[11px] text-[var(--text-muted)] font-normal shrink-0">
              {formatThinkingLabel(currentThinking)}
            </span>
          )}
          <ChevronUp
            className={`w-3 h-3 text-[var(--text-muted)] group-hover:text-[var(--text-secondary)] shrink-0 transition-transform duration-150 ${
              open ? 'rotate-180' : ''
            }`}
          />
        </button>
      </DropdownMenu.Trigger>

      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          sideOffset={8}
          collisionPadding={12}
          className="w-80 max-w-[calc(100vw-24px)] bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-2xl shadow-[var(--shadow-lg)] border border-[var(--border-subtle)] p-2 z-50 text-xs data-[state=open]:animate-popover-in data-[state=closed]:animate-popover-out data-[state=closed]:pointer-events-none outline-none select-none flex flex-col"
        >
          {/* 搜索框 */}
          <div className="relative mb-2 shrink-0">
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 shrink-0 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索模型 (如 claude, gemini, nova)..."
              className="w-full bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-xl pl-8 pr-7 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--border-strong)] transition-colors"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key !== 'Escape') e.stopPropagation();
              }}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="清空搜索"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] p-0.5 cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          {errorForScope(selectError, scope) && (
            <div
              role="alert"
              className="mb-1.5 shrink-0 rounded-xl border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] leading-relaxed text-rose-700 dark:text-rose-300"
            >
              {errorForScope(selectError, scope)}
            </div>
          )}

          {/* 标题 */}
          <div className="px-2 py-1 text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider flex items-center justify-between shrink-0 select-none">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="truncate">模型与思考深度</span>
              {searchQuery && (
                <span className="font-normal lowercase text-[10px] text-[var(--text-muted)] shrink-0">
                  ({matchCount})
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => handleOpenChange(false)}
              className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] font-medium normal-case tracking-normal cursor-pointer py-0.5 px-1.5 rounded hover:bg-[var(--bg-hover)] transition-colors shrink-0 whitespace-nowrap"
            >
              完成
            </button>
          </div>

          {/* 模型列表 */}
          <div className="space-y-1 max-h-[min(380px,calc(100vh-180px))] overflow-y-auto overscroll-contain pr-0.5 mt-1">
            {modelGroups.length === 0 ? (
              <div className="px-3 py-6 text-center text-[var(--text-muted)] text-xs">
                {allowed !== null && allowed.size === 0 ? '暂无勾选显示的模型' : '未找到匹配的模型'}
              </div>
            ) : (
              modelGroups.map((group) => (
                <DropdownMenu.Group
                  key={group.provider}
                  aria-label={group.label}
                  className="space-y-1 border-t border-[var(--border-subtle)] pt-2 first:border-t-0 first:pt-0"
                >
                  {/* title 放原始 provider id：preset 外的厂商标题是加工过的（`Team Gateway`），排查时要能对上 id。 */}
                  <DropdownMenu.Label
                    title={group.provider}
                    className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]"
                  >
                    {group.label}
                  </DropdownMenu.Label>
                  {group.models.map((model) => {
                    const key = modelKey(model);
                    const isSelected = key === currentModelKey;
                    const isExpanded = expandedModelKey === key;
                    const modelLevels = thinkingLevelsOf(model);
                    const hasThinking = modelLevels.length > 1;
                    const activeLevel = isSelected
                      ? currentThinking
                      : clampToModel(requestedThinking ?? middleLevel(modelLevels), modelLevels);

                    return (
                      <div
                        key={key}
                        className={`rounded-xl border transition-all duration-150 overflow-hidden ${
                          isSelected
                            ? 'bg-[var(--bg-active)] border-[var(--border-strong)]'
                            : isExpanded
                            ? 'bg-[var(--bg-surface)] border-[var(--border-subtle)]'
                            : 'bg-transparent border-transparent hover:bg-[var(--bg-hover)] hover:border-[var(--border-subtle)]'
                        }`}
                      >
                        {/* 卡片头部行：模型名称与展开箭头 */}
                        <div
                          className="flex items-center justify-between w-full px-2.5 py-2 cursor-pointer select-none group"
                          onClick={() => handleModelClick(model)}
                        >
                          <div className="flex items-center gap-2 min-w-0 flex-1 mr-1">
                              <span
                                className={`truncate text-xs ${
                                  isSelected ? 'font-semibold text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'
                                }`}
                                // Two providers may expose the same model name; the id's provider prefix is what tells
                                // them apart (`Grok 4.7（cpa）` vs `Grok 4.7（grok）`). The `provider` field cannot do it:
                                // it is `magpie-local` for both in the reported data (C2/D122).
                                title={model.id}
                              >
                                {modelLabel(model)}
                              </span>
                            {isSelected && hasThinking && (
                              <span className="text-[10px] px-1.5 py-0.2 rounded bg-[var(--bg-surface-2)] text-[var(--text-secondary)] font-medium whitespace-nowrap shrink-0">
                                {formatThinkingLabel(currentThinking)}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-1 shrink-0 whitespace-nowrap">
                            {isSelected && <Check className="w-3.5 h-3.5 text-[var(--accent-brand)] shrink-0 mr-0.5" />}
                            {hasThinking && (
                              <button
                                type="button"
                                onClick={(e) => handleToggleExpand(e, model)}
                                className="p-1 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-2)] transition-colors cursor-pointer"
                                title={isExpanded ? '收起思考深度' : '展开思考深度'}
                              >
                                <ChevronDown
                                  className={`w-3.5 h-3.5 shrink-0 transition-transform duration-200 ${
                                    isExpanded ? 'rotate-180 text-[var(--text-primary)]' : ''
                                  }`}
                                />
                              </button>
                            )}
                          </div>
                        </div>

                        {/* 内联折叠展开区：思考深度选项 */}
                        {hasThinking && isExpanded && (
                          <div className="px-2.5 pt-1.5 pb-2.5 border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface)_80%,transparent)] animate-in fade-in">
                            {/* 提示：若所请求的思考等级不被支持 */}
                            {isSelected && thinkingUnsupported && requestedThinking && (
                              <div className="mb-2 rounded-lg bg-amber-500/10 border border-amber-500/25 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-700 dark:text-amber-300">
                                当前模型不支持 <span className="font-semibold">{formatThinkingLabel(requestedThinking)}</span>，实际使用{' '}
                                <span className="font-semibold">{formatThinkingLabel(currentThinking)}</span>
                              </div>
                            )}

                            {/* 标题说明 */}
                            <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)] mb-1.5 select-none">
                              <div className="flex items-center gap-1">
                                <Sparkles className="w-3 h-3 text-amber-500 shrink-0" />
                                <span className="whitespace-nowrap shrink-0">思考深度</span>
                              </div>
                              {isSelected && (
                                <span className="text-[10.5px] text-[var(--text-muted)] whitespace-nowrap shrink-0">
                                  {THINKING_LABELS[currentThinking] ?? currentThinking}
                                </span>
                              )}
                            </div>

                            {/* 胶囊药丸组 Pill Group */}
                            <div className="flex flex-wrap gap-1.5">
                              {modelLevels.map((level) => {
                                const isLevelActive = isSelected && activeLevel === level;
                                return (
                                  <button
                                    key={level}
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleSelectModelAndThinking(model, level);
                                    }}
                                    title={THINKING_LABELS[level] ?? level}
                                    className={`px-2.5 py-1 rounded-lg text-[11px] whitespace-nowrap shrink-0 cursor-pointer transition-all duration-150 ${
                                      isLevelActive
                                        ? 'bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] shadow-xs font-semibold'
                                        : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:bg-[var(--bg-active)]'
                                    }`}
                                  >
                                    {formatThinkingLabel(level)}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </DropdownMenu.Group>
              ))
            )}
          </div>
          {onManageModels && (
            <div className="mt-1.5 pt-1.5 border-t border-[var(--border-subtle)] shrink-0">
              <DropdownMenu.Item
                onSelect={() => {
                  handleOpenChange(false);
                  onManageModels();
                }}
                className="flex items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-xs font-medium text-[var(--text-secondary)] cursor-pointer outline-none transition-colors data-[highlighted]:bg-[var(--bg-hover)] data-[highlighted]:text-[var(--text-primary)]"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <SlidersHorizontal className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                  <span className="truncate">管理显示模型</span>
                </span>
                <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
              </DropdownMenu.Item>
            </div>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
};

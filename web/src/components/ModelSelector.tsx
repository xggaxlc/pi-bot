import React, { useEffect, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { ChevronUp, ChevronRight, Cpu, SlidersHorizontal } from 'lucide-react';
import { BotConfig, ModelInfo, ModelRef, ThinkingLevel } from '../types';
import { disambiguateModelItems, modelKey, modelLabel, modelTag } from '../lib/modelIdentity';
import { buildMenuGroups } from '../lib/modelMenu';
import { useSlice } from '../store/useStore';
import { useI18n } from '../lib/i18n';
import { parseVisibleModels, VISIBLE_MODELS_SETTING } from '../../../src/contracts/model-visibility.js';
import {
  clampToModel,
  formatThinkingLabel,
  getThinkingLabel,
  middleLevel,
  thinkingLevelsOf,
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
import { ModelPickerPanel, type ModelPickerGroup, type ModelPickerItem } from './ModelPickerPanel';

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
  const { t } = useI18n();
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
          setSelectError({ scope, message: result.error ?? t('chat.input.switchFailed') });
        } else if (result.error) {
          // 会话切成功了，只有 Bot 默认没保存：保留新显示（会话真的切了），只把原因说出来。
          setSelectError({ scope, message: result.error });
        }
      } catch (error) {
        setPending(null);
        setSelectError({ scope, message: error instanceof Error ? error.message : t('dialogs.modelSelector.switchFailed') });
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

  const modelByKey = new Map<string, ModelInfo>();
  const pickerGroups: ModelPickerGroup[] = modelGroups.map((group) => ({
    id: group.provider,
    label: group.label,
    labelTitle: group.provider,
    items: disambiguateModelItems(
      group.models.map((model): ModelPickerItem => {
      const key = modelKey(model);
      modelByKey.set(key, model);
      const isSelected = key === currentModelKey;
      const modelLevels = thinkingLevelsOf(model);
      const hasThinking = modelLevels.length > 1;
      const activeLevel = isSelected
        ? currentThinking
        : clampToModel(requestedThinking ?? middleLevel(modelLevels), modelLevels);

      return {
        key,
        label: modelLabel(model),
        meta: modelTag(model),
        // Two providers may expose the same model name; keep the full id in tooltip and show the
        // channel prefix as a compact right-hand badge only when the label doesn't already carry it.
        title: model.id,
        badge: isSelected && hasThinking ? formatThinkingLabel(currentThinking) : undefined,
        activeThinkingValue: activeLevel,
        selectedThinkingLabel: isSelected ? getThinkingLabel(currentThinking) : undefined,
        thinkingOptions: hasThinking
          ? modelLevels.map((level) => ({
              value: level,
              label: formatThinkingLabel(level),
              title: getThinkingLabel(level),
            }))
          : undefined,
        thinkingWarning:
          isSelected && thinkingUnsupported && requestedThinking ? (
            <div className="mb-2 rounded-[var(--radius-md)] bg-amber-500/10 border border-amber-500/25 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-700 dark:text-amber-300">
              {t('dialogs.modelSelector.unsupported', { requested: formatThinkingLabel(requestedThinking), effective: formatThinkingLabel(currentThinking) })}
            </div>
          ) : undefined,
      };
      }),
      (item) => modelByKey.get(item.key)?.id ?? item.title ?? '',
    ),
  }));

  const trigger = (
    <button
      type="button"
      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors select-none outline-none group cursor-pointer min-w-0 max-w-full"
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
  );

  return (
    <ModelPickerPanel
      trigger={trigger}
      open={open}
      onOpenChange={handleOpenChange}
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      matchCount={matchCount}
      errorMessage={errorForScope(selectError, scope)}
      groups={pickerGroups}
      selectedKey={currentModelKey}
      expandedKey={expandedModelKey}
      onItemClick={(item) => {
        const model = modelByKey.get(item.key);
        if (model) handleModelClick(model);
      }}
      onToggleExpand={(e, item) => {
        const model = modelByKey.get(item.key);
        if (model) handleToggleExpand(e, model);
      }}
      onSelectThinking={(item, level) => {
        const model = modelByKey.get(item.key);
        if (model) handleSelectModelAndThinking(model, level as ThinkingLevel);
      }}
      emptyMessage={allowed !== null && allowed.size === 0 ? t('dialogs.modelSelector.emptyVisible') : t('dialogs.modelSelector.emptyMatch')}
      footer={
        onManageModels ? (
          <DropdownMenu.Item
            onSelect={() => {
              handleOpenChange(false);
              onManageModels();
            }}
            className="flex items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 py-2 text-xs font-medium text-[var(--text-secondary)] cursor-pointer outline-none transition-colors data-[highlighted]:bg-[var(--bg-hover)] data-[highlighted]:text-[var(--text-primary)]"
          >
            <span className="flex items-center gap-2 min-w-0">
              <SlidersHorizontal className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
              <span className="truncate">{t('dialogs.modelSelector.manageVisible')}</span>
            </span>
            <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
          </DropdownMenu.Item>
        ) : undefined
      }
    />
  );
};

import React, { useMemo, useState } from 'react';
import { Bot, ChevronUp, Cpu, Loader2, RefreshCw } from 'lucide-react';
import { ModelPickerPanel, type ModelPickerGroup, type ModelPickerItem } from '../../components/ModelPickerPanel';
import { formatAcpPlatformLabel } from '../../lib/acpLabel';
import { formatAcpModelMultiplier } from '../../lib/acpModelMeta';
import {
  resolveThinkingValue,
  type AcpAgentStatus,
  type AcpOptionChoiceView,
  type BotConfig,
} from '../../types';
import { matchAcpModel, pinnedAcpModelName } from '../../../../src/contracts/acp-model-identity.js';
import { useI18n } from '../../lib/i18n';

const ACP_DEFAULT_MODEL_KEY = '__acp_default__';

export interface AcpDirectControlsProps {
  activeBot: BotConfig;
  linkedAcpAgent?: AcpAgentStatus;
  probing?: boolean;
  onUpdateBot: (botId: string, patch: Partial<BotConfig>) => Promise<void>;
  onRefreshModels?: () => void;
  onOpenAcpSettings?: () => void;
}

export const AcpDirectControls: React.FC<AcpDirectControlsProps> = ({
  activeBot,
  linkedAcpAgent,
  probing = false,
  onUpdateBot,
  onRefreshModels,
  onOpenAcpSettings,
}) => {
  const { t } = useI18n();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  const platformId = activeBot.acpAgentId?.trim() || '';
  const displayName = linkedAcpAgent?.name || platformId || 'ACP';
  const compactPlatform = formatAcpPlatformLabel(platformId) || displayName;
  const models = linkedAcpAgent?.models ?? [];
  const agentThinkingLevels = linkedAcpAgent?.thinkingLevels ?? [];
  const currentModel = activeBot.acpModel?.trim() ?? '';
  const currentThinking = activeBot.acpThinkingLevel ?? '';
  const defaultModel = linkedAcpAgent?.defaultModel?.trim() ?? '';
  const initialModel = linkedAcpAgent?.initialModel?.trim() ?? '';
  const pinnedName = pinnedAcpModelName(activeBot);
  // 智能体的模型 id 会改指别的模型：先按选中时的名字对，和服务端执行用同一条规则。
  const matched = pinnedName ? matchAcpModel(models, currentModel, pinnedName) : undefined;
  const unavailable = Boolean(pinnedName) && models.length > 0 && !matched?.exact;
  // 「账号默认模型」实际会落到 defaultModel、其次 initialModel（与 resolveAcpBotModelAndThinking 同源）；
  // 展开这一行的思考档位时不能用当前显式模型来算（#1005）。
  const defaultTargetModel = defaultModel || initialModel;
  const explicitModel = matched?.id || currentModel;
  const effectiveModel = explicitModel || defaultTargetModel;
  const hasAnyModelThinking = models.some((m) => (m.thinkingLevels?.length ?? 0) > 0);
  const hasAnyOptions =
    models.length > 0 ||
    agentThinkingLevels.length > 0 ||
    hasAnyModelThinking ||
    Boolean(currentModel) ||
    Boolean(currentThinking);
  const isInitialLoading = probing && !hasAnyOptions;

  const availableModels = useMemo(() => {
    if (!currentModel || pinnedName || models.some((m) => m.id === currentModel)) return models;
    return [{ id: currentModel, name: currentModel }, ...models];
  }, [models, currentModel, pinnedName]);

  const thinkingLevelsFor = (
    modelId: string,
  ): { levels: readonly AcpOptionChoiceView[]; knownEmpty: boolean } => {
    if (!modelId) {
      return { levels: agentThinkingLevels, knownEmpty: false };
    }
    const match = availableModels.find((m) => m.id === modelId);
    if (match?.thinkingLevels !== undefined) {
      return { levels: match.thinkingLevels, knownEmpty: match.thinkingLevels.length === 0 };
    }
    return { levels: agentThinkingLevels, knownEmpty: false };
  };

  const selectedModelItem = availableModels.find((m) => m.id === (matched?.id ?? currentModel));
  const selectedModelLabel =
    pinnedName ??
    (selectedModelItem ? selectedModelItem.name || selectedModelItem.id : t('chat.acp.defaultModel'));

  const selectedModelThinking = thinkingLevelsFor(effectiveModel);
  const selectedResolvedThinking =
    currentThinking && selectedModelThinking.levels.length > 0
      ? resolveThinkingValue(currentThinking, selectedModelThinking.levels) ?? currentThinking
      : selectedModelThinking.knownEmpty
        ? ''
        : currentThinking;
  const selectedThinkingObj = selectedResolvedThinking
    ? selectedModelThinking.levels.find((t) => t.id === selectedResolvedThinking)
    : undefined;
  const selectedThinkingLabel = selectedResolvedThinking
    ? selectedThinkingObj?.name || selectedResolvedThinking
    : '';

  // 所选模型暂不可用时不勾选任何一项，用户点同 id 的新模型才算改选。
  const selectedKey = unavailable ? '' : (matched?.id ?? currentModel) || ACP_DEFAULT_MODEL_KEY;

  const query = searchQuery.trim().toLowerCase();
  const filteredModels = query
    ? availableModels.filter(
        (m) => m.name.toLowerCase().includes(query) || m.id.toLowerCase().includes(query),
      )
    : availableModels;

  const buildItemThinkingProps = (key: string) => {
    const modelId = key === ACP_DEFAULT_MODEL_KEY ? defaultTargetModel : key;
    const { levels, knownEmpty } = thinkingLevelsFor(modelId);
    const isSelected = key === selectedKey;

    if (levels.length === 0) {
      if (!knownEmpty && isSelected && currentThinking) {
        return {
          badge: currentThinking,
          activeThinkingValue: currentThinking,
          selectedThinkingLabel: currentThinking,
          thinkingOptions: [
            { value: '', label: t('chat.acp.defaultThinking') },
            { value: currentThinking, label: currentThinking },
          ],
        };
      }
      return {
        badge: undefined,
        activeThinkingValue: '',
        selectedThinkingLabel: undefined,
        thinkingOptions: undefined,
      };
    }

    const resolved = currentThinking ? resolveThinkingValue(currentThinking, levels) : undefined;
    const isDirect =
      !currentThinking ||
      levels.some((t) => t.id.toLowerCase() === currentThinking.toLowerCase());
    const effective = currentThinking ? (resolved ?? currentThinking) : '';
    const effectiveObj = effective ? levels.find((t) => t.id === effective) : undefined;
    const effectiveLabel = effective ? effectiveObj?.name || effective : '';
    const unsupported = isSelected && Boolean(currentThinking) && !isDirect;

    return {
      badge: isSelected && effectiveLabel ? effectiveLabel : undefined,
      activeThinkingValue: isSelected ? effective : '',
      selectedThinkingLabel: isSelected ? effectiveLabel || t('chat.acp.defaultThinking') : undefined,
      thinkingOptions: [
        { value: '', label: t('chat.acp.defaultThinking') },
        ...levels.map((opt) => ({ value: opt.id, label: opt.name || opt.id })),
      ],
      thinkingWarning: unsupported ? (
        <div className="mb-2 rounded-[var(--radius-md)] bg-amber-500/10 border border-amber-500/25 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-700 dark:text-amber-300">
          {t('chat.acp.unsupportedPrefix')}<span className="font-semibold">{currentThinking}</span>
          {resolved ? (
            <>
              {t('chat.acp.unsupportedActual')}<span className="font-semibold">{effectiveLabel}</span>
            </>
          ) : (
            <>{t('chat.acp.unsupportedFallback')}</>
          )}
        </div>
      ) : undefined,
    };
  };

  const pickerGroups: ModelPickerGroup[] = [];
  if (!query || '账号默认模型 帳號預設模型 account default'.includes(query)) {
    pickerGroups.push({
      id: 'acp-default',
      items: [
        {
          key: ACP_DEFAULT_MODEL_KEY,
          label: t('chat.acp.defaultModel'),
          title: t('chat.acp.defaultModelHint'),
          ...buildItemThinkingProps(ACP_DEFAULT_MODEL_KEY),
        },
      ],
    });
  }
  if (filteredModels.length > 0) {
    pickerGroups.push({
      id: 'acp-models',
      label: displayName,
      labelTitle: linkedAcpAgent?.id ?? displayName,
      items: filteredModels.map((m) => {
        const meta = formatAcpModelMultiplier(m.description);
        return {
          key: m.id,
          label: m.name || m.id,
          title: m.description ? `${m.id} · ${m.description}` : m.id,
          ...(meta ? { meta } : {}),
          ...buildItemThinkingProps(m.id),
        };
      }),
    });
  }

  const selectedItemHasThinking =
    selectedModelThinking.levels.length > 0 ||
    (!selectedModelThinking.knownEmpty && Boolean(currentThinking));

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setSearchQuery('');
      setExpandedKey(selectedItemHasThinking ? selectedKey : null);
    }
    setPickerOpen(nextOpen);
  };

  const handleItemClick = (item: ModelPickerItem) => {
    const nextModel = item.key === ACP_DEFAULT_MODEL_KEY ? '' : item.key;
    const itemHasThinking = Boolean(item.thinkingOptions && item.thinkingOptions.length > 1);
    if (item.key !== selectedKey) {
      void onUpdateBot(activeBot.id, { acpModel: nextModel });
      setExpandedKey(itemHasThinking ? item.key : null);
    } else if (itemHasThinking) {
      setExpandedKey((prev) => (prev === item.key ? null : item.key));
    } else {
      setExpandedKey(null);
    }
  };

  const handleToggleExpand = (e: React.MouseEvent, item: ModelPickerItem) => {
    e.stopPropagation();
    setExpandedKey((prev) => (prev === item.key ? null : item.key));
  };

  const handleSelectThinking = (item: ModelPickerItem, thinkingValue: string) => {
    const nextModel = item.key === ACP_DEFAULT_MODEL_KEY ? '' : item.key;
    const patch: Partial<BotConfig> = { acpThinkingLevel: thinkingValue };
    if (item.key !== selectedKey) {
      patch.acpModel = nextModel;
    }
    setExpandedKey(item.key);
    void onUpdateBot(activeBot.id, patch);
  };

  return (
    <div className="flex items-center gap-1.5 min-w-0 flex-nowrap">
      <button
        type="button"
        onClick={onOpenAcpSettings}
        aria-label={`${displayName}${t('chat.acp.manageHint')}`}
        title={`${displayName}${t('chat.acp.manageHint')}`}
        className="inline-flex items-center gap-1 px-2 py-1 rounded-full border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--accent-brand)_10%,transparent)] text-[11px] font-medium text-[var(--accent-brand)] hover:opacity-90 shrink-0 sm:shrink sm:max-w-[160px] min-w-0 cursor-pointer"
      >
        <Bot className="w-3 h-3 shrink-0" />
        <span className="sm:hidden max-w-[96px] truncate">{compactPlatform}</span>
        <span className="hidden sm:inline truncate">{displayName}</span>
      </button>

      {linkedAcpAgent?.needsAuth ? (
        <button
          type="button"
          onClick={onOpenAcpSettings}
          className="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/30 text-[10.5px] font-medium text-amber-700 dark:text-amber-300 hover:opacity-90 cursor-pointer shrink-0"
        >
          {t('chat.acp.authorize')}
        </button>
      ) : isInitialLoading ? (
        <span
          className="inline-flex items-center justify-center w-6 h-6 text-[var(--text-muted)] shrink-0"
          role="status"
          aria-label={t('chat.acp.syncing')}
          title={t('chat.acp.syncing')}
        >
          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
        </span>
      ) : (
        (hasAnyOptions || onRefreshModels) && (
          <ModelPickerPanel
            open={pickerOpen}
            onOpenChange={handleOpenChange}
            showSearch={availableModels.length >= 6}
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            searchPlaceholder={t('chat.acp.searchPlaceholder')}
            matchCount={filteredModels.length}
            groups={pickerGroups}
            selectedKey={selectedKey}
            expandedKey={expandedKey}
            onItemClick={handleItemClick}
            onToggleExpand={handleToggleExpand}
            onSelectThinking={handleSelectThinking}
            emptyMessage={t('chat.acp.empty')}
            headerExtra={
              onRefreshModels ? (
                <button
                  type="button"
                  onClick={onRefreshModels}
                  disabled={probing}
                  aria-label={t('chat.acp.refresh')}
                  title={t('chat.acp.refresh')}
                  className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 transition-colors cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${probing ? 'animate-spin' : ''}`} />
                </button>
              ) : undefined
            }
            trigger={
              <button
                type="button"
                aria-label={t('chat.acp.triggerTitle')}
                className="inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1 rounded-full text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors select-none outline-none group cursor-pointer min-w-0 max-w-full"
              >
                <Cpu className="w-3.5 h-3.5 text-[var(--text-muted)] group-hover:text-[var(--text-secondary)] shrink-0" />
                <span className="min-w-0 font-semibold text-[var(--text-primary)] truncate sm:max-w-[200px]">
                  {selectedModelLabel}
                </span>
                {selectedThinkingLabel && (
                  <span className="text-[11px] text-[var(--text-muted)] font-normal shrink-0">
                    {selectedThinkingLabel}
                  </span>
                )}
                {probing && (
                  <Loader2
                    className="w-3 h-3 text-[var(--text-muted)] animate-spin shrink-0"
                    aria-label={t('chat.acp.syncing')}
                  />
                )}
                <ChevronUp
                  className={`w-3 h-3 text-[var(--text-muted)] group-hover:text-[var(--text-secondary)] shrink-0 transition-transform duration-150 ${
                    pickerOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>
            }
          />
        )
      )}
    </div>
  );
};

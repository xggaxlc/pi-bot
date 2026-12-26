import React from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { ChevronDown, Check, Sparkles, Search, X } from 'lucide-react';
import { useI18n } from '../lib/i18n';

export interface ModelPickerThinkingOption {
  value: string;
  label: string;
  title?: string;
}

export interface ModelPickerItem {
  key: string;
  label: string;
  title?: string;
  meta?: string;
  badge?: string;
  /** 面板展开时高亮的思考档位值（未选中模型也可显示预览档位）。 */
  activeThinkingValue?: string;
  thinkingOptions?: readonly ModelPickerThinkingOption[];
  selectedThinkingLabel?: string;
  thinkingWarning?: React.ReactNode;
}

export interface ModelPickerGroup {
  id: string;
  label?: string;
  labelTitle?: string;
  items: readonly ModelPickerItem[];
}

export interface ModelPickerPanelProps {
  trigger: React.ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  headerExtra?: React.ReactNode;
  showSearch?: boolean;
  searchQuery?: string;
  onSearchQueryChange?: (query: string) => void;
  searchPlaceholder?: string;
  matchCount?: number;
  errorMessage?: string | null;
  groups: readonly ModelPickerGroup[];
  selectedKey: string;
  expandedKey: string | null;
  onItemClick: (item: ModelPickerItem) => void;
  onToggleExpand: (e: React.MouseEvent, item: ModelPickerItem) => void;
  onSelectThinking: (item: ModelPickerItem, thinkingValue: string) => void;
  emptyMessage?: string;
  footer?: React.ReactNode;
}

export const ModelPickerPanel: React.FC<ModelPickerPanelProps> = ({
  trigger,
  open,
  onOpenChange,
  title,
  headerExtra,
  showSearch = true,
  searchQuery = '',
  onSearchQueryChange,
  searchPlaceholder,
  matchCount,
  errorMessage,
  groups,
  selectedKey,
  expandedKey,
  onItemClick,
  onToggleExpand,
  onSelectThinking,
  emptyMessage,
  footer,
}) => {
  const { t } = useI18n();
  const resolvedTitle = title ?? t('dialogs.modelPicker.title');
  const resolvedPlaceholder = searchPlaceholder ?? t('dialogs.modelPicker.searchPlaceholder');
  const resolvedEmpty = emptyMessage ?? t('dialogs.modelPicker.empty');
  return (
    <DropdownMenu.Root open={open} onOpenChange={onOpenChange}>
      <DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>

      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          sideOffset={8}
          collisionPadding={12}
          className="w-80 max-w-[calc(100vw-24px)] bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-lg)] shadow-[var(--shadow-lg)] border border-[var(--border-subtle)] p-2 z-50 text-xs data-[state=open]:animate-popover-in data-[state=closed]:animate-popover-out data-[state=closed]:pointer-events-none outline-none select-none flex flex-col"
        >
          {/* 搜索框 */}
          {showSearch && onSearchQueryChange && (
            <div className="relative mb-2 shrink-0">
              <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 shrink-0 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => onSearchQueryChange(e.target.value)}
                placeholder={resolvedPlaceholder}
                className="w-full bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-[var(--radius-md)] pl-8 pr-7 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--border-strong)] transition-colors"
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  if (e.key !== 'Escape') e.stopPropagation();
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => onSearchQueryChange('')}
                  aria-label={t('dialogs.modelPicker.clearAria')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] p-0.5 cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="mb-1.5 shrink-0 rounded-[var(--radius-md)] border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] leading-relaxed text-rose-700 dark:text-rose-300"
            >
              {errorMessage}
            </div>
          )}

          {/* 标题 */}
          <div className="px-2 py-1 text-[11px] font-medium text-[var(--text-muted)] flex items-center justify-between gap-2 shrink-0 select-none">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="truncate">{resolvedTitle}</span>
              {searchQuery && matchCount !== undefined && (
                <span className="font-normal lowercase text-[10px] text-[var(--text-muted)] shrink-0">
                  ({matchCount})
                </span>
              )}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {headerExtra}
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] font-medium normal-case tracking-normal cursor-pointer py-0.5 px-1.5 rounded hover:bg-[var(--bg-hover)] transition-colors shrink-0 whitespace-nowrap"
              >
                {t('dialogs.modelPicker.done')}
              </button>
            </div>
          </div>

          {/* 模型列表 */}
          <div className="space-y-1 max-h-[min(380px,calc(100vh-180px))] overflow-y-auto overscroll-contain pr-0.5 mt-1">
            {groups.length === 0 ? (
              <div className="px-3 py-6 text-center text-[var(--text-muted)] text-xs">
                {resolvedEmpty}
              </div>
            ) : (
              groups.map((group) => (
                <DropdownMenu.Group
                  key={group.id}
                  aria-label={group.label ?? group.id}
                  className="space-y-1 border-t border-[var(--border-subtle)] pt-2 first:border-t-0 first:pt-0"
                >
                  {group.label && (
                    <DropdownMenu.Label
                      title={group.labelTitle ?? group.label}
                      className="px-2.5 pb-1 text-[11px] font-medium text-[var(--text-muted)]"
                    >
                      {group.label}
                    </DropdownMenu.Label>
                  )}
                  {group.items.map((item) => {
                    const isSelected = item.key === selectedKey;
                    const isExpanded = expandedKey === item.key;
                    const thinkingOptions = item.thinkingOptions ?? [];
                    const hasThinking = thinkingOptions.length > 1;

                    return (
                      <div
                        key={item.key}
                        className={`rounded-[var(--radius-md)] border transition-all duration-150 overflow-hidden ${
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
                          onClick={() => onItemClick(item)}
                        >
                          <div className="flex items-center gap-2 min-w-0 flex-1 mr-1">
                            <span
                              className={`truncate text-xs ${
                                isSelected ? 'font-semibold text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'
                              }`}
                              title={item.title ?? item.label}
                            >
                              {item.label}
                            </span>
                            {isSelected && item.badge && (
                              <span className="text-[10px] px-1.5 py-0.2 rounded bg-[var(--bg-surface-2)] text-[var(--text-secondary)] font-medium whitespace-nowrap shrink-0">
                                {item.badge}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-1 shrink-0 whitespace-nowrap">
                            {item.meta && (
                              <span
                                title={item.meta}
                                className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-surface-2)] text-[var(--text-muted)] whitespace-nowrap shrink-0 max-w-[110px] truncate"
                              >
                                {item.meta}
                              </span>
                            )}
                            {isSelected && <Check className="w-3.5 h-3.5 text-[var(--accent-brand)] shrink-0 mr-0.5" />}
                            {hasThinking && (
                              <button
                                type="button"
                                onClick={(e) => onToggleExpand(e, item)}
                                className="p-1 rounded-[var(--radius-sm)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-2)] transition-colors cursor-pointer"
                                title={isExpanded ? t('dialogs.modelPicker.collapseThinking') : t('dialogs.modelPicker.expandThinking')}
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
                            {item.thinkingWarning}

                            <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)] mb-1.5 select-none">
                              <div className="flex items-center gap-1">
                                <Sparkles className="w-3 h-3 text-amber-500 shrink-0" />
                                <span className="whitespace-nowrap shrink-0">{t('dialogs.modelPicker.thinkingTitle')}</span>
                              </div>
                              {isSelected && item.selectedThinkingLabel && (
                                <span className="text-[10.5px] text-[var(--text-muted)] whitespace-nowrap shrink-0">
                                  {item.selectedThinkingLabel}
                                </span>
                              )}
                            </div>

                            <div className="flex flex-wrap gap-1.5">
                              {thinkingOptions.map((opt) => {
                                const isLevelActive = isSelected && item.activeThinkingValue === opt.value;
                                return (
                                  <button
                                    key={opt.value}
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onSelectThinking(item, opt.value);
                                    }}
                                    title={opt.title ?? opt.label}
                                    className={`px-2.5 py-1 rounded-[var(--radius-sm)] text-[11px] whitespace-nowrap shrink-0 cursor-pointer transition-all duration-150 ${
                                      isLevelActive
                                        ? 'bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] shadow-xs font-semibold'
                                        : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:bg-[var(--bg-active)]'
                                    }`}
                                  >
                                    {opt.label}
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

          {footer && (
            <div className="mt-1.5 pt-1.5 border-t border-[var(--border-subtle)] shrink-0">
              {footer}
            </div>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
};

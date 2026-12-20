import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, Check } from 'lucide-react';
import type { ModelInfo, SwarmMemberView } from '../../types';
import { useI18n } from '../../lib/i18n';

export const SwarmMemberModelPicker: React.FC<{
  member: SwarmMemberView;
  availableModels: readonly ModelInfo[];
  disabled?: boolean;
  onSelectModel: (memberName: string, modelRef: string) => Promise<void>;
}> = ({ member, availableModels, disabled = false, onSelectModel }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const isWorking = member.state === 'working';
  const isDisabled = disabled || isWorking;
  const currentRef =
    member.modelProvider?.trim() && member.modelId?.trim()
      ? `${member.modelProvider.trim()}/${member.modelId.trim()}`
      : '';
  const title = isWorking ? t('swarm.members.switchModelBusy') : t('swarm.members.switchModel');

  useEffect(() => {
    if (isDisabled && open) setOpen(false);
  }, [isDisabled, open]);

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && rootRef.current && !rootRef.current.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative inline-flex shrink-0">
      <button
        type="button"
        data-testid="swarm-member-model-switch"
        disabled={isDisabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={title}
        title={title}
        onClick={() => {
          if (!isDisabled) setOpen((prev) => !prev);
        }}
        className="inline-flex items-center justify-center w-6 h-6 sm:w-5 sm:h-5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
      >
        <ArrowLeftRight className="w-3 h-3 shrink-0" aria-hidden="true" />
      </button>
      {open && (
        <div
          role="menu"
          data-testid="swarm-member-model-menu"
          aria-label={title}
          className="absolute left-0 top-full mt-1 z-30 max-h-60 w-60 overflow-y-auto overscroll-contain rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1 text-[var(--text-primary)] shadow-lg"
        >
          {availableModels.map((model) => {
            const modelRef = `${model.provider}/${model.id}`;
            const isCurrent =
              modelRef === currentRef ||
              (!member.modelProvider?.trim() && member.modelId?.trim() === model.id);
            return (
              <button
                key={modelRef}
                type="button"
                role="menuitem"
                disabled={isCurrent}
                onClick={() => {
                  if (isCurrent) return;
                  setOpen(false);
                  void onSelectModel(member.name, modelRef);
                }}
                className="w-full text-left flex items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-[11.5px] hover:bg-[var(--bg-hover)] disabled:opacity-60 disabled:cursor-default cursor-pointer"
              >
                <Check
                  className={`w-3.5 h-3.5 shrink-0 ${isCurrent ? 'text-[var(--accent-brand)] opacity-100' : 'opacity-0'}`}
                  aria-hidden="true"
                />
                <span className="flex-1 min-w-0">
                  <span className="block truncate font-medium leading-tight">
                    {model.name || model.id}
                  </span>
                  <span className="block truncate text-[10px] text-[var(--text-muted)] leading-tight">
                    {modelRef}
                  </span>
                </span>
                {isCurrent && (
                  <span className="text-[10px] text-[var(--accent-brand)] shrink-0">
                    {t('swarm.members.currentModel')}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

import React, { useEffect, useId, useRef, useSyncExternalStore } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { FeishuAccessMode, FeishuState } from '../../types';
import { useI18n } from '../../lib/i18n';
import { Switch } from '../../ui/Switch';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { FeishuAccessController, type FeishuAccessApi } from './accessController';

export interface FeishuAccessSectionProps {
  botId: string | null;
  active: boolean;
  accessMode: FeishuAccessMode;
  onSaved: (botId: string, state: FeishuState) => void;
  api?: FeishuAccessApi;
  controller?: FeishuAccessController;
}

export const FeishuAccessSection: React.FC<FeishuAccessSectionProps> = ({
  botId,
  active,
  accessMode,
  onSaved,
  api,
  controller: externalController,
}) => {
  const { t } = useI18n();
  const switchId = useId();
  const labelId = `${switchId}-label`;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;

  const ownedControllerRef = useRef<FeishuAccessController | null>(null);
  if (!externalController && !ownedControllerRef.current) {
    ownedControllerRef.current = new FeishuAccessController({
      api,
      onSaved: (id, state) => onSavedRef.current(id, state),
      fallbackError: () => t('feishu.access.saveFailed'),
    });
  }
  const controller = externalController ?? ownedControllerRef.current!;

  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  const prevConfirmOpenRef = useRef(false);

  useEffect(() => {
    controller.sync({ botId, active, mode: accessMode });
  }, [controller, botId, active, accessMode]);

  useEffect(() => {
    if (prevConfirmOpenRef.current && !snapshot.confirmOpen && typeof document !== 'undefined') {
      document.getElementById(switchId)?.focus();
    }
    prevConfirmOpenRef.current = snapshot.confirmOpen;
  }, [snapshot.confirmOpen, switchId]);

  useEffect(() => {
    return () => {
      if (ownedControllerRef.current) {
        ownedControllerRef.current.dispose();
        ownedControllerRef.current = null;
      }
    };
  }, []);

  const effectiveMode =
    snapshot.botId === botId && snapshot.mode !== null ? snapshot.mode : accessMode;
  const checked = effectiveMode === 'everyone';

  return (
    <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 space-y-2">
      <div className="flex items-center justify-between gap-3">
        <label
          htmlFor={switchId}
          id={labelId}
          className={`min-w-0 text-[11px] font-medium text-[var(--text-primary)] leading-snug select-none ${
            snapshot.saving ? 'opacity-70 cursor-wait' : 'cursor-pointer'
          }`}
        >
          {t('feishu.access.label')}
        </label>
        <Switch
          id={switchId}
          checked={checked}
          disabled={snapshot.saving}
          pending={snapshot.saving}
          aria-labelledby={labelId}
          onCheckedChange={(next) => controller.requestToggle(next)}
        />
      </div>

      {checked && (
        <p
          role="note"
          className="flex items-start gap-1.5 rounded-[var(--radius-sm)] border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[10.5px] leading-relaxed text-amber-800 dark:text-amber-200"
        >
          <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{t('feishu.access.enabledNote')}</span>
        </p>
      )}

      {snapshot.error && (
        <p
          role="alert"
          className="rounded-[var(--radius-sm)] border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-[10.5px] leading-snug text-rose-700 dark:text-rose-300 break-words"
        >
          {snapshot.error}
        </p>
      )}

      <ConfirmDialog
        open={snapshot.confirmOpen}
        onOpenChange={(open) => {
          if (!open) controller.cancelConfirm();
        }}
        title={t('feishu.access.confirm.title')}
        description={t('feishu.access.confirm.desc')}
        confirmText={t('feishu.access.confirm.confirm')}
        variant="warning"
        loading={snapshot.saving}
        onConfirm={() => controller.confirmEnable()}
      />
    </div>
  );
};

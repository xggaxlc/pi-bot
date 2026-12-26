import React, { useEffect, useId, useRef, useSyncExternalStore } from 'react';
import { ConfirmDialog, Switch } from 'pi-bot/client';
import type { FeishuAccessMode, FeishuState } from '../shared/types.js';
import { FeishuAccessController, type FeishuAccessApi } from './accessController';
import { useFeishuI18n } from './i18n';
import { AlertTriangleIcon } from './icons';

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
  const { t } = useFeishuI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const switchId = useId();
  const labelId = `${switchId}-label`;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;

  const ownedControllerRef = useRef<FeishuAccessController | null>(null);
  if (!externalController && !ownedControllerRef.current) {
    ownedControllerRef.current = new FeishuAccessController({
      api,
      onSaved: (id, state) => onSavedRef.current(id, state),
      fallbackError: () => tRef.current('feishu.access.saveFailed'),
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
    <div className="pibot-feishu-access">
      <div className="pibot-feishu-access-row">
        <label
          htmlFor={switchId}
          id={labelId}
          className={
            snapshot.saving
              ? 'pibot-feishu-access-label pibot-feishu-access-label--saving'
              : 'pibot-feishu-access-label'
          }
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
        <p role="note" className="pibot-feishu-notice pibot-feishu-notice--compact">
          <AlertTriangleIcon className="pibot-feishu-icon-xs pibot-feishu-icon-offset" />
          <span>{t('feishu.access.enabledNote')}</span>
        </p>
      )}

      {snapshot.error && (
        <p role="alert" className="pibot-feishu-alert pibot-feishu-alert--compact">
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

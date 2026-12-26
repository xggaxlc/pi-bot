import React from 'react';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { useI18n } from '../../../lib/i18n';
import type { KernelPluginView } from '../../../types';

interface KernelPluginUninstallDialogProps {
  plugin: KernelPluginView | null;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void | Promise<void>;
}

/** Shared uninstall confirmation dialog for both header trash button and expanded footer button. */
export const KernelPluginUninstallDialog: React.FC<KernelPluginUninstallDialogProps> = ({
  plugin,
  busy,
  onOpenChange,
  onConfirm,
}) => {
  const { t } = useI18n();
  return (
    <ConfirmDialog
      open={Boolean(plugin)}
      onOpenChange={(next) => {
        if (!next && !busy) onOpenChange(false);
      }}
      title={t('kplug.uninstall')}
      description={
        plugin ? (
          <span data-kernel-plugin-uninstall-dialog={plugin.id}>
            {t('kplug.uninstallDesc', {
              name: plugin.name,
              id: plugin.id,
              version: plugin.version,
            })}
          </span>
        ) : (
          ''
        )
      }
      confirmText={t('kplug.uninstall')}
      cancelText={t('common.cancel')}
      variant="danger"
      loading={busy}
      onConfirm={onConfirm}
    />
  );
};

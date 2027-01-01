import React from 'react';
import { ConfirmDialog } from 'pi-bot/client';
import type { CcRemoteCopy } from './i18n';
import { SwitchConfirmDialog } from './VersionStatusBanner';

export interface CcRemoteDialogsProps {
  copy: CcRemoteCopy;
  activeVersion: string | null;
  pinnedVersion: string;
  savedHost: string;
  hasExistingSsh: boolean;
  draftDirty: boolean;
  isFormSwitch: boolean;
  saving: boolean;
  removingBinary: boolean;
  removingAgent: boolean;
  switchConfirmOpen: boolean;
  saveConfirmOpen: boolean;
  deleteBinaryConfirmOpen: boolean;
  removeAgentConfirmOpen: boolean;
  onSwitchConfirmOpenChange: (open: boolean) => void;
  onSaveConfirmOpenChange: (open: boolean) => void;
  onDeleteBinaryConfirmOpenChange: (open: boolean) => void;
  onRemoveAgentConfirmOpenChange: (open: boolean) => void;
  onSwitchConfirmed: () => Promise<void>;
  onSaveConfirmed: () => Promise<void>;
  onDeleteBinaryConfirmed: () => Promise<void>;
  onRemoveAgentConfirmed: () => Promise<void>;
}

export const CcRemoteDialogs: React.FC<CcRemoteDialogsProps> = (props) => {
  const { copy } = props;
  return (
    <>
      <SwitchConfirmDialog
        open={props.switchConfirmOpen}
        onOpenChange={props.onSwitchConfirmOpenChange}
        copy={copy}
        activeVersion={props.activeVersion}
        pinnedVersion={props.pinnedVersion}
        savedHost={props.savedHost}
        hasExistingSsh={props.hasExistingSsh}
        draftDirty={props.draftDirty}
        saving={props.saving}
        onConfirm={props.onSwitchConfirmed}
      />

      <ConfirmDialog
        open={props.saveConfirmOpen}
        onOpenChange={props.onSaveConfirmOpenChange}
        title={props.isFormSwitch ? copy.saveConfirmTitle : copy.saveConfigConfirmTitle}
        description={props.isFormSwitch ? copy.saveConfirmDesc : copy.saveConfigConfirmDesc}
        confirmText={copy.saveConfirmBtn}
        cancelText={copy.cancelBtn}
        variant="warning"
        loading={props.saving}
        onConfirm={() => void props.onSaveConfirmed()}
      />

      <ConfirmDialog
        open={props.deleteBinaryConfirmOpen}
        onOpenChange={props.onDeleteBinaryConfirmOpenChange}
        title={copy.deleteBinaryConfirmTitle}
        description={copy.deleteBinaryConfirmDesc}
        confirmText={copy.deleteBinaryConfirmBtn}
        cancelText={copy.cancelBtn}
        variant="danger"
        loading={props.removingBinary}
        onConfirm={() => void props.onDeleteBinaryConfirmed()}
      />

      <ConfirmDialog
        open={props.removeAgentConfirmOpen}
        onOpenChange={props.onRemoveAgentConfirmOpenChange}
        title={copy.engineRemoveConfirmTitle}
        description={copy.engineRemoveConfirmDesc}
        confirmText={copy.engineRemoveConfirmBtn}
        cancelText={copy.cancelBtn}
        variant="danger"
        loading={props.removingAgent}
        onConfirm={() => void props.onRemoveAgentConfirmed()}
      />
    </>
  );
};

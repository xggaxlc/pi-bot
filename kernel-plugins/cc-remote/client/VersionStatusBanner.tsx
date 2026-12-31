import React from 'react';
import { Button, ConfirmDialog } from 'pi-bot/client';
import type { CcRemoteStatusResponse } from '../shared/types';
import type { CcRemoteCopy } from './i18n';
import {
  buildSwitchConfirmContent,
  formatTemplate,
  type VersionBannerState,
} from './versionState';

export interface SwitchErrorState {
  reason: string;
  activeVersion: string | null;
}

export interface SwitchConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  copy: CcRemoteCopy;
  activeVersion: string | null;
  pinnedVersion: string;
  savedHost: string;
  hasExistingSsh: boolean;
  draftDirty: boolean;
  saving: boolean;
  onConfirm: () => void | Promise<void>;
}

export const SwitchConfirmDialog: React.FC<SwitchConfirmDialogProps> = ({
  open,
  onOpenChange,
  copy,
  activeVersion,
  pinnedVersion,
  savedHost,
  hasExistingSsh,
  draftDirty,
  saving,
  onConfirm,
}) => {
  const content = buildSwitchConfirmContent({
    activeVersion,
    pinnedVersion,
    host: savedHost,
    hasExistingSsh,
    draftDirty,
    copy,
  });
  const description = (
    <div className="pibot-cc-remote-confirm-body">
      <div>{content.body}</div>
      {content.dirtyWarning && (
        <div
          className="pibot-cc-remote-alert pibot-cc-remote-alert-warn"
          data-testid="cc-remote-switch-dirty-warn"
        >
          {content.dirtyWarning}
        </div>
      )}
    </div>
  );
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={content.title}
      description={description}
      confirmText={copy.switchConfirmBtn}
      cancelText={copy.cancelBtn}
      variant="warning"
      loading={saving}
      onConfirm={onConfirm}
    />
  );
};

export interface VersionStatusBannerProps {
  copy: CcRemoteCopy;
  status: CcRemoteStatusResponse;
  banner: VersionBannerState;
  installing: boolean;
  switching: boolean;
  busy: boolean;
  switchError: SwitchErrorState | null;
  onInstall: () => void;
  onRequestSwitch: () => void;
  onFocusHost: () => void;
}

type BannerTone = 'ok' | 'warn' | 'info' | 'err';

export const VersionStatusBanner: React.FC<VersionStatusBannerProps> = ({
  copy,
  status,
  banner,
  installing,
  switching,
  busy,
  switchError,
  onInstall,
  onRequestSwitch,
  onFocusHost,
}) => {
  const { pinnedVersion, activeVersion, customPath, otherInstalledVersion, pinnedIsNewer, canSwitch } = banner;
  const savedHost = status.agent?.parsedHost ?? '';
  const platformSupported = status.platform.supported;
  const installPhaseLabel = copy.installPhases[status.installJob.phase];

  let tone: BannerTone = 'info';
  let title = '';
  let desc = '';
  let action: React.ReactNode = null;

  switch (banner.kind) {
    case 'up_to_date':
      tone = 'ok';
      title = formatTemplate(copy.bannerUpToDateTitle, { version: activeVersion ?? pinnedVersion });
      desc = copy.bannerUpToDateDesc;
      break;

    case 'custom':
      tone = 'info';
      title = formatTemplate(copy.bannerCustomTitle, { path: customPath ?? '' });
      desc = formatTemplate(copy.bannerCustomDesc, { pinned: pinnedVersion });
      break;

    case 'needs_switch':
      tone = 'warn';
      if (activeVersion && pinnedIsNewer) {
        title = formatTemplate(copy.bannerNeedsSwitchTitle, {
          active: activeVersion,
          pinned: pinnedVersion,
        });
      } else if (activeVersion) {
        title = formatTemplate(copy.bannerNeedsSwitchSameOrOlderTitle, {
          active: activeVersion,
          pinned: pinnedVersion,
        });
      } else {
        title = formatTemplate(copy.bannerNeedsSwitchUnknownTitle, { pinned: pinnedVersion });
      }
      desc = canSwitch
        ? formatTemplate(copy.bannerNeedsSwitchDesc, { pinned: pinnedVersion, host: savedHost })
        : copy.bannerNeedsSwitchHostMissing;
      action = (
        <Button
          size="sm"
          variant="primary"
          disabled={!canSwitch || installing || busy}
          onClick={onRequestSwitch}
          data-testid="cc-remote-banner-switch-btn"
        >
          {switching ? copy.bannerSwitchingBtn : formatTemplate(copy.bannerSwitchBtn, { pinned: pinnedVersion })}
        </Button>
      );
      break;

    case 'update_available':
      tone = 'warn';
      if (activeVersion) {
        title = formatTemplate(
          pinnedIsNewer ? copy.bannerUpdateWithActiveTitle : copy.bannerPinnedMissingTitle,
          { active: activeVersion, pinned: pinnedVersion },
        );
        desc = installing
          ? formatTemplate(copy.bannerUpdateInstalling, { pinned: pinnedVersion, phase: installPhaseLabel })
          : platformSupported
            ? copy.bannerUpdateDesc
            : copy.bannerUnsupportedDesc;
      } else {
        title = formatTemplate(
          pinnedIsNewer ? copy.bannerUpdateNoAgentTitle : copy.bannerPinnedMissingNoAgentTitle,
          { pinned: pinnedVersion },
        );
        desc = installing
          ? formatTemplate(copy.bannerUpdateInstalling, { pinned: pinnedVersion, phase: installPhaseLabel })
          : !platformSupported
            ? copy.bannerUnsupportedDesc
            : otherInstalledVersion
              ? formatTemplate(copy.bannerUpdateDescNoAgent, { old: otherInstalledVersion })
              : copy.bannerUpdateDesc;
      }
      action = (
        <Button
          size="sm"
          variant="primary"
          disabled={!platformSupported || installing || busy}
          onClick={onInstall}
          data-testid="cc-remote-banner-install-btn"
        >
          {installing ? copy.installingBtn : copy.installBtn}
        </Button>
      );
      break;

    case 'unconfigured':
      tone = 'info';
      title = formatTemplate(copy.bannerUnconfiguredTitle, { pinned: pinnedVersion });
      desc = copy.bannerUnconfiguredDesc;
      action = (
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={onFocusHost}
          data-testid="cc-remote-banner-host-btn"
        >
          {copy.bannerGoToHostBtn}
        </Button>
      );
      break;

    case 'broken_installed':
      tone = 'err';
      title = activeVersion
        ? formatTemplate(copy.bannerBrokenWithActiveTitle, { active: activeVersion, pinned: pinnedVersion })
        : formatTemplate(copy.bannerBrokenTitle, { pinned: pinnedVersion });
      desc = installing
        ? formatTemplate(copy.bannerUpdateInstalling, { pinned: pinnedVersion, phase: installPhaseLabel })
        : platformSupported
          ? copy.bannerBrokenDesc
          : copy.bannerUnsupportedDesc;
      action = (
        <Button
          size="sm"
          variant="primary"
          disabled={!platformSupported || installing || busy}
          onClick={onInstall}
          data-testid="cc-remote-banner-install-btn"
        >
          {installing ? copy.installingBtn : copy.reinstallBtn}
        </Button>
      );
      break;

    case 'not_installed':
    default:
      tone = 'warn';
      title = formatTemplate(copy.bannerNotInstalledTitle, { pinned: pinnedVersion });
      desc = installing
        ? formatTemplate(copy.bannerUpdateInstalling, { pinned: pinnedVersion, phase: installPhaseLabel })
        : platformSupported
          ? formatTemplate(copy.bannerNotInstalledDesc, { pinned: pinnedVersion })
          : copy.bannerUnsupportedDesc;
      action = (
        <Button
          size="sm"
          variant="primary"
          disabled={!platformSupported || installing || busy}
          onClick={onInstall}
          data-testid="cc-remote-banner-install-btn"
        >
          {installing ? copy.installingBtn : copy.installBtn}
        </Button>
      );
      break;
  }

  const effectiveActive = activeVersion ?? switchError?.activeVersion ?? null;
  const switchFailText = switchError
    ? effectiveActive
      ? formatTemplate(copy.bannerSwitchFailWithActive, {
          reason: switchError.reason,
          active: effectiveActive,
        })
      : formatTemplate(copy.bannerSwitchFailNoActive, { reason: switchError.reason })
    : '';

  return (
    <section
      className={`pibot-cc-remote-banner pibot-cc-remote-banner-${tone}`}
      data-testid="cc-remote-version-banner"
      data-state={banner.kind}
      aria-label={copy.bannerStatusLabel}
    >
      <div className="pibot-cc-remote-banner-row">
        <div className="pibot-cc-remote-banner-body">
          <div className="pibot-cc-remote-banner-eyebrow">
            <span className={`pibot-cc-remote-banner-dot pibot-cc-remote-banner-dot-${tone}`} aria-hidden="true" />
            <span>{copy.bannerStatusLabel}</span>
          </div>
          <div className="pibot-cc-remote-banner-title">{title}</div>
          <p className="pibot-cc-remote-banner-desc">{desc}</p>
        </div>
        {action && <div className="pibot-cc-remote-banner-actions">{action}</div>}
      </div>

      {switching && (
        <div
          className="pibot-cc-remote-alert pibot-cc-remote-alert-info"
          role="status"
          data-testid="cc-remote-switching"
        >
          {formatTemplate(copy.bannerSwitchingStatus, { pinned: pinnedVersion })}
        </div>
      )}

      {switchError && !switching && (
        <div
          className="pibot-cc-remote-alert pibot-cc-remote-alert-err"
          role="alert"
          data-testid="cc-remote-switch-error"
        >
          {switchFailText}
        </div>
      )}
    </section>
  );
};

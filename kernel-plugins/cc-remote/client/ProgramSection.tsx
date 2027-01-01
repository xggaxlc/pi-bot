import React from 'react';
import { Button } from 'pi-bot/client';
import type { CcRemoteStatusResponse } from '../shared/types';
import { formatBytes } from './format';
import type { CcRemoteCopy } from './i18n';
import type { VersionBannerState } from './versionState';

export interface ProgramSectionProps {
  copy: CcRemoteCopy;
  status: CcRemoteStatusResponse;
  bannerKind?: VersionBannerState['kind'];
  isEn: boolean;
  managedReady: boolean;
  installing: boolean;
  saving: boolean;
  removingBinary: boolean;
  programBadgeText: string;
  onInstall: () => void;
  onCancelInstall: () => void;
  onRequestDeleteBinary: () => void;
}

export const ProgramSection: React.FC<ProgramSectionProps> = ({
  copy,
  status,
  bannerKind,
  isEn,
  managedReady,
  installing,
  saving,
  removingBinary,
  programBadgeText,
  onInstall,
  onCancelInstall,
  onRequestDeleteBinary,
}) => {
  const installed = status.installed ?? null;
  const job = status.installJob;
  const percent =
    job && job.totalBytes && job.totalBytes > 0
      ? Math.min(100, Math.round((job.bytesDownloaded / job.totalBytes) * 100))
      : 0;

  return (
    <section className="pibot-cc-remote-card" data-testid="cc-remote-section-program">
      <div className="pibot-cc-remote-section-head">
        <div>
          <h3 className="pibot-cc-remote-section-title">{copy.programTitle}</h3>
          <p className="pibot-cc-remote-muted">{copy.programDesc}</p>
        </div>
        <span
          className={`pibot-cc-remote-badge ${
            managedReady
              ? bannerKind === 'needs_switch'
                ? 'pibot-cc-remote-badge-warn'
                : 'pibot-cc-remote-badge-ok'
              : installed
                ? 'pibot-cc-remote-badge-err'
                : 'pibot-cc-remote-badge-warn'
          }`}
        >
          {programBadgeText}
        </span>
      </div>

      {status.warnings.map((w) => (
        <div
          key={`${w.code}-${w.messageEn}`}
          className={`pibot-cc-remote-alert ${w.severity === 'error' ? 'pibot-cc-remote-alert-err' : 'pibot-cc-remote-alert-warn'}`}
        >
          {isEn ? w.messageEn : w.messageZh}
        </div>
      ))}

      {status.platform.translatedFromRosetta && (
        <div className="pibot-cc-remote-alert pibot-cc-remote-alert-info">{copy.rosettaNote}</div>
      )}

      {!status.platform.supported && (
        <div className="pibot-cc-remote-alert pibot-cc-remote-alert-warn">{copy.unsupportedPlatform}</div>
      )}

      <div className="pibot-cc-remote-kv">
        <span className="pibot-cc-remote-kv-label">{copy.platformLabel}</span>
        <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">
          {status.platform.os}-{status.platform.arch}
          {status.platform.assetName ? ` (${status.platform.assetName})` : ''}
        </span>

        <span className="pibot-cc-remote-kv-label">{copy.pinnedVersionLabel}</span>
        <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">{status.pinnedVersion}</span>

        <span className="pibot-cc-remote-kv-label">{copy.installedLabel}</span>
        <span className="pibot-cc-remote-kv-value">
          {installed ? `${installed.version} (${installed.os}-${installed.arch})` : copy.notInstalled}
        </span>

        {installed && (
          <>
            <span className="pibot-cc-remote-kv-label">{copy.pathLabel}</span>
            <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">{installed.binaryPath}</span>
            <span className="pibot-cc-remote-kv-label">{copy.sizeLabel}</span>
            <span className="pibot-cc-remote-kv-value">{formatBytes(installed.sizeBytes)}</span>
            <span className="pibot-cc-remote-kv-label">{copy.shaLabel}</span>
            <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">
              {installed.sha256 ? `${installed.sha256.slice(0, 16)}…` : '—'}
            </span>
          </>
        )}
      </div>

      {job && job.phase !== 'idle' && (
        <div className="pibot-cc-remote-field">
          <div className="pibot-cc-remote-row">
            <span className="pibot-cc-remote-muted">{copy.installPhases[job.phase]}</span>
            <span className="pibot-cc-remote-muted pibot-cc-remote-mono">
              {formatBytes(job.bytesDownloaded)}
              {job.totalBytes ? ` / ${formatBytes(job.totalBytes)} (${percent}%)` : ''}
            </span>
          </div>
          {installing && (
            <div className="pibot-cc-remote-progress-track">
              <div className="pibot-cc-remote-progress-bar" style={{ width: `${percent}%` }} />
            </div>
          )}
          {job.error && (
            <div className={`pibot-cc-remote-alert ${job.phase === 'cancelled' ? 'pibot-cc-remote-alert-warn' : 'pibot-cc-remote-alert-err'}`}>
              {job.error}
            </div>
          )}
        </div>
      )}

      <div className="pibot-cc-remote-actions">
        <Button
          size="sm"
          variant="primary"
          disabled={!status.platform.supported || installing || saving}
          onClick={onInstall}
        >
          {installing ? copy.installingBtn : installed ? copy.reinstallBtn : copy.installBtn}
        </Button>
        {installing && (
          <Button size="sm" variant="secondary" onClick={onCancelInstall}>
            {copy.cancelInstallBtn}
          </Button>
        )}
        {installed && (
          <Button
            size="sm"
            variant="outline"
            disabled={installing || removingBinary || saving || installed.inUseByAgent}
            onClick={onRequestDeleteBinary}
          >
            {copy.deleteBinaryBtn}
          </Button>
        )}
      </div>
      {installed?.inUseByAgent && (
        <p className="pibot-cc-remote-muted">{copy.deleteBinaryInUse}</p>
      )}
    </section>
  );
};

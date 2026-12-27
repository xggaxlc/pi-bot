import React from 'react';
import { Button } from 'pi-bot/client';
import type { AuthStatus, DoctorResult } from '../shared/types';
import type { CcRemoteCopy } from './i18n';

export interface DoctorSectionProps {
  copy: CcRemoteCopy;
  doctorResult: DoctorResult | null;
  doctorTargetLabel?: string;
  doctorStale?: boolean;
  authCmd: string;
  copiedKey: string;
  onCopy: (key: string, text: string) => void;
}

export const DoctorSection: React.FC<DoctorSectionProps> = ({
  copy,
  doctorResult,
  doctorTargetLabel,
  doctorStale,
  authCmd,
  copiedKey,
  onCopy,
}) => {
  const authStatus: AuthStatus | undefined = doctorResult?.ok
    ? (doctorResult.authStatus ?? 'unknown')
    : undefined;

  return (
    <section className="pibot-cc-remote-card" data-testid="cc-remote-section-doctor">
      <div className="pibot-cc-remote-section-head">
        <div>
          <h3 className="pibot-cc-remote-section-title">{copy.doctorTitle}</h3>
          <p className="pibot-cc-remote-muted">{copy.doctorDesc}</p>
        </div>
        {doctorResult && (
          <span
            className={`pibot-cc-remote-badge ${doctorResult.ok ? 'pibot-cc-remote-badge-ok' : 'pibot-cc-remote-badge-err'}`}
          >
            {doctorResult.ok ? copy.doctorOk : copy.doctorFail}
          </span>
        )}
      </div>

      {!doctorResult ? (
        <p className="pibot-cc-remote-muted">{copy.doctorEmpty}</p>
      ) : (
        <>
          {doctorTargetLabel && (
            <div className="pibot-cc-remote-muted" data-testid="cc-remote-doctor-target">
              {copy.doctorTargetLabel.replace('{target}', doctorTargetLabel)}
            </div>
          )}

          {doctorStale && doctorTargetLabel && (
            <div
              className="pibot-cc-remote-alert pibot-cc-remote-alert-warn"
              role="status"
              data-testid="cc-remote-doctor-stale"
            >
              {copy.doctorStaleWarning.replace('{target}', doctorTargetLabel)}
            </div>
          )}

          <div
            className={`pibot-cc-remote-alert ${doctorResult.ok ? 'pibot-cc-remote-alert-ok' : 'pibot-cc-remote-alert-err'}`}
          >
            {copy.doctorCategories[doctorResult.category]} ({doctorResult.durationMs}ms)
          </div>

          {authStatus === 'logged_in' && (
            <div
              className="pibot-cc-remote-alert pibot-cc-remote-alert-ok"
              role="status"
              data-testid="cc-remote-auth-status"
              data-auth-status="logged_in"
            >
              {copy.authStatusLoggedIn}
            </div>
          )}

          {authStatus === 'logged_out' && (
            <div
              className="pibot-cc-remote-field"
              data-testid="cc-remote-auth-status"
              data-auth-status="logged_out"
            >
              <div className="pibot-cc-remote-alert pibot-cc-remote-alert-warn" role="status">
                {copy.authStatusLoggedOut}
              </div>
              <div className="pibot-cc-remote-cmd-box" data-testid="cc-remote-auth-login-cmd">
                <span className="pibot-cc-remote-cmd-text">{authCmd}</span>
                <Button size="xs" variant="outline" onClick={() => onCopy('auth', authCmd)}>
                  {copiedKey === 'auth' ? copy.copied : copy.copy}
                </Button>
              </div>
            </div>
          )}

          {authStatus === 'unknown' && (
            <div
              className="pibot-cc-remote-field"
              data-testid="cc-remote-auth-status"
              data-auth-status="unknown"
            >
              <div className="pibot-cc-remote-alert pibot-cc-remote-alert-info" role="status">
                {copy.authStatusUnknown}
              </div>
              <p className="pibot-cc-remote-muted">{copy.authStatusUnknownCmdNote}</p>
              <div
                className="pibot-cc-remote-cmd-box pibot-cc-remote-cmd-box-secondary"
                data-testid="cc-remote-auth-login-cmd"
              >
                <span className="pibot-cc-remote-cmd-text">{authCmd}</span>
                <Button size="xs" variant="outline" onClick={() => onCopy('auth', authCmd)}>
                  {copiedKey === 'auth' ? copy.copied : copy.copy}
                </Button>
              </div>
            </div>
          )}

          <div className="pibot-cc-remote-muted pibot-cc-remote-mono">{doctorResult.commandSummary}</div>
          <pre className="pibot-cc-remote-pre">{doctorResult.output}</pre>
        </>
      )}
    </section>
  );
};

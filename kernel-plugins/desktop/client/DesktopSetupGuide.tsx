import React, { useEffect, useRef, useState } from 'react';
import { Button, cn, copyText, useI18n } from 'pi-bot/client';
import type { DesktopStatus } from '../shared/types.js';
import { getDesktopCopy } from './i18n';
import { AlertCircleIcon, CheckIcon, CopyIcon, TerminalIcon } from './icons';
import type { DesktopActionBusy } from './useConnection';

export interface DesktopSetupGuideProps {
  status: DesktopStatus;
  actionBusy: DesktopActionBusy;
  onRunSetup: () => void;
}

export const DesktopSetupGuide: React.FC<DesktopSetupGuideProps> = ({
  status,
  actionBusy,
  onRunSetup,
}) => {
  const { locale } = useI18n();
  const copy = getDesktopCopy(locale);
  const [copiedCmd, setCopiedCmd] = useState<'cli' | 'apt' | null>(null);
  const [failedCmd, setFailedCmd] = useState<'cli' | 'apt' | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const handleCopyCommand = async (kind: 'cli' | 'apt', text: string) => {
    const ok = await copyText(text);
    setCopiedCmd(ok ? kind : null);
    setFailedCmd(ok ? null : kind);
    if (typeof window !== 'undefined') {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedCmd((curr) => (curr === kind ? null : curr));
        setFailedCmd((curr) => (curr === kind ? null : curr));
        copyTimerRef.current = null;
      }, ok ? 1800 : 2200);
    }
  };

  const showSecondaryApt = Boolean(status.aptCommand && status.aptCommand !== status.installCommand);

  return (
    <div className="pibot-desktop-setup-scroll">
      <div className="pibot-desktop-setup-inner">
        <div className="pibot-desktop-setup-card">
          <div className="pibot-desktop-setup-header">
            <div className="pibot-desktop-setup-icon">
              <TerminalIcon className="pibot-desktop-icon-sm" />
            </div>
            <div>
              <h4 className="pibot-desktop-card-title">{copy.setupTitle}</h4>
              <p className="pibot-desktop-card-desc">{status.message || copy.setupDesc}</p>
            </div>
          </div>

          <div>
            <div className="pibot-desktop-section-label">{copy.depsTitle}</div>
            <div className="pibot-desktop-deps-list">
              {status.dependencies.map((dep) => (
                <div key={dep.name} className="pibot-desktop-dep-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="pibot-desktop-dep-name">{dep.name}</div>
                    <div className="pibot-desktop-dep-meta">
                      {dep.command} · {dep.packageHint}
                    </div>
                  </div>
                  <span
                    className={cn(
                      'pibot-desktop-badge',
                      dep.installed ? 'pibot-desktop-badge--emerald' : 'pibot-desktop-badge--amber',
                    )}
                  >
                    {dep.installed ? copy.depInstalled : copy.depMissing}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {status.passwordlessSudo ? (
            <div className="pibot-desktop-setup-actions">
              <Button
                variant="primary"
                size="sm"
                loading={actionBusy === 'setup' || status.setup.state === 'running'}
                disabled={actionBusy !== null || status.setup.state === 'running'}
                onClick={onRunSetup}
              >
                <span>{copy.installAutoBtn}</span>
              </Button>
              <span className="pibot-desktop-hint-text">{copy.installAutoHint}</span>
            </div>
          ) : (
            <div className="pibot-desktop-sudo-hint">{copy.sudoHint}</div>
          )}

          <div>
            <div className="pibot-desktop-section-label">{copy.cmdRecommended}</div>
            <div className="pibot-desktop-cmd-box">
              <code className="pibot-desktop-cmd-code">{status.installCommand}</code>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => void handleCopyCommand('cli', status.installCommand)}
                aria-label={copy.copyInstallAria}
              >
                {copiedCmd === 'cli' ? (
                  <CheckIcon className="pibot-desktop-icon-sm pibot-desktop-icon-ok" />
                ) : failedCmd === 'cli' ? (
                  <AlertCircleIcon className="pibot-desktop-icon-sm pibot-desktop-icon-err" />
                ) : (
                  <CopyIcon className="pibot-desktop-icon-sm" />
                )}
                <span>
                  {copiedCmd === 'cli'
                    ? copy.copied
                    : failedCmd === 'cli'
                      ? copy.copyFailed
                      : copy.copy}
                </span>
              </Button>
            </div>
          </div>

          {showSecondaryApt && (
            <div>
              <div className="pibot-desktop-section-label">{copy.cmdApt}</div>
              <div className="pibot-desktop-cmd-box pibot-desktop-cmd-box--alt">
                <code className="pibot-desktop-cmd-code">{status.aptCommand}</code>
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => void handleCopyCommand('apt', status.aptCommand)}
                  aria-label={failedCmd === 'apt' ? copy.copyFailed : copy.copyAptAria}
                  title={failedCmd === 'apt' ? copy.copyFailedHint : undefined}
                >
                  {copiedCmd === 'apt' ? (
                    <CheckIcon className="pibot-desktop-icon-sm pibot-desktop-icon-ok" />
                  ) : failedCmd === 'apt' ? (
                    <AlertCircleIcon className="pibot-desktop-icon-sm pibot-desktop-icon-err" />
                  ) : (
                    <CopyIcon className="pibot-desktop-icon-sm" />
                  )}
                </Button>
              </div>
            </div>
          )}

          {(status.setup.state !== 'idle' || status.setup.logs.length > 0 || status.setup.error) && (
            <div>
              <div className="pibot-desktop-log-header">
                <span className="pibot-desktop-dep-name">{copy.installLog}</span>
                <span className="pibot-desktop-hint-text">
                  {status.setup.state === 'running'
                    ? copy.installing
                    : status.setup.state === 'succeeded'
                      ? copy.installSuccess
                      : status.setup.state === 'failed'
                        ? copy.installFailed
                        : ''}
                </span>
              </div>
              {status.setup.error && (
                <div className="pibot-desktop-setup-error">{status.setup.error}</div>
              )}
              <pre className="pibot-desktop-log-pre">
                {status.setup.logs.length > 0 ? status.setup.logs.join('\n') : copy.waitingLog}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

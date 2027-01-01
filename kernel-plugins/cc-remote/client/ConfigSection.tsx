import React from 'react';
import { Button } from 'pi-bot/client';
import type { CcRemoteCopy } from './i18n';
import type { DraftValues } from './versionState';

export interface ConfigSectionProps {
  copy: CcRemoteCopy;
  hasAgent: boolean;
  hasExistingSsh: boolean;
  draft: DraftValues;
  draftLocked: boolean;
  hostValidationError: string;
  hostInputRef: React.RefObject<HTMLInputElement>;
  canRunDraft: boolean;
  doctorBusy: boolean;
  saving: boolean;
  isFormSwitch: boolean;
  onUpdateDraft: (patch: Partial<DraftValues>) => void;
  onDoctor: () => void;
  onRequestSave: () => void;
}

export const ConfigSection: React.FC<ConfigSectionProps> = ({
  copy,
  hasAgent,
  hasExistingSsh,
  draft,
  draftLocked,
  hostValidationError,
  hostInputRef,
  canRunDraft,
  doctorBusy,
  saving,
  isFormSwitch,
  onUpdateDraft,
  onDoctor,
  onRequestSave,
}) => {
  const { source, customCommand, host, sshCommand, clearSsh } = draft;

  return (
    <section className="pibot-cc-remote-card" data-testid="cc-remote-section-config">
      <div>
        <h3 className="pibot-cc-remote-section-title">{copy.configTitle}</h3>
        <p className="pibot-cc-remote-muted">{copy.configDesc}</p>
      </div>

      {hasAgent && (
        <div className="pibot-cc-remote-alert pibot-cc-remote-alert-info">{copy.preserveNote}</div>
      )}

      <div className="pibot-cc-remote-field">
        <span className="pibot-cc-remote-label">{copy.sourceLabel}</span>
        <div className="pibot-cc-remote-source-group" role="radiogroup" aria-label={copy.sourceLabel}>
          <button
            type="button"
            role="radio"
            aria-checked={source === 'managed'}
            disabled={draftLocked}
            className={`pibot-cc-remote-source-btn ${source === 'managed' ? 'pibot-cc-remote-source-btn-active' : ''}`}
            onClick={() => onUpdateDraft({ source: 'managed' })}
          >
            {copy.sourceManaged}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={source === 'custom'}
            disabled={draftLocked}
            className={`pibot-cc-remote-source-btn ${source === 'custom' ? 'pibot-cc-remote-source-btn-active' : ''}`}
            onClick={() => onUpdateDraft({ source: 'custom' })}
          >
            {copy.sourceCustom}
          </button>
        </div>
      </div>

      {source === 'custom' && (
        <div className="pibot-cc-remote-field">
          <label className="pibot-cc-remote-label" htmlFor="cc-remote-custom-path">
            {copy.customPathLabel}
          </label>
          <input
            id="cc-remote-custom-path"
            type="text"
            className="pibot-cc-remote-input pibot-cc-remote-mono"
            disabled={draftLocked}
            placeholder={copy.customPathPlaceholder}
            value={customCommand}
            onChange={(e) => onUpdateDraft({ customCommand: e.target.value })}
          />
          <span className="pibot-cc-remote-muted">{copy.customPathHint}</span>
        </div>
      )}

      <div className="pibot-cc-remote-field">
        <label className="pibot-cc-remote-label" htmlFor="cc-remote-host">
          {copy.hostLabel}
        </label>
        <input
          ref={hostInputRef}
          id="cc-remote-host"
          type="text"
          className="pibot-cc-remote-input pibot-cc-remote-mono"
          disabled={draftLocked}
          placeholder={copy.hostPlaceholder}
          value={host}
          onChange={(e) => onUpdateDraft({ host: e.target.value })}
        />
        {host && hostValidationError ? (
          <span className="pibot-cc-remote-alert pibot-cc-remote-alert-err">{hostValidationError}</span>
        ) : (
          <span className="pibot-cc-remote-muted">{copy.hostHint}</span>
        )}
      </div>

      <div className="pibot-cc-remote-field">
        <div className="pibot-cc-remote-row">
          <label className="pibot-cc-remote-label" htmlFor="cc-remote-ssh-cmd">
            {copy.sshCmdLabel}
          </label>
          {hasExistingSsh && !clearSsh && (
            <span className="pibot-cc-remote-badge pibot-cc-remote-badge-ok">{copy.sshCmdSetBadge}</span>
          )}
        </div>
        <input
          id="cc-remote-ssh-cmd"
          type="text"
          className="pibot-cc-remote-input pibot-cc-remote-mono"
          disabled={clearSsh || draftLocked}
          placeholder={hasExistingSsh ? copy.sshCmdPlaceholderKeep : copy.sshCmdPlaceholderNew}
          value={sshCommand}
          onChange={(e) => onUpdateDraft({ sshCommand: e.target.value })}
        />
        <span className="pibot-cc-remote-muted">
          {hasExistingSsh ? copy.sshCmdHintExisting : copy.sshCmdHintNew}
        </span>
        {hasExistingSsh && (
          <label className="pibot-cc-remote-check">
            <input
              type="checkbox"
              disabled={draftLocked}
              checked={clearSsh}
              onChange={(e) => {
                onUpdateDraft(
                  e.target.checked
                    ? { clearSsh: true, sshCommand: '' }
                    : { clearSsh: false },
                );
              }}
            />
            <span>
              <strong>{copy.sshCmdClearLabel}</strong>
              <span className="pibot-cc-remote-muted" style={{ display: 'block' }}>{copy.sshCmdClearDesc}</span>
            </span>
          </label>
        )}
      </div>

      <div className="pibot-cc-remote-actions">
        <Button
          size="sm"
          variant="secondary"
          disabled={!canRunDraft || doctorBusy || saving}
          onClick={onDoctor}
        >
          {doctorBusy ? copy.doctorRunning : copy.doctorBtn}
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={!canRunDraft || saving || doctorBusy}
          onClick={onRequestSave}
          data-testid="cc-remote-save-btn"
        >
          {saving ? copy.savingBtn : isFormSwitch ? copy.saveBtn : copy.saveConfigBtn}
        </Button>
      </div>
    </section>
  );
};

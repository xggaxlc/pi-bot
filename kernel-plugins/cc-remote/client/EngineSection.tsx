import React from 'react';
import { Button } from 'pi-bot/client';
import type { CcRemoteStatusResponse } from '../shared/types';
import type { CcRemoteCopy } from './i18n';

export interface EngineSectionProps {
  copy: CcRemoteCopy;
  agent: CcRemoteStatusResponse['agent'];
  removingAgent: boolean;
  onRequestRemoveAgent: () => void;
}

export const EngineSection: React.FC<EngineSectionProps> = ({
  copy,
  agent,
  removingAgent,
  onRequestRemoveAgent,
}) => (
  <section className="pibot-cc-remote-card" data-testid="cc-remote-section-engine">
    <div className="pibot-cc-remote-section-head">
      <div>
        <h3 className="pibot-cc-remote-section-title">{copy.engineTitle}</h3>
        <p className="pibot-cc-remote-muted">{copy.engineDesc}</p>
      </div>
      {agent && (
        <div className="pibot-cc-remote-actions">
          <span
            className={`pibot-cc-remote-badge ${agent.enabled ? 'pibot-cc-remote-badge-ok' : 'pibot-cc-remote-badge-warn'}`}
          >
            {agent.enabled ? copy.engineEnabled : copy.engineDisabled}
          </span>
          <span className="pibot-cc-remote-badge">
            {agent.connected ? copy.engineConnected : copy.engineDisconnected}
          </span>
        </div>
      )}
    </div>

    {!agent ? (
      <p className="pibot-cc-remote-muted">{copy.engineAbsent}</p>
    ) : (
      <>
        <div className="pibot-cc-remote-kv">
          <span className="pibot-cc-remote-kv-label">{copy.engineIdLabel}</span>
          <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">{agent.id}</span>
          <span className="pibot-cc-remote-kv-label">{copy.engineCommandLabel}</span>
          <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">{agent.command}</span>
          <span className="pibot-cc-remote-kv-label">{copy.engineArgsLabel}</span>
          <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">
            {agent.args.join(' ') || '—'}
          </span>
          <span className="pibot-cc-remote-kv-label">{copy.engineEnvKeysLabel}</span>
          <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">
            {agent.envKeys.length > 0 ? agent.envKeys.join(', ') : copy.engineEnvEmpty}
          </span>
          <span className="pibot-cc-remote-kv-label">{copy.enginePermLabel}</span>
          <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">{agent.permissionMode}</span>
          <span className="pibot-cc-remote-kv-label">{copy.engineTimeoutLabel}</span>
          <span className="pibot-cc-remote-kv-value">{agent.timeoutSec}</span>
          {agent.defaultModel && (
            <>
              <span className="pibot-cc-remote-kv-label">{copy.engineModelLabel}</span>
              <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">{agent.defaultModel}</span>
            </>
          )}
          {agent.cwd && (
            <>
              <span className="pibot-cc-remote-kv-label">{copy.engineCwdLabel}</span>
              <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">{agent.cwd}</span>
            </>
          )}
        </div>

        <div className="pibot-cc-remote-actions">
          <Button
            size="sm"
            variant="outline"
            disabled={removingAgent}
            onClick={onRequestRemoveAgent}
          >
            {copy.engineRemoveBtn}
          </Button>
        </div>
      </>
    )}
  </section>
);

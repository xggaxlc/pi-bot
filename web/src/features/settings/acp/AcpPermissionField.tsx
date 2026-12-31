import React from 'react';
import { useI18n } from '../../../lib/i18n';
import type { AcpPermissionMode } from '../../../types';

const LEGACY_ACP_PERMISSION_MODES: ReadonlySet<AcpPermissionMode> = new Set([
  'ask',
  'auto_allow',
  'workspace_edits',
]);

export interface AcpPermissionFieldProps {
  value: AcpPermissionMode;
  savedMode?: AcpPermissionMode | null;
  disabled?: boolean;
  onChange: (next: AcpPermissionMode) => void;
}

export const AcpPermissionField: React.FC<AcpPermissionFieldProps> = ({
  value,
  savedMode,
  disabled = false,
  onChange,
}) => {
  const { t } = useI18n();
  const savedLegacyMode =
    savedMode && LEGACY_ACP_PERMISSION_MODES.has(savedMode) ? savedMode : null;
  const isLegacyModeSelected = LEGACY_ACP_PERMISSION_MODES.has(value);

  return (
    <div>
      <label htmlFor="acp-perm" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
        {t('acp.edit.permLabel')}
      </label>
      <select
        id="acp-perm"
        aria-describedby="acp-perm-desc"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value as AcpPermissionMode)}
        className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
      >
        <option value="follow_policy">{t('acp.edit.permFollow')}</option>
        <option value="read_only">{t('acp.edit.permRead')}</option>
        <option value="deny_all">{t('acp.edit.permDeny')}</option>
        {savedLegacyMode === 'ask' && <option value="ask">{t('acp.edit.permAsk')}</option>}
        {savedLegacyMode === 'auto_allow' && <option value="auto_allow">{t('acp.edit.permAuto')}</option>}
        {savedLegacyMode === 'workspace_edits' && (
          <option value="workspace_edits">{t('acp.edit.permWorkspaceEdits')}</option>
        )}
      </select>
      {value === 'follow_policy' && (
        <p id="acp-perm-desc" className="mt-1 text-[10.5px] text-[var(--text-muted)] leading-relaxed">
          {t('acp.edit.permFollowDesc1')}<code className="font-mono">secrets/</code>{t('acp.edit.permFollowDesc2')}
        </p>
      )}
      {value === 'read_only' && (
        <p id="acp-perm-desc" className="mt-1 text-[10.5px] text-[var(--text-muted)] leading-relaxed">
          {t('acp.edit.permReadDesc')}
        </p>
      )}
      {value === 'deny_all' && (
        <p id="acp-perm-desc" className="mt-1 text-[10.5px] text-[var(--text-muted)] leading-relaxed">
          {t('acp.edit.permDenyDesc')}
        </p>
      )}
      {value === 'ask' && (
        <p id="acp-perm-desc" className="mt-1 text-[10.5px] text-[var(--text-muted)] leading-relaxed">
          {t('acp.edit.permAskDesc')}
        </p>
      )}
      {value === 'auto_allow' && (
        <p id="acp-perm-desc" className="mt-1 text-[10.5px] text-amber-700 dark:text-amber-300 leading-relaxed">
          {t('acp.edit.permAutoDesc1')}<strong className="font-semibold">{t('acp.edit.permAutoDescUser')}</strong>{t('acp.edit.permAutoDesc2')}
        </p>
      )}
      {value === 'workspace_edits' && (
        <p id="acp-perm-desc" className="mt-1 text-[10.5px] text-[var(--text-muted)] leading-relaxed">
          {t('acp.edit.permWorkspaceDesc')}
        </p>
      )}
      {isLegacyModeSelected && (
        <p className="mt-1 text-[10.5px] text-amber-700 dark:text-amber-300 leading-relaxed">
          {t('acp.edit.permLegacyHint')}
        </p>
      )}
    </div>
  );
};

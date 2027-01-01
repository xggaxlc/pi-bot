import React from 'react';
import { formatAcpModelMultiplier } from '../../../lib/acpModelMeta';
import { useI18n } from '../../../lib/i18n';
import type { AcpAgentStatus, AcpPermissionMode } from '../../../types';
import { Select } from '../../../ui/Select';
import { AcpPermissionField } from './AcpPermissionField';
import { EnvRowsEditor, type EnvDraftRow } from './EnvRowsEditor';

export interface AcpTuningFieldsProps {
  agent?: AcpAgentStatus | null;
  cwd: string;
  permissionMode: AcpPermissionMode;
  defaultModel: string;
  defaultThinkingLevel: string;
  timeoutSec: string;
  envRows: EnvDraftRow[];
  existingEnvKeys: string[];
  removedEnvKeys: string[];
  submitting: boolean;
  onCwdChange: (next: string) => void;
  onPermissionModeChange: (next: AcpPermissionMode) => void;
  onDefaultModelChange: (next: string) => void;
  onDefaultThinkingLevelChange: (next: string) => void;
  onTimeoutSecChange: (next: string) => void;
  onAddEnvRow: () => void;
  onUpdateEnvRow: (index: number, patch: Partial<EnvDraftRow>) => void;
  onRemoveEnvRow: (index: number) => void;
  onToggleRemoveEnvKey: (key: string) => void;
}

/**
 * ACP 智能体高级调优表单区：工作目录、权限策略、默认模型/思考强度、超时秒数及环境变量编辑器。
 */
export const AcpTuningFields: React.FC<AcpTuningFieldsProps> = ({
  agent,
  cwd,
  permissionMode,
  defaultModel,
  defaultThinkingLevel,
  timeoutSec,
  envRows,
  existingEnvKeys,
  removedEnvKeys,
  submitting,
  onCwdChange,
  onPermissionModeChange,
  onDefaultModelChange,
  onDefaultThinkingLevelChange,
  onTimeoutSecChange,
  onAddEnvRow,
  onUpdateEnvRow,
  onRemoveEnvRow,
  onToggleRemoveEnvKey,
}) => {
  const { t } = useI18n();
  const availableThinkingLevels =
    (defaultModel ? agent?.models.find((m) => m.id === defaultModel)?.thinkingLevels : undefined) ??
    agent?.thinkingLevels ??
    [];

  return (
    <>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor="acp-cwd" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
            {t('acp.edit.cwdLabel')}
          </label>
          <input
            id="acp-cwd"
            type="text"
            value={cwd}
            disabled={submitting}
            onChange={(e) => onCwdChange(e.target.value)}
            placeholder="/path/to/repo"
            className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
          />
        </div>
        <AcpPermissionField
          value={permissionMode}
          savedMode={agent?.permissionMode ?? null}
          disabled={submitting}
          onChange={onPermissionModeChange}
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <label htmlFor="acp-model" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
            {t('acp.edit.modelLabel')}
          </label>
          {agent && agent.models.length > 0 ? (
            <Select
              size="sm"
              id="acp-model"
              value={defaultModel}
              disabled={submitting}
              onChange={(e) => onDefaultModelChange(e.target.value)}
            >
              <option value="">{t('acp.edit.accountDefault')}</option>
              {defaultModel && !agent.models.some((m) => m.id === defaultModel) && (
                <option value={defaultModel}>{t('acp.edit.currentValue', { val: defaultModel })}</option>
              )}
              {agent.models.map((m) => {
                const meta = formatAcpModelMultiplier(m.description);
                return (
                  <option key={m.id} value={m.id}>
                    {m.name || m.id}{meta ? ` (${meta})` : ''}
                  </option>
                );
              })}
            </Select>
          ) : (
            <input
              id="acp-model"
              type="text"
              value={defaultModel}
              disabled={submitting}
              onChange={(e) => onDefaultModelChange(e.target.value)}
              placeholder={t('acp.edit.accountDefault')}
              className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
            />
          )}
        </div>
        <div>
          <label htmlFor="acp-thinking" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
            {t('acp.edit.thinkingLabel')}
          </label>
          {availableThinkingLevels.length > 0 ? (
            <Select
              size="sm"
              id="acp-thinking"
              value={defaultThinkingLevel}
              disabled={submitting}
              onChange={(e) => onDefaultThinkingLevelChange(e.target.value)}
            >
              <option value="">{t('acp.edit.thinkingDefault')}</option>
              {defaultThinkingLevel &&
                !availableThinkingLevels.some((lvl) => lvl.id === defaultThinkingLevel) && (
                  <option value={defaultThinkingLevel}>{t('acp.edit.currentValue', { val: defaultThinkingLevel })}</option>
                )}
              {availableThinkingLevels.map((lvl) => (
                <option key={lvl.id} value={lvl.id}>
                  {lvl.name || lvl.id}
                </option>
              ))}
            </Select>
          ) : (
            <input
              id="acp-thinking"
              type="text"
              value={defaultThinkingLevel}
              disabled={submitting}
              onChange={(e) => onDefaultThinkingLevelChange(e.target.value)}
              placeholder="high / medium"
              className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
            />
          )}
        </div>
        <div>
          <label htmlFor="acp-timeout" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
            {t('acp.edit.timeoutLabel')}
          </label>
          <input
            id="acp-timeout"
            type="number"
            min={10}
            max={3600}
            value={timeoutSec}
            disabled={submitting}
            onChange={(e) => onTimeoutSecChange(e.target.value)}
            className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
          />
          <p className="mt-1 text-[10px] text-[var(--text-secondary)]">
            {t('acp.edit.timeoutHint')}
          </p>
        </div>
      </div>

      <EnvRowsEditor
        envRows={envRows}
        existingEnvKeys={existingEnvKeys}
        removedEnvKeys={removedEnvKeys}
        submitting={submitting}
        onAdd={onAddEnvRow}
        onUpdate={onUpdateEnvRow}
        onRemove={onRemoveEnvRow}
        onToggleRemove={onToggleRemoveEnvKey}
      />
    </>
  );
};

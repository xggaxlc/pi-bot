import React from 'react';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { BotSecretsSection } from '../../components/BotSecretsSection';
import type { AcpPermissionMode, Capability, Decision, SecurityPreset, SkillCatalog } from '../../types';
import { CopyPath, SKILL_INDEX_NAME_ONLY_ABOVE, SkillRow } from '../settings/SkillRow';
import { type MessageKey, useI18n } from '../../lib/i18n';
import { getSecurityPresetLabel } from './useEditBotForm';

interface SecuritySkillsTabProps {
  active: boolean;
  modalOpen: boolean;
  botId: string | null;
  securityPreset: 'inherit' | SecurityPreset;
  onSecurityPresetChange: (preset: 'inherit' | SecurityPreset) => void;
  securityRules: Partial<Record<Capability, Decision>>;
  onSecurityRulesChange: (rules: Partial<Record<Capability, Decision>>) => void;
  globalSecurityPreset: SecurityPreset | null;
  acpAgentId?: string | null;
  acpPermissionMode?: AcpPermissionMode | null;
  skills: SkillCatalog | null;
  skillsLoading: boolean;
  skillsError: string;
  onRetrySkills: () => void;
}

const RULE_DECISION_LABEL: Record<Decision, MessageKey> = {
  allow: 'dialogs.botEditor.rule.allow',
  ask: 'dialogs.botEditor.rule.ask',
  deny: 'dialogs.botEditor.rule.deny',
};

const ACP_MODE_HINTS: Record<AcpPermissionMode, MessageKey> = {
  follow_policy: 'dialogs.botEditor.acpMode.follow',
  ask: 'dialogs.botEditor.acpMode.ask',
  auto_allow: 'dialogs.botEditor.acpMode.auto',
  read_only: 'dialogs.botEditor.acpMode.readonly',
  deny_all: 'dialogs.botEditor.acpMode.deny',
  workspace_edits: 'dialogs.botEditor.acpMode.workspaceEdits',
};

export const SecuritySkillsTab: React.FC<SecuritySkillsTabProps> = ({
  active,
  modalOpen,
  botId,
  securityPreset,
  onSecurityPresetChange,
  securityRules,
  onSecurityRulesChange,
  globalSecurityPreset,
  acpAgentId,
  acpPermissionMode,
  skills,
  skillsLoading,
  skillsError,
  onRetrySkills,
}) => {
  const ruleEntries = Object.entries(securityRules).filter(
    (entry): entry is [Capability, Decision] => entry[1] !== undefined,
  );
  const { t } = useI18n();
  const removeRule = (cap: Capability) => {
    const next = { ...securityRules };
    delete next[cap];
    onSecurityRulesChange(next);
  };

  return (
    <div
      role="tabpanel"
      id="edit-bot-panel-security"
      aria-labelledby="edit-bot-tab-security"
      hidden={!active}
      className={active ? 'space-y-4' : 'hidden'}
    >
      <fieldset className="space-y-2">
        <legend className="font-medium text-[var(--text-primary)] mb-1">{t('dialogs.botEditor.secPolicyTitle')}</legend>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <label
            className={`flex items-start gap-2 rounded-[var(--radius-md)] border p-3 cursor-pointer transition-colors ${
              securityPreset === 'inherit'
                ? 'border-[color-mix(in_srgb,var(--accent-brand)_50%,transparent)] bg-[color-mix(in_srgb,var(--accent-brand-soft)_50%,transparent)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
            }`}
          >
            <input
              type="radio"
              name="botSecurityPreset"
              value="inherit"
              className="mt-0.5 accent-[var(--accent-brand)] shrink-0"
              checked={securityPreset === 'inherit'}
              onChange={() => onSecurityPresetChange('inherit')}
            />
            <span className="min-w-0">
              <span className="block font-medium text-[var(--text-primary)]">
                {t('dialogs.botEditor.secInherit')}
                {globalSecurityPreset && (
                  <span className="ml-1 font-normal text-[var(--text-secondary)]">
                    （{getSecurityPresetLabel(globalSecurityPreset)}）
                  </span>
                )}
              </span>
              <span className="block text-[11px] text-[var(--text-muted)] leading-relaxed mt-0.5">
                {t('dialogs.botEditor.secInheritDesc')}
              </span>
            </span>
          </label>

          <label
            className={`flex items-start gap-2 rounded-[var(--radius-md)] border p-3 cursor-pointer transition-colors ${
              securityPreset === 'readonly'
                ? 'border-[color-mix(in_srgb,var(--accent-brand)_50%,transparent)] bg-[color-mix(in_srgb,var(--accent-brand-soft)_50%,transparent)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
            }`}
          >
            <input
              type="radio"
              name="botSecurityPreset"
              value="readonly"
              className="mt-0.5 accent-[var(--accent-brand)] shrink-0"
              checked={securityPreset === 'readonly'}
              onChange={() => onSecurityPresetChange('readonly')}
            />
            <span className="min-w-0">
              <span className="block font-medium text-[var(--text-primary)]">{t('dialogs.botEditor.secReadonly')}</span>
              <span className="block text-[11px] text-[var(--text-muted)] leading-relaxed mt-0.5">
                {t('dialogs.botEditor.secReadonlyDesc')}
              </span>
            </span>
          </label>

          <label
            className={`flex items-start gap-2 rounded-[var(--radius-md)] border p-3 cursor-pointer transition-colors ${
              securityPreset === 'strict'
                ? 'border-[color-mix(in_srgb,var(--accent-brand)_50%,transparent)] bg-[color-mix(in_srgb,var(--accent-brand-soft)_50%,transparent)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
            }`}
          >
            <input
              type="radio"
              name="botSecurityPreset"
              value="strict"
              className="mt-0.5 accent-[var(--accent-brand)] shrink-0"
              checked={securityPreset === 'strict'}
              onChange={() => onSecurityPresetChange('strict')}
            />
            <span className="min-w-0">
              <span className="block font-medium text-[var(--text-primary)]">{t('dialogs.botEditor.secStrict')}</span>
              <span className="block text-[11px] text-[var(--text-muted)] leading-relaxed mt-0.5">
                {t('dialogs.botEditor.secStrictDesc')}
              </span>
            </span>
          </label>

          <label
            className={`flex items-start gap-2 rounded-[var(--radius-md)] border p-3 cursor-pointer transition-colors ${
              securityPreset === 'standard'
                ? 'border-[color-mix(in_srgb,var(--accent-brand)_50%,transparent)] bg-[color-mix(in_srgb,var(--accent-brand-soft)_50%,transparent)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
            }`}
          >
            <input
              type="radio"
              name="botSecurityPreset"
              value="standard"
              className="mt-0.5 accent-[var(--accent-brand)] shrink-0"
              checked={securityPreset === 'standard'}
              onChange={() => onSecurityPresetChange('standard')}
            />
            <span className="min-w-0">
              <span className="block font-medium text-[var(--text-primary)]">{t('dialogs.botEditor.secStandard')}</span>
              <span className="block text-[11px] text-[var(--text-muted)] leading-relaxed mt-0.5">
                {t('dialogs.botEditor.secStandardDesc')}
              </span>
            </span>
          </label>

          <label
            className={`flex items-start gap-2 rounded-[var(--radius-md)] border p-3 cursor-pointer transition-colors ${
              securityPreset === 'open'
                ? 'border-[color-mix(in_srgb,var(--accent-brand)_50%,transparent)] bg-[color-mix(in_srgb,var(--accent-brand-soft)_50%,transparent)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
            }`}
          >
            <input
              type="radio"
              name="botSecurityPreset"
              value="open"
              className="mt-0.5 accent-[var(--accent-brand)] shrink-0"
              checked={securityPreset === 'open'}
              onChange={() => onSecurityPresetChange('open')}
            />
            <span className="min-w-0">
              <span className="block font-medium text-[var(--text-primary)]">{t('dialogs.botEditor.secOpen')}</span>
              <span className="block text-[11px] text-[var(--text-muted)] leading-relaxed mt-0.5">
                {t('dialogs.botEditor.secOpenDesc')}
              </span>
            </span>
          </label>
        </div>

        {ruleEntries.length > 0 && (
          <div className="pt-1.5 space-y-1.5">
            <div className="text-[11px] text-[var(--text-secondary)]">{t('dialogs.botEditor.secRulesLabel')}</div>
            <div className="flex flex-wrap gap-1.5">
              {ruleEntries.map(([cap, decision]) => (
                <span
                  key={cap}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2.5 py-0.5 text-[11px] text-[var(--text-primary)]"
                >
                  <code className="font-mono text-[10.5px]">{cap}</code>
                  <span className="text-[var(--text-muted)]">· {t(RULE_DECISION_LABEL[decision])}</span>
                  <button
                    type="button"
                    aria-label={t('dialogs.botEditor.secRemoveRuleAria', { cap })}
                    onClick={() => removeRule(cap)}
                    className="rounded-full p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          </div>
        )}

        {acpAgentId && (
          <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[11px] text-[var(--text-secondary)] leading-relaxed">
            {t('dialogs.botEditor.secAcpNotePrefix')}<code className="font-mono text-[var(--text-primary)]">{acpAgentId}</code>）：
            {t(ACP_MODE_HINTS[acpPermissionMode ?? 'follow_policy'])}
            <span className="text-[var(--text-muted)]">{t('dialogs.botEditor.secAcpNoteSuffix')}</span>
          </div>
        )}
      </fieldset>

    <section className="space-y-2 border-t border-[var(--border-subtle)] pt-3.5" aria-labelledby="edit-bot-skills">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <h3 id="edit-bot-skills" className="font-medium text-[var(--text-primary)]">{t('dialogs.botEditor.skillsTitle')}</h3>
          {skills && (
            <span className="rounded-full bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
              {t('dialogs.botEditor.skillsPrivateBadge', { count: skills.counts.private })}
            </span>
          )}
          {skills && skills.counts.indexVisible > SKILL_INDEX_NAME_ONLY_ABOVE && (
            <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
              <AlertTriangle className="w-3 h-3 shrink-0" />
              {t('dialogs.botEditor.skillsOverBadge', { count: skills.counts.indexVisible, limit: SKILL_INDEX_NAME_ONLY_ABOVE })}
            </span>
          )}
        </div>
        {skills && <CopyPath value={skills.roots.private} />}
      </div>
      {skills && skills.counts.indexVisible > SKILL_INDEX_NAME_ONLY_ABOVE && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-[var(--radius-md)] border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-800 dark:text-amber-200"
        >
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <span>
            {t('dialogs.botEditor.skillsOverWarnBefore')}<strong>{skills.counts.indexVisible}</strong>{t('dialogs.botEditor.skillsOverWarnMid')}
            <strong>{SKILL_INDEX_NAME_ONLY_ABOVE}</strong> {t('dialogs.botEditor.skillsOverWarnAfter')}
            <code className="font-mono text-[10.5px]">disable-model-invocation: true</code>。
          </span>
        </div>
      )}

      {skillsLoading && !skills ? (
        <div className="space-y-1.5">
          {[0, 1].map((row) => (
            <div key={row} className="h-8 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] animate-pulse" />
          ))}
        </div>
      ) : skillsError ? (
        <p className="flex flex-wrap items-center gap-2 text-[11px] text-rose-600 dark:text-rose-400">
          {skillsError}
          <button
            type="button"
            onClick={onRetrySkills}
            className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] px-2 py-0.5 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" />
            {t('common.retry')}
          </button>
        </p>
      ) : (skills?.private.length ?? 0) === 0 ? (
        <p className="rounded-[var(--radius-md)] border border-dashed border-[var(--border-subtle)] px-3 py-3.5 text-center text-[10.5px] leading-relaxed text-[var(--text-muted)]">
          {t('dialogs.botEditor.skillsEmptyBefore')}
          <span className="font-mono break-all">{skills?.roots.private ?? '~/.pi-bot/bots/<id>/skills'}/&lt;name&gt;/SKILL.md</span>{' '}
          {t('dialogs.botEditor.skillsEmptyAfter')}
        </p>
      ) : (
        <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {skills?.private.map((skill) => (
            <SkillRow key={skill.name} skill={skill} />
          ))}
        </div>
      )}
      <p className="text-[10.5px] leading-relaxed text-[var(--text-muted)]">
        {t('dialogs.botEditor.skillsReadonlyHint')}
      </p>
    </section>
    {botId ? <BotSecretsSection botId={botId} active={modalOpen && active} /> : null}
    </div>
  );
};

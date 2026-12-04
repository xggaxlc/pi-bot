import React from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { BotSecretsSection } from '../../components/BotSecretsSection';
import type { SecurityPreset, SkillCatalog } from '../../types';
import { CopyPath, SKILL_INDEX_NAME_ONLY_ABOVE, SkillRow } from '../settings/SkillRow';
import { SECURITY_PRESET_LABELS } from './useEditBotForm';

interface SecuritySkillsTabProps {
  active: boolean;
  modalOpen: boolean;
  botId: string | null;
  approvalMode: 'inherit' | 'off';
  onApprovalModeChange: (mode: 'inherit' | 'off') => void;
  globalSecurityPreset: SecurityPreset | null;
  skills: SkillCatalog | null;
  skillsLoading: boolean;
  skillsError: string;
  onRetrySkills: () => void;
}

export const SecuritySkillsTab: React.FC<SecuritySkillsTabProps> = ({
  active,
  modalOpen,
  botId,
  approvalMode,
  onApprovalModeChange,
  globalSecurityPreset,
  skills,
  skillsLoading,
  skillsError,
  onRetrySkills,
}) => (
  <div
    role="tabpanel"
    id="edit-bot-panel-security"
    aria-labelledby="edit-bot-tab-security"
    hidden={!active}
    className={active ? 'space-y-4' : 'hidden'}
  >
    <fieldset className="space-y-2">
      <legend className="font-medium text-[var(--text-primary)] mb-1">审批</legend>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <label
          className={`flex items-start gap-2 rounded-[var(--radius-md)] border p-3 cursor-pointer transition-colors ${
            approvalMode === 'inherit'
              ? 'border-[color-mix(in_srgb,var(--accent-brand)_50%,transparent)] bg-[color-mix(in_srgb,var(--accent-brand-soft)_50%,transparent)]'
              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
          }`}
        >
          <input
            type="radio"
            name="approvalMode"
            value="inherit"
            className="mt-0.5 accent-[var(--accent-brand)] shrink-0"
            checked={approvalMode === 'inherit'}
            onChange={() => onApprovalModeChange('inherit')}
          />
          <span className="min-w-0">
            <span className="block font-medium text-[var(--text-primary)]">
              跟随全局
              {globalSecurityPreset && (
                <span className="ml-1 font-normal text-[var(--text-secondary)]">
                  （{SECURITY_PRESET_LABELS[globalSecurityPreset]}）
                </span>
              )}
            </span>
            <span className="block text-[11px] text-[var(--text-muted)] leading-relaxed mt-0.5">
              不覆盖审批行为，按全局安全策略执行。
            </span>
            {globalSecurityPreset === 'open' && (
              <span className="mt-1 block text-[11px] text-emerald-600 dark:text-emerald-400 font-medium leading-relaxed">
                全局已开启全量免审批，所有工具直接放行。
              </span>
            )}
          </span>
        </label>

        <label
          className={`flex items-start gap-2 rounded-[var(--radius-md)] border p-3 cursor-pointer transition-colors ${
            approvalMode === 'off'
              ? 'border-[color-mix(in_srgb,var(--accent-brand)_50%,transparent)] bg-[color-mix(in_srgb,var(--accent-brand-soft)_50%,transparent)]'
              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
          }`}
        >
          <input
            type="radio"
            name="approvalMode"
            value="off"
            className="mt-0.5 accent-[var(--accent-brand)] shrink-0"
            checked={approvalMode === 'off'}
            onChange={() => onApprovalModeChange('off')}
          />
          <span className="min-w-0">
            <span className="block font-medium text-[var(--text-primary)]">强制不审批（直接放行）</span>
            <span className="block text-[11px] text-[var(--text-muted)] leading-relaxed mt-0.5">
              需要询问的操作直接放行；明确拒绝的仍然拒绝。
            </span>
            {globalSecurityPreset === 'open' && (
              <span className="mt-1 block text-[11px] text-[var(--text-muted)] leading-relaxed">
                与当前全局开放模式效果相同。
              </span>
            )}
          </span>
        </label>
      </div>
    </fieldset>

    <section className="space-y-2 border-t border-[var(--border-subtle)] pt-3.5" aria-labelledby="edit-bot-skills">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <h3 id="edit-bot-skills" className="font-medium text-[var(--text-primary)]">技能</h3>
          {skills && (
            <span className="rounded-full bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
              私有 {skills.counts.private}
            </span>
          )}
          {skills && skills.counts.indexVisible > SKILL_INDEX_NAME_ONLY_ABOVE && (
            <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
              <AlertTriangle className="w-3 h-3 shrink-0" />
              索引共 {skills.counts.indexVisible} 个（已超 {SKILL_INDEX_NAME_ONLY_ABOVE}）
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
            当前该 Bot 可见技能（私有 + 共享）共 <strong>{skills.counts.indexVisible}</strong> 个，已超过{' '}
            <strong>{SKILL_INDEX_NAME_ONLY_ABOVE}</strong> 个上限：系统提示词中的技能索引将只注入技能名称、不注入触发描述。建议清理低频技能或设置{' '}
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
            重试
          </button>
        </p>
      ) : (skills?.private.length ?? 0) === 0 ? (
        <p className="rounded-[var(--radius-md)] border border-dashed border-[var(--border-subtle)] px-3 py-3.5 text-center text-[10.5px] leading-relaxed text-[var(--text-muted)]">
          这个 Bot 还没有私有技能。把{' '}
          <span className="font-mono break-all">{skills?.roots.private ?? '~/.pi-bot/bots/<id>/skills'}/&lt;name&gt;/SKILL.md</span>{' '}
          放进去即可，下次对话自动生效。
        </p>
      ) : (
        <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {skills?.private.map((skill) => (
            <SkillRow key={skill.name} skill={skill} />
          ))}
        </div>
      )}
      <p className="text-[10.5px] leading-relaxed text-[var(--text-muted)]">
        只读展示：技能是磁盘上的目录，这里不新建也不删除。同名的会覆盖共享技能。
      </p>
    </section>
    {botId ? <BotSecretsSection botId={botId} active={modalOpen && active} /> : null}
  </div>
);

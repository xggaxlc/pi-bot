import React from 'react';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { BotSecretsSection } from '../../components/BotSecretsSection';
import type { AcpPermissionMode, Capability, Decision, SecurityPreset, SkillCatalog } from '../../types';
import { CopyPath, SKILL_INDEX_NAME_ONLY_ABOVE, SkillRow } from '../settings/SkillRow';
import { SECURITY_PRESET_LABELS } from './useEditBotForm';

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

const RULE_DECISION_LABEL: Record<Decision, string> = {
  allow: '始终允许',
  ask: '需审批',
  deny: '始终拒绝',
};

const ACP_MODE_HINTS: Record<AcpPermissionMode, string> = {
  follow_policy: '将遵循上方平台安全策略，并在界面弹出审批确认卡。',
  ask: '当前设为「每次询问」，需要确认的工具操作会始终弹窗等待确认。',
  auto_allow: '当前设为「自动允许」，外部智能体调用工具时不会触发平台弹窗。',
  read_only: '当前设为「仅只读」，所有写入文件与执行命令都会被直接拒绝。',
  deny_all: '当前设为「全部拒绝」，外部智能体无法执行工具调用。',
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
        <legend className="font-medium text-[var(--text-primary)] mb-1">安全策略</legend>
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
                跟随全局
                {globalSecurityPreset && (
                  <span className="ml-1 font-normal text-[var(--text-secondary)]">
                    （{SECURITY_PRESET_LABELS[globalSecurityPreset]}）
                  </span>
                )}
              </span>
              <span className="block text-[11px] text-[var(--text-muted)] leading-relaxed mt-0.5">
                不单独覆盖预设，按平台全局安全基准执行。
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
              <span className="block font-medium text-[var(--text-primary)]">严格（Strict）</span>
              <span className="block text-[11px] text-[var(--text-muted)] leading-relaxed mt-0.5">
                工作区外写入与高危命令彻底禁止，Shell 与网络均需人工审批；全局开放时也可单独收紧。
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
              <span className="block font-medium text-[var(--text-primary)]">标准（Standard）</span>
              <span className="block text-[11px] text-[var(--text-muted)] leading-relaxed mt-0.5">
                常规开发放行，工作区外写入拒绝，高危命令需人工审批；全局开放时也可收紧保护此 Bot。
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
              <span className="block font-medium text-[var(--text-primary)]">开放（Open）</span>
              <span className="block text-[11px] text-[var(--text-muted)] leading-relaxed mt-0.5">
                常规操作免审批直接放行；secrets/ 与明确拒绝规则仍然受保护。
              </span>
            </span>
          </label>
        </div>

        {ruleEntries.length > 0 && (
          <div className="pt-1.5 space-y-1.5">
            <div className="text-[11px] text-[var(--text-secondary)]">按能力细粒度覆盖（点击 × 移除）：</div>
            <div className="flex flex-wrap gap-1.5">
              {ruleEntries.map(([cap, decision]) => (
                <span
                  key={cap}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2.5 py-0.5 text-[11px] text-[var(--text-primary)]"
                >
                  <code className="font-mono text-[10.5px]">{cap}</code>
                  <span className="text-[var(--text-muted)]">· {RULE_DECISION_LABEL[decision]}</span>
                  <button
                    type="button"
                    aria-label={`移除能力规则 ${cap}`}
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
            ACP 外部智能体（<code className="font-mono text-[var(--text-primary)]">{acpAgentId}</code>）：
            {ACP_MODE_HINTS[acpPermissionMode ?? 'follow_policy']}
            <span className="text-[var(--text-muted)]">（可在全局「平台设置 → ACP」调整权限模式）</span>
          </div>
        )}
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
};

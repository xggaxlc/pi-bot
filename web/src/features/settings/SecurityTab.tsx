import React from 'react';
import { AlertCircle, Check, Eye, Shield, ShieldAlert, ShieldCheck } from 'lucide-react';
import type {
  BackgroundApprovalPolicy,
  Capability,
  Decision,
  SecurityPolicy,
  SecurityPreset,
} from '../../types';
import { PasswordSettingsCard } from './PasswordSettingsCard';
import { useI18n } from '../../lib/i18n';

export interface SecurityTabProps {
  policy: SecurityPolicy | null;
  presets?: Record<SecurityPreset, Record<Capability, Decision>> | null;
  loading: boolean;
  error?: string;
  /** 保存中：禁用卡片防连点，并显示「保存中…」。 */
  saving?: boolean;
  /** 上一次保存失败的文案；保留旧 policy，只在页内提示。 */
  saveError?: string;
  disabled?: boolean;
  onSave: (next: SecurityPolicy) => void;
  onRetry?: () => void;
}

interface PresetOption {
  id: SecurityPreset;
  title: string;
  subtitle: string;
  badge?: string;
  badgeTone?: string;
  icon: React.ComponentType<{ className?: string }>;
  description: string;
}

function getPresetCopy(t: ReturnType<typeof useI18n>['t'], id: SecurityPreset) {
  if (id === 'readonly') return { title: t('settings.security.presetReadonlyTitle'), badge: t('settings.security.presetReadonlyBadge'), description: t('settings.security.presetReadonlyDesc') };
  if (id === 'strict') return { title: t('settings.security.presetStrictTitle'), badge: t('settings.security.presetStrictBadge'), description: t('settings.security.presetStrictDesc') };
  if (id === 'standard') return { title: t('settings.security.presetStandardTitle'), badge: t('settings.security.presetStandardBadge'), description: t('settings.security.presetStandardDesc') };
  return { title: t('settings.security.presetOpenTitle'), badge: t('settings.security.presetOpenBadge'), description: t('settings.security.presetOpenDesc') };
}

function getBgCopy(t: ReturnType<typeof useI18n>['t'], value: BackgroundApprovalPolicy) {
  if (value === 'auto_allow') return { label: t('settings.security.bgAutoLabel'), badge: t('settings.security.bgAutoBadge'), description: t('settings.security.bgAutoDesc') };
  if (value === 'ask') return { label: t('settings.security.bgAskLabel'), badge: undefined, description: t('settings.security.bgAskDesc') };
  return { label: t('settings.security.bgDenyLabel'), badge: undefined, description: t('settings.security.bgDenyDesc') };
}

const PRESET_OPTIONS: PresetOption[] = [
  {
    id: 'readonly',
    title: '只读',
    subtitle: 'Read-only',
    badge: '只读分析',
    badgeTone: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/25',
    icon: Eye,
    description: '仅允许工作区内读取与分析；写文件、Shell、平台写一律禁止，联网与越界读需人工审批。',
  },
  {
    id: 'strict',
    title: '严格',
    subtitle: 'Strict',
    badge: '高安全',
    badgeTone: 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]',
    icon: ShieldCheck,
    description: '工作区外写入与高危命令彻底禁止，Shell 执行与网络访问均需人工审批。适合高敏感环境。',
  },
  {
    id: 'standard',
    title: '标准',
    subtitle: 'Standard',
    badge: '推荐',
    badgeTone:
      'bg-[var(--accent-brand-soft)] text-[var(--accent-brand-fill,var(--accent-brand))] border border-[color-mix(in_srgb,var(--accent-brand)_28%,transparent)]',
    icon: Shield,
    description: '常规开发放行，工作区外写入拒绝，高危命令（如 rm -rf、sudo、force push 等）需审批。平衡安全与效率。',
  },
  {
    id: 'open',
    title: 'YOLO',
    subtitle: 'YOLO',
    badge: '免审批',
    badgeTone: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/25',
    icon: ShieldAlert,
    description: '默认免审批，允许个别 Bot 单独收紧；平台自身工具仍受 secrets/ 与删除保护等硬红线保护，外部智能体引擎在 YOLO 下可能直接执行自带工具，不再逐次经过平台检查。',
  },
];

const BACKGROUND_OPTIONS: ReadonlyArray<{
  value: BackgroundApprovalPolicy;
  label: string;
  badge?: string;
  description: string;
}> = [
  {
    value: 'auto_allow',
    label: '自动放行（YOLO）',
    badge: '推荐',
    description: '分身与跨 Bot 任务免弹窗直接执行；secrets/、显式 deny 与高危确认仍受保护，定时任务无人工交互。',
  },
  {
    value: 'ask',
    label: '按策略弹窗',
    description: '分身与跨 Bot 任务按全局/Bot 安全策略弹出审批卡等待确认；定时任务遇到审批直接拒绝。',
  },
  {
    value: 'deny',
    label: '保守拒绝',
    description: '后台会话遇到需要审批的操作一律直接拒绝，不暂停等待人工弹窗。',
  },
];

export const SecurityTab: React.FC<SecurityTabProps> = ({
  policy,
  loading,
  error,
  saving = false,
  saveError,
  disabled = false,
  onSave,
  onRetry,
}) => {
  const { t } = useI18n();
  if (loading && !policy) {
    return (
      <div className="h-full min-h-[240px] flex items-center justify-center text-[var(--text-muted)] text-xs">
        {t('settings.security.loading')}
      </div>
    );
  }

  if (error || !policy) {
    return (
      <div className="h-full min-h-[240px] flex flex-col items-center justify-center gap-2 text-center">
        <AlertCircle className="w-5 h-5 text-rose-500" />
        <p className="text-xs text-rose-600 dark:text-rose-400">{error || t('settings.security.loadFailed')}</p>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
          >
            {t('settings.reload')}
          </button>
        )}
      </div>
    );
  }

  const currentPreset = policy.preset;
  const currentBackground = policy.backgroundApproval ?? 'auto_allow';
  const busy = disabled || saving;

  const handleSelectPreset = (preset: SecurityPreset) => {
    if (busy || preset === currentPreset) return;
    // 点击即写：不做乐观更新，等 PUT 成功后由外层用响应里的 policy 移动选中态。
    onSave({ ...policy, preset });
  };

  const handleSelectBackground = (backgroundApproval: BackgroundApprovalPolicy) => {
    if (busy || backgroundApproval === currentBackground) return;
    onSave({ ...policy, backgroundApproval });
  };

  return (
    <div className="space-y-4">
      <div>
        <div className="flex items-center justify-between gap-3">
          <h3 className="shrink-0 text-sm font-semibold leading-5 text-[var(--text-primary)]">
            {t('settings.security.presetHeading')}
          </h3>
          {/* 状态区始终渲染并固定高度：出现/消失不撑开布局，下方卡片不会上下抖动。 */}
          <div
            data-testid="security-save-status"
            className="flex h-5 min-w-0 items-center justify-end gap-1.5 overflow-hidden text-xs"
          >
            {saving ? (
              <span className="whitespace-nowrap text-[var(--text-muted)]">{t('settings.security.saving')}</span>
            ) : saveError ? (
              <span
                role="alert"
                title={saveError}
                className="flex min-w-0 items-center gap-1.5 text-rose-600 dark:text-rose-400"
              >
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{saveError}</span>
              </span>
            ) : null}
          </div>
        </div>
        <p className="mt-1 text-xs text-[var(--text-secondary)] leading-relaxed">
          {t('settings.security.presetIntro')}
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {PRESET_OPTIONS.map((item) => {
          const isSelected = currentPreset === item.id;
          const Icon = item.icon;
          const copy = getPresetCopy(t, item.id);

          return (
            <button
              key={item.id}
              type="button"
              disabled={busy}
              onClick={() => handleSelectPreset(item.id)}
              className={`relative flex flex-col text-left p-4 rounded-[var(--radius-lg)] border transition-colors cursor-pointer select-none ${
                isSelected
                  ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] text-[var(--text-primary)] ring-1 ring-[var(--accent-brand)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[var(--border-strong)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              <div className="flex items-center justify-between w-full mb-3">
                <div
                  className={`size-8 rounded-[var(--radius-md)] flex items-center justify-center shrink-0 ${
                    isSelected
                      ? 'bg-[var(--accent-brand)] text-[var(--accent-brand-fg)]'
                      : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                  }`}
                >
                  <Icon className="size-4" />
                </div>
                {copy.badge && (
                  <span
                    className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${
                      item.badgeTone ?? 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {copy.badge}
                  </span>
                )}
              </div>

              <div className="flex items-baseline gap-1.5">
                <span className="text-sm font-bold text-[var(--text-primary)]">{copy.title}</span>
                {copy.title !== item.subtitle && (
                  <span className="text-xs font-medium text-[var(--text-muted)]">
                    ({item.subtitle})
                  </span>
                )}
              </div>

              <p className="mt-2 text-xs leading-relaxed flex-1 text-[var(--text-secondary)]">
                {copy.description}
              </p>

              <div className="mt-4 pt-3 border-t border-[var(--border-subtle)] flex items-center justify-between text-xs">
                <span
                  className={`text-[11px] font-medium ${
                    isSelected ? 'text-[var(--accent-brand)]' : 'text-[var(--text-muted)]'
                  }`}
                >
                  {isSelected ? t('settings.security.selectedBadge') : t('settings.security.clickSwitch')}
                </span>
                {isSelected && (
                  <div className="size-5 rounded-full bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] flex items-center justify-center shadow-[var(--shadow-xs)]">
                    <Check className="size-3" />
                  </div>
                )}
              </div>
            </button>
          );
        })}
      </div>

      <div className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 space-y-3">
        <div>
          <div className="text-xs font-semibold text-[var(--text-primary)]">{t('settings.security.bgHeading')}</div>
          <p className="text-[11px] text-[var(--text-secondary)] mt-0.5 leading-relaxed">
            {t('settings.security.bgIntroPrefix')}<code className="font-mono">secrets/</code>{t('settings.security.bgIntroSuffix')}
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5" role="radiogroup" aria-label={t('settings.security.bgHeading')}>
          {BACKGROUND_OPTIONS.map((opt) => {
            const selected = opt.value === currentBackground;
            const bgCopy = getBgCopy(t, opt.value);
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={busy}
                onClick={() => handleSelectBackground(opt.value)}
                className={`flex flex-col text-left rounded-[var(--radius-md)] border p-3 transition-colors ${
                  selected
                    ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] ring-1 ring-[var(--accent-brand)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]'
                } ${busy ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}
              >
                <div className="flex w-full min-h-4 items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                    <span className="text-xs font-medium text-[var(--text-primary)]">{bgCopy.label}</span>
                    {bgCopy.badge && (
                      <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] bg-[var(--bg-hover)] text-[var(--text-secondary)]">
                        {bgCopy.badge}
                      </span>
                    )}
                  </div>
                  {selected ? (
                    <span
                      aria-hidden="true"
                      className="size-4 shrink-0 rounded-full bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] flex items-center justify-center shadow-[var(--shadow-xs)]"
                    >
                      <Check className="size-2.5" />
                    </span>
                  ) : (
                    <span aria-hidden="true" className="size-4 shrink-0" />
                  )}
                </div>
                <p className="text-[11px] text-[var(--text-muted)] mt-1.5 leading-relaxed">{bgCopy.description}</p>
              </button>
            );
          })}
        </div>
      </div>

      <PasswordSettingsCard />
    </div>
  );
};

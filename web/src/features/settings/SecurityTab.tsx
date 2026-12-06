import React from 'react';
import { AlertCircle, Check, Shield, ShieldAlert, ShieldCheck } from 'lucide-react';
import type {
  BackgroundApprovalPolicy,
  Capability,
  Decision,
  SecurityPolicy,
  SecurityPreset,
} from '../../types';
import { PasswordSettingsCard } from './PasswordSettingsCard';

export interface SecurityTabProps {
  policy: SecurityPolicy | null;
  presets?: Record<SecurityPreset, Record<Capability, Decision>> | null;
  loading: boolean;
  error?: string;
  disabled?: boolean;
  onChange: (next: SecurityPolicy) => void;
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

const PRESET_OPTIONS: PresetOption[] = [
  {
    id: 'strict',
    title: '严格',
    subtitle: 'Strict',
    badge: '最高安全',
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
    title: '开放',
    subtitle: 'Open',
    badge: '免审批',
    badgeTone: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/25',
    icon: ShieldAlert,
    description: '默认免审批，允许个别 Bot 单独收紧；secrets/ 目录与高危确认等硬红线仍受保护。',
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
  disabled = false,
  onChange,
  onRetry,
}) => {
  if (loading && !policy) {
    return (
      <div className="h-full min-h-[240px] flex items-center justify-center text-[var(--text-muted)] text-xs">
        读取安全策略中…
      </div>
    );
  }

  if (error || !policy) {
    return (
      <div className="h-full min-h-[240px] flex flex-col items-center justify-center gap-2 text-center">
        <AlertCircle className="w-5 h-5 text-rose-500" />
        <p className="text-xs text-rose-600 dark:text-rose-400">{error || '读取安全策略失败'}</p>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
          >
            重新读取
          </button>
        )}
      </div>
    );
  }

  const currentPreset = policy.preset;
  const currentBackground = policy.backgroundApproval ?? 'auto_allow';

  const handleSelectPreset = (preset: SecurityPreset) => {
    if (disabled || preset === currentPreset) return;
    onChange({ ...policy, preset });
  };

  const handleSelectBackground = (backgroundApproval: BackgroundApprovalPolicy) => {
    if (disabled || backgroundApproval === currentBackground) return;
    onChange({ ...policy, backgroundApproval });
  };

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-[var(--text-primary)]">安全级别预设</h3>
        <p className="mt-1 text-xs text-[var(--text-secondary)] leading-relaxed">
          统一控制智能体执行 Shell、读写文件与调用网络时的拦截与审批基准。
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
        {PRESET_OPTIONS.map((item) => {
          const isSelected = currentPreset === item.id;
          const Icon = item.icon;

          return (
            <button
              key={item.id}
              type="button"
              disabled={disabled}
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
                {item.badge && (
                  <span
                    className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${
                      item.badgeTone ?? 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
              </div>

              <div className="flex items-baseline gap-1.5">
                <span className="text-sm font-bold text-[var(--text-primary)]">{item.title}</span>
                <span className="text-xs font-medium text-[var(--text-muted)]">
                  ({item.subtitle})
                </span>
              </div>

              <p className="mt-2 text-xs leading-relaxed flex-1 text-[var(--text-secondary)]">
                {item.description}
              </p>

              <div className="mt-4 pt-3 border-t border-[var(--border-subtle)] flex items-center justify-between text-xs">
                <span
                  className={`text-[11px] font-medium ${
                    isSelected ? 'text-[var(--accent-brand)]' : 'text-[var(--text-muted)]'
                  }`}
                >
                  {isSelected ? '✓ 当前生效' : '点击切换'}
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
          <div className="text-xs font-semibold text-[var(--text-primary)]">后台会话审批策略</div>
          <p className="text-[11px] text-[var(--text-secondary)] mt-0.5 leading-relaxed">
            控制分身（subagent）、跨 Bot 任务与定时会话的权限处理；任何模式下都不会绕过显式 deny 规则与{' '}
            <code className="font-mono">secrets/</code> 保护。
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5" role="radiogroup" aria-label="后台会话审批策略">
          {BACKGROUND_OPTIONS.map((opt) => {
            const selected = opt.value === currentBackground;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled}
                onClick={() => handleSelectBackground(opt.value)}
                className={`text-left rounded-[var(--radius-md)] border p-3 transition-colors ${
                  selected
                    ? 'border-[var(--accent-brand)] bg-[color-mix(in_srgb,var(--accent-brand-soft)_50%,transparent)]'
                    : 'border-[var(--border-subtle)] hover:border-[var(--border-strong)] bg-[var(--bg-surface)]'
                } ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}
              >
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-medium text-[var(--text-primary)]">{opt.label}</span>
                  {opt.badge && (
                    <span className="rounded px-1.5 py-0.5 text-[10px] bg-[var(--bg-hover)] text-[var(--text-secondary)]">
                      {opt.badge}
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-[var(--text-muted)] mt-1.5 leading-relaxed">{opt.description}</p>
              </button>
            );
          })}
        </div>
      </div>

      <PasswordSettingsCard />
    </div>
  );
};

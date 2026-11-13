import React from 'react';
import { AlertCircle, Check, Shield, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { Capability, Decision, SandboxStatus, SecurityPolicy, SecurityPreset } from '../../types';
import { SandboxSection } from './SandboxSection';

export interface SecurityTabProps {
  policy: SecurityPolicy | null;
  presets?: Record<SecurityPreset, Record<Capability, Decision>> | null;
  /** D233：本机命令沙箱现状（只读部分）；模式本身在 `policy.sandbox`。 */
  sandbox?: SandboxStatus | null;
  sandboxRechecking?: boolean;
  /** 真跑一次沙箱探测（`GET /api/security?recheck=1`）。 */
  onRecheckSandbox?: () => void;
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
    badgeTone: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25',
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
    description: '完全放行（免审批）：所有命令、文件读写与网络均自动执行，绝不弹出任何权限审批。',
  },
];

export const SecurityTab: React.FC<SecurityTabProps> = ({
  policy,
  sandbox,
  sandboxRechecking = false,
  onRecheckSandbox,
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

  const handleSelectPreset = (preset: SecurityPreset) => {
    if (disabled || preset === currentPreset) return;
    onChange({ ...policy, preset });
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
              className={`relative flex flex-col text-left p-4 rounded-[var(--radius-xl)] border transition-all cursor-pointer select-none ${
                isSelected
                  ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] text-[var(--text-primary)] shadow-[var(--shadow-sm)] ring-1 ring-[var(--accent-brand)]'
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

      <SandboxSection
        mode={policy.sandbox ?? 'auto'}
        status={sandbox}
        disabled={disabled}
        rechecking={sandboxRechecking}
        onModeChange={(mode) => {
          if (disabled) return;
          onChange({ ...policy, sandbox: mode });
        }}
        onRecheck={onRecheckSandbox}
      />
    </div>
  );
};

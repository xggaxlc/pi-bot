import React from 'react';
import { AlertCircle, Check, Shield, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { Capability, Decision, SecurityPolicy, SecurityPreset } from '../../types';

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
    badgeTone: 'bg-zinc-100 text-zinc-600',
    icon: ShieldCheck,
    description: '工作区外写入与高危命令彻底禁止，Shell 执行与网络访问均需人工审批。适合高敏感环境。',
  },
  {
    id: 'standard',
    title: '标准',
    subtitle: 'Standard',
    badge: '推荐',
    badgeTone: 'bg-emerald-50 text-emerald-700 border border-emerald-200/70',
    icon: Shield,
    description: '常规开发放行，工作区外写入拒绝，高危命令（如 rm -rf、sudo、force push 等）需审批。平衡安全与效率。',
  },
  {
    id: 'open',
    title: '开放',
    subtitle: 'Open',
    badge: '免审批',
    badgeTone: 'bg-emerald-50 text-emerald-700 border border-emerald-200/70',
    icon: ShieldAlert,
    description: '完全放行（免审批）：所有命令、文件读写与网络均自动执行，绝不弹出任何权限审批。',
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
      <div className="h-full min-h-[240px] flex items-center justify-center text-zinc-400 text-xs">
        读取安全策略中…
      </div>
    );
  }

  if (error || !policy) {
    return (
      <div className="h-full min-h-[240px] flex flex-col items-center justify-center gap-2 text-center">
        <AlertCircle className="w-5 h-5 text-red-500" />
        <p className="text-xs text-red-600">{error || '读取安全策略失败'}</p>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="px-3 py-1.5 rounded-xl border border-zinc-200 text-xs text-zinc-700 hover:bg-zinc-50 transition-colors cursor-pointer"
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
    onChange({ preset });
  };

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-zinc-900">安全级别预设</h3>
        <p className="mt-1 text-xs text-zinc-500 leading-relaxed">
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
              className={`relative flex flex-col text-left p-4 rounded-2xl border transition-all cursor-pointer select-none ${
                isSelected
                  ? 'border-zinc-900 bg-zinc-900 text-white shadow-sm ring-1 ring-zinc-900'
                  : 'border-zinc-200/90 bg-white hover:border-zinc-300 text-zinc-800 hover:bg-zinc-50/50'
              }`}
            >
              <div className="flex items-center justify-between w-full mb-3">
                <div
                  className={`size-8 rounded-xl flex items-center justify-center shrink-0 ${
                    isSelected ? 'bg-zinc-800 text-white' : 'bg-zinc-100 text-zinc-700'
                  }`}
                >
                  <Icon className="size-4" />
                </div>
                {item.badge && (
                  <span
                    className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${
                      isSelected
                        ? 'bg-zinc-800 text-zinc-200'
                        : item.badgeTone ?? 'bg-zinc-100 text-zinc-600'
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
              </div>

              <div className="flex items-baseline gap-1.5">
                <span className="text-sm font-bold">{item.title}</span>
                <span
                  className={`text-xs font-medium ${
                    isSelected ? 'text-zinc-400' : 'text-zinc-400'
                  }`}
                >
                  ({item.subtitle})
                </span>
              </div>

              <p
                className={`mt-2 text-xs leading-relaxed flex-1 ${
                  isSelected ? 'text-zinc-300' : 'text-zinc-500'
                }`}
              >
                {item.description}
              </p>

              <div className="mt-4 pt-3 border-t border-zinc-100/10 flex items-center justify-between text-xs">
                <span
                  className={`text-[11px] font-medium ${
                    isSelected ? 'text-emerald-400' : 'text-transparent'
                  }`}
                >
                  {isSelected ? '✓ 当前生效' : '点击切换'}
                </span>
                {isSelected && (
                  <div className="size-5 rounded-full bg-emerald-500 text-white flex items-center justify-center shadow-2xs">
                    <Check className="size-3" />
                  </div>
                )}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
};

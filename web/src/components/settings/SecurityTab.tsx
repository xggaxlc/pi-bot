import React, { useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  Clock,
  Moon,
  Plus,
  RotateCcw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { Capability, Decision, SecurityPolicy, SecurityPreset } from '../../types';

export interface SecurityTabProps {
  policy: SecurityPolicy | null;
  presets: Record<SecurityPreset, Record<Capability, Decision>> | null;
  loading: boolean;
  error?: string;
  disabled?: boolean;
  onChange: (next: SecurityPolicy) => void;
  onRetry?: () => void;
}

interface CapabilityMeta {
  key: Capability;
  label: string;
  desc: string;
  dangerous?: boolean;
}

const CAPABILITY_LIST: CapabilityMeta[] = [
  {
    key: 'fs.read.outside',
    label: '工作区外文件读取 (fs.read.outside)',
    desc: '读取工作区外的文件或系统目录（已上传文件除外）',
  },
  {
    key: 'fs.write.outside',
    label: '工作区外文件写入 (fs.write.outside)',
    desc: '在工作区外创建、修改或删除文件，潜在系统风险较高',
    dangerous: true,
  },
  {
    key: 'shell',
    label: 'Shell 执行 (shell)',
    desc: '在系统终端执行常规 bash 或 powershell 命令',
  },
  {
    key: 'shell.dangerous',
    label: '高危命令 (shell.dangerous)',
    desc: '匹配高危关键字的命令（如 rm -rf、sudo、force push 等）',
    dangerous: true,
  },
  {
    key: 'network',
    label: '网络出站 (network)',
    desc: '执行网页搜索 (web_search)、抓取 (web_fetch) 或出站 MCP 插件',
  },
  {
    key: 'fs.read.inside',
    label: '工作区内文件读取 (fs.read.inside)',
    desc: '读取当前工作区内的代码与文本文件',
  },
  {
    key: 'fs.write.inside',
    label: '工作区内文件写入 (fs.write.inside)',
    desc: '在当前工作区内新增或编辑代码与文档',
  },
  {
    key: 'bot.message',
    label: 'Bot 间协作 (bot.message)',
    desc: '向其他 Bot 派发任务 (assign_task)、发送消息或打断任务',
  },
  {
    key: 'memory.write.user',
    label: '全局记忆写入 (memory.write.user)',
    desc: '修改跨 Bot 共享的全局用户记忆文件 (USER.md)',
  },
];

const PRESET_OPTIONS: Array<{
  id: SecurityPreset;
  title: string;
  tagline: string;
  badge: string;
}> = [
  {
    id: 'strict',
    title: '严格 (Strict)',
    tagline: '工作区外写与高危命令禁止，Shell 与网络均需人工审批',
    badge: '最安全',
  },
  {
    id: 'standard',
    title: '标准 (Standard)',
    tagline: '常规开发放行，工作区外写拒绝，高危命令需审批（推荐）',
    badge: '推荐',
  },
  {
    id: 'open',
    title: '开放 (Open)',
    tagline: '工作区与网络全面放行，仅极度危险命令保留审批',
    badge: '完全放行',
  },
];

const DEFAULT_PROBLEMATIC = [
  'rm -rf',
  'sudo ',
  'git push --force',
  'git push -f',
  'docker rm',
  'mkfs',
  'shutdown',
  'reboot',
  'dd if=',
];

export const SecurityTab: React.FC<SecurityTabProps> = ({
  policy,
  presets,
  loading,
  error,
  disabled = false,
  onChange,
  onRetry,
}) => {
  const [newPattern, setNewPattern] = useState('');
  const [patternInputError, setPatternInputError] = useState('');

  if (loading && !policy) {
    return (
      <div className="h-full min-h-[240px] flex items-center justify-center text-zinc-400">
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
            className="px-3 py-1.5 rounded-xl border border-zinc-200 text-xs text-zinc-700 hover:bg-zinc-50 transition-colors"
          >
            重新读取
          </button>
        )}
      </div>
    );
  }

  const isUnattended = Boolean(policy.unattended);
  const currentPreset = policy.preset;

  const handleToggleUnattended = () => {
    if (disabled) return;
    onChange({
      ...policy,
      unattended: !isUnattended,
    });
  };

  const handleSelectPreset = (preset: SecurityPreset) => {
    if (disabled) return;
    const presetRules = presets?.[preset] ?? {};
    onChange({
      ...policy,
      preset,
      rules: { ...presetRules, ...policy.rules },
    });
  };

  const handleResetPresetRules = () => {
    if (disabled) return;
    const presetRules = presets?.[currentPreset] ?? {};
    onChange({
      ...policy,
      rules: { ...presetRules },
    });
  };

  const handleDecisionChange = (capability: Capability, decision: Decision) => {
    if (disabled) return;
    onChange({
      ...policy,
      rules: {
        ...policy.rules,
        [capability]: decision,
      },
    });
  };

  const handleAddPattern = () => {
    const trimmed = newPattern.trim();
    if (!trimmed) return;
    const exists = policy.dangerousPatterns.some(
      (p) => p.toLowerCase() === trimmed.toLowerCase(),
    );
    if (exists) {
      setPatternInputError('该命令词已在列表中');
      return;
    }
    setPatternInputError('');
    onChange({
      ...policy,
      dangerousPatterns: [...policy.dangerousPatterns, trimmed],
    });
    setNewPattern('');
  };

  const handleRemovePattern = (patternToRemove: string) => {
    if (disabled) return;
    onChange({
      ...policy,
      dangerousPatterns: policy.dangerousPatterns.filter((p) => p !== patternToRemove),
    });
  };

  const handleResetDefaultPatterns = () => {
    if (disabled) return;
    onChange({
      ...policy,
      dangerousPatterns: [...DEFAULT_PROBLEMATIC],
    });
  };

  const handleTimeoutChange = (seconds: number) => {
    if (disabled) return;
    const valid = Math.max(5, Math.min(86400, Math.round(seconds)));
    onChange({
      ...policy,
      askTimeoutSec: valid,
    });
  };

  return (
    <div className="space-y-6">
      {/* 1. 无人值守模式置顶开关 */}
      <section
        className={`p-4 rounded-2xl border transition-all ${
          isUnattended
            ? 'border-amber-300 bg-amber-50/70 shadow-2xs'
            : 'border-zinc-200/90 bg-zinc-50/50'
        }`}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div
              className={`p-2 rounded-xl flex items-center justify-center flex-shrink-0 ${
                isUnattended ? 'bg-amber-100 text-amber-800' : 'bg-zinc-100 text-zinc-600'
              }`}
            >
              <Moon className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-semibold text-zinc-900">
                  无人值守模式 (Unattended Mode)
                </h3>
                {isUnattended && (
                  <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-amber-200/80 text-amber-900">
                    生效中
                  </span>
                )}
              </div>
              <p className="mt-1 text-[11px] text-zinc-600 leading-relaxed">
                开启后，所有需要人工审批的操作将<span className="font-semibold text-amber-900">自动拒绝</span>，防止夜间或无人值守时任务卡死等待。
              </p>
              {isUnattended && (
                <div className="mt-2.5 flex items-center gap-1.5 text-[11px] text-amber-800 font-medium">
                  <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
                  <span>此时任何计算为「需审批 (ask)」的操作都将直接拦截并报告策略禁止，绝不挂起任务。</span>
                </div>
              )}
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={isUnattended}
            disabled={disabled}
            onClick={handleToggleUnattended}
            className={`relative flex-shrink-0 w-11 h-6 rounded-full transition-colors cursor-pointer disabled:cursor-not-allowed ${
              isUnattended ? 'bg-amber-500' : 'bg-zinc-300'
            }`}
          >
            <span
              className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow-xs transition-transform ${
                isUnattended ? 'translate-x-5' : ''
              }`}
            />
          </button>
        </div>
      </section>

      {/* 2. 安全级别预设 */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="font-medium text-zinc-800">安全级别预设</h3>
            <p className="mt-0.5 text-[11px] text-zinc-400">
              全局安全基准，决定默认的审批与放行策略；下方能力列表可单独微调。
            </p>
          </div>
          <button
            type="button"
            onClick={handleResetPresetRules}
            disabled={disabled}
            className="flex items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100 px-2 py-1 rounded-lg transition-colors cursor-pointer"
            title="将所有微调项恢复为当前预设的默认决策"
          >
            <RotateCcw className="w-3 h-3" />
            重置为预设默认
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          {PRESET_OPTIONS.map((item) => {
            const isSelected = currentPreset === item.id;
            return (
              <button
                key={item.id}
                type="button"
                disabled={disabled}
                onClick={() => handleSelectPreset(item.id)}
                className={`flex flex-col text-left p-3 rounded-xl border transition-all cursor-pointer ${
                  isSelected
                    ? 'border-zinc-900 bg-zinc-900 text-white shadow-xs'
                    : 'border-zinc-200 bg-white hover:border-zinc-300 text-zinc-800'
                }`}
              >
                <div className="flex items-center justify-between w-full">
                  <span className="text-xs font-semibold">{item.title}</span>
                  <span
                    className={`text-[9.5px] px-1.5 py-0.5 rounded-full font-medium ${
                      isSelected
                        ? 'bg-zinc-800 text-zinc-200'
                        : 'bg-zinc-100 text-zinc-500'
                    }`}
                  >
                    {item.badge}
                  </span>
                </div>
                <p
                  className={`mt-1.5 text-[10.5px] leading-relaxed line-clamp-2 ${
                    isSelected ? 'text-zinc-300' : 'text-zinc-500'
                  }`}
                >
                  {item.tagline}
                </p>
              </button>
            );
          })}
        </div>
      </section>

      {/* 3. 各项能力决策微调 */}
      <section className="space-y-3">
        <div>
          <h3 className="font-medium text-zinc-800">能力项决策微调</h3>
          <p className="mt-0.5 text-[11px] text-zinc-400">
            按能力单独指定策略。预设规则会被此处的单项选择覆盖。
          </p>
        </div>

        <div className="divide-y divide-zinc-100 rounded-xl border border-zinc-200 bg-white overflow-hidden">
          {CAPABILITY_LIST.map((item) => {
            const basePresetDecision = presets?.[currentPreset]?.[item.key] ?? 'ask';
            const currentDecision: Decision =
              policy.rules[item.key] ?? basePresetDecision;

            return (
              <div
                key={item.key}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 px-3.5 py-2.5 hover:bg-zinc-50/50 transition-colors"
              >
                <div className="min-w-0 pr-2">
                  <div className="flex items-center gap-1.5">
                    <span className="font-medium text-xs text-zinc-800">
                      {item.label}
                    </span>
                    {item.dangerous && (
                      <span className="px-1 py-0.2 rounded text-[9.5px] font-medium bg-red-50 text-red-600 border border-red-200">
                        高危
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[11px] text-zinc-400 leading-tight">
                    {item.desc}
                  </p>
                </div>

                <div className="flex items-center gap-2 flex-shrink-0 self-end sm:self-auto">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      currentDecision === 'allow'
                        ? 'bg-emerald-500'
                        : currentDecision === 'ask'
                        ? isUnattended
                          ? 'bg-amber-500 ring-2 ring-amber-200'
                          : 'bg-amber-500'
                        : 'bg-rose-500'
                    }`}
                    title={
                      currentDecision === 'ask' && isUnattended
                        ? '需审批（无人值守模式将自动拒绝）'
                        : currentDecision
                    }
                  />

                  <div className="relative">
                    <select
                      value={currentDecision}
                      disabled={disabled}
                      onChange={(e) =>
                        handleDecisionChange(item.key, e.target.value as Decision)
                      }
                      className="appearance-none pl-2.5 pr-7 py-1 rounded-lg border border-zinc-200 bg-white text-xs font-medium text-zinc-800 outline-none cursor-pointer hover:border-zinc-300 transition-colors disabled:bg-zinc-50"
                    >
                      <option value="allow">允许 (allow)</option>
                      <option value="ask">
                        {isUnattended ? '需审批 [将自动拒绝]' : '需审批 (ask)'}
                      </option>
                      <option value="deny">拒绝 (deny)</option>
                    </select>
                    <ChevronDown className="w-3 h-3 text-zinc-400 absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 4. 高危命令词 */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="font-medium text-zinc-800">高危命令词</h3>
            <p className="mt-0.5 text-[11px] text-zinc-400 leading-relaxed">
              匹配以下关键字的 Shell 命令将归入高危命令 (shell.dangerous) 进行拦截或审批。
            </p>
          </div>
          <button
            type="button"
            onClick={handleResetDefaultPatterns}
            disabled={disabled}
            className="flex items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100 px-2 py-1 rounded-lg transition-colors cursor-pointer"
            title="恢复系统默认的高危命令关键字"
          >
            <RotateCcw className="w-3 h-3" />
            恢复默认词
          </button>
        </div>

        {/* 标签可视化列表 */}
        <div className="p-3 rounded-xl border border-zinc-200 bg-zinc-50/40 min-h-[64px] flex flex-wrap gap-1.5 items-center">
          {policy.dangerousPatterns.map((pattern) => (
            <span
              key={pattern}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-zinc-200/90 shadow-2xs text-[11.5px] font-mono text-zinc-800"
            >
              <span>{pattern}</span>
              <button
                type="button"
                disabled={disabled}
                onClick={() => handleRemovePattern(pattern)}
                className="text-zinc-400 hover:text-red-600 rounded-full p-0.5 transition-colors cursor-pointer"
                title={`删除 ${pattern}`}
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          ))}

          {policy.dangerousPatterns.length === 0 && (
            <span className="text-[11px] text-zinc-400">
              当前未配置任何高危关键字。
            </span>
          )}
        </div>

        {/* 添加输入框 */}
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={newPattern}
              disabled={disabled}
              placeholder="输入危险关键字（例如 chmod 777），回车或点击添加"
              onChange={(e) => {
                setNewPattern(e.target.value);
                if (patternInputError) setPatternInputError('');
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAddPattern();
                }
              }}
              className="flex-1 px-3 py-1.5 rounded-xl border border-zinc-200 bg-white text-xs text-zinc-800 placeholder-zinc-400 outline-none focus:border-zinc-400 transition-colors"
            />
            <button
              type="button"
              disabled={disabled || !newPattern.trim()}
              onClick={handleAddPattern}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:bg-zinc-300 disabled:cursor-not-allowed transition-colors shadow-2xs cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              添加
            </button>
          </div>
          {patternInputError && (
            <p className="text-[11px] text-red-600">{patternInputError}</p>
          )}
        </div>
      </section>

      {/* 5. 审批超时时间 */}
      <section className="space-y-2 pt-1 border-t border-zinc-100">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="font-medium text-zinc-800">审批等待超时 (秒)</h3>
            <p className="text-[11px] text-zinc-400">
              触发人工审批卡片后等待用户操作的上限时长，超时后自动按拒绝处理。
            </p>
          </div>
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <Clock className="w-3.5 h-3.5 text-zinc-400" />
            <input
              type="number"
              min={5}
              max={86400}
              step={10}
              disabled={disabled}
              value={policy.askTimeoutSec}
              onChange={(e) => handleTimeoutChange(Number(e.target.value))}
              className="w-24 px-2.5 py-1 text-right rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 outline-none focus:border-zinc-400"
            />
            <span className="text-xs text-zinc-500">秒</span>
          </div>
        </div>
      </section>
    </div>
  );
};

import React, { useState } from 'react';
import { AlertTriangle, Check, Copy, RefreshCw, ShieldCheck, ShieldOff } from 'lucide-react';
import type { SandboxMode, SandboxProblem, SandboxStatus } from '../../types';

/**
 * 安全页里的「硬禁区与命令沙箱」（D233）：模式三选一（自动 / 必须 / 关闭，互斥），现状，起不来时的告警与修复命令。
 *
 * 告警按严重程度分两档：`required` 且不可用（本机 bash 全部拒绝）→ 红；`auto` 且不可用 → 琥珀。修复命令是服务端按
 * 这台机器探测出来的（含实际 bwrap 路径），直接给「复制」。
 */
export interface SandboxSectionProps {
  mode: SandboxMode;
  status?: SandboxStatus | null;
  disabled?: boolean;
  rechecking?: boolean;
  onModeChange: (mode: SandboxMode) => void;
  onRecheck?: () => void;
}

const MODE_OPTIONS: Array<{ id: SandboxMode; title: string; desc: string }> = [
  { id: 'auto', title: '自动（推荐）', desc: '能起沙箱就用；起不来时只靠识别命令文本里的路径拦截，并在这里告警。' },
  { id: 'required', title: '必须有沙箱', desc: '沙箱起不来时，本机命令行直接拒绝执行，不退回命令文本拦截。远程机器不受影响。' },
  { id: 'off', title: '关闭', desc: '仅排查问题时用。硬禁区仍然生效，但只能靠识别命令文本，可以被绕过。' },
];

export const PROBLEM_TITLE: Record<SandboxProblem, string> = {
  missing: '没有 bwrap',
  'bundled-invalid': '自带的 bwrap 校验失败',
  apparmor: 'AppArmor 禁止创建 user namespace',
  container: '运行在容器里',
  'userns-disabled': '内核关闭了 user namespace',
  unsupported: '平台不支持',
  other: '沙箱起不来',
};

const CopyButton: React.FC<{ text: string }> = ({ text }) => {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label="复制命令"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      className="absolute top-1.5 right-1.5 p-1 rounded-[var(--radius-sm)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
    >
      {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
    </button>
  );
};

function statusLine(status: SandboxStatus): string {
  if (status.available) {
    const which = status.kind === 'seatbelt' ? 'macOS Seatbelt' : `bubblewrap（${status.source === 'bundled' ? 'pi-bot 自带' : '系统'}）`;
    return `本机沙箱可用：${which}。`;
  }
  return `本机沙箱不可用：${status.problem ? PROBLEM_TITLE[status.problem] : '原因未知'}。`;
}

export const SandboxSection: React.FC<SandboxSectionProps> = ({ mode, status, disabled = false, rechecking = false, onModeChange, onRecheck }) => {
  const unavailable = status ? !status.available && mode !== 'off' : false;
  const blocking = unavailable && mode === 'required';
  return (
    <div className="pt-2 border-t border-[var(--border-subtle)] space-y-3">
      <div className="space-y-1">
        <h3 className="text-sm font-semibold text-[var(--text-primary)]">硬禁区与命令沙箱</h3>
        <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
          任何预设下（含开放），Bot 的工具都不能读写 pi-bot 数据目录（配置、数据库、其他 Bot 的工作区）、~/.pi、~/.ssh、~/.aws、~/.gnupg，命中直接拒绝、不弹审批；本机命令行默认拿不到 SSH Agent（可按 Bot 单独开启）与 pi-bot 内部环境变量。
          沙箱在系统层面把这些目录对命令行藏起来，网络照常可用。
        </p>
      </div>

      {status && (
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span className={`flex items-center gap-1.5 ${status.available ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-300'}`}>
            {status.available ? <ShieldCheck className="size-3.5" /> : <ShieldOff className="size-3.5" />}
            {statusLine(status)}
          </span>
          {onRecheck && (
            <button
              type="button"
              onClick={onRecheck}
              disabled={rechecking}
              className="flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`size-3 ${rechecking ? 'animate-spin' : ''}`} />
              {rechecking ? '检测中…' : '重新检测'}
            </button>
          )}
        </div>
      )}

      {status && unavailable && (
        <div
          role="alert"
          className={`rounded-[var(--radius-lg)] border p-3 space-y-2 ${
            blocking
              ? 'border-rose-500/40 bg-rose-500/10 text-rose-800 dark:text-rose-200'
              : 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200'
          }`}
        >
          <div className="flex items-start gap-2 text-xs font-medium">
            <AlertTriangle className="size-4 shrink-0 mt-0.5" />
            <span>
              {blocking
                ? '已设为「必须有沙箱」，但本机沙箱不可用：Bot 在本机执行命令会全部被拒绝。'
                : '本机沙箱不可用：Bot 的本机命令只剩命令文本里的路径拦截，可以被绕过。'}
            </span>
          </div>
          {status.fix && <p className="text-[11px] leading-relaxed">{status.fix.summary}</p>}
          {status.fix?.steps.map((step, index) => (
            <div key={index} className="space-y-1">
              <p className="text-[11px] font-medium">{step.title}</p>
              {step.commands && (
                <div className="relative">
                  <pre className="text-[11px] leading-relaxed font-mono whitespace-pre-wrap break-all rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] p-2 pr-8">
                    {step.commands}
                  </pre>
                  <CopyButton text={step.commands} />
                </div>
              )}
              {step.note && <p className="text-[11px] opacity-80 leading-relaxed">{step.note}</p>}
            </div>
          ))}
          {status.reason && (
            <details className="text-[11px]">
              <summary className="cursor-pointer opacity-80">探测原文</summary>
              <pre className="mt-1 font-mono whitespace-pre-wrap break-all opacity-80">{status.reason}</pre>
            </details>
          )}
          {status.fix?.links && status.fix.links.length > 0 && (
            <p className="text-[11px] opacity-80">
              参考：
              {status.fix.links.map((link) => (
                <a key={link} href={link} target="_blank" rel="noreferrer" className="underline mr-2 break-all">
                  {link}
                </a>
              ))}
            </p>
          )}
        </div>
      )}

      <div role="radiogroup" aria-label="命令沙箱模式" className="space-y-1.5">
        {MODE_OPTIONS.map((option) => (
          <label key={option.id} className="flex items-start gap-2 cursor-pointer text-xs">
            <input
              type="radio"
              name="sandbox-mode"
              value={option.id}
              className="mt-0.5 accent-[var(--accent-brand)]"
              checked={mode === option.id}
              disabled={disabled}
              onChange={() => onModeChange(option.id)}
            />
            <span className="min-w-0">
              <span className="block font-medium text-[var(--text-primary)]">{option.title}</span>
              <span className="block text-[11px] text-[var(--text-muted)]">{option.desc}</span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
};

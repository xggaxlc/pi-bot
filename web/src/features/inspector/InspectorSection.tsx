import React, { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { usePresence } from '../../lib/usePresence';

interface InspectorSectionProps {
  id: string;
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  subtitle?: React.ReactNode;
  /** 折叠时优先展示的重点摘要（如上下文/缓存/TPS、下次触发倒计时、进行中任务名、记忆水位）。 */
  collapsedSummary?: React.ReactNode;
  /** 折叠时在卡片底边渲染的 0–100 水位细条（如上下文占用率、核心记忆容量）。 */
  collapsedBarPercent?: number | null;
  collapsedBarColor?: string;
  badge?: React.ReactNode;
  defaultOpen?: boolean;
  /** 可选受控开合（如 `SubagentsSection` 需区分收起初始拉取与展开轮询）。 */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** 递增的正整数信号：外部触发定位（如点击「查看定时任务」）时自动展开该模块。 */
  openSignal?: number;
  children: React.ReactNode;
  className?: string;
}

export function readInspectorSectionOpen(id: string, defaultOpen: boolean): boolean {
  if (typeof window === 'undefined') return defaultOpen;
  try {
    const saved = window.localStorage.getItem(`pi-inspector-section-v2-${id}`);
    if (saved !== null) return saved === 'true';
  } catch {
    // 忽略隐私模式下的 localStorage 异常
  }
  return defaultOpen;
}

export function writeInspectorSectionOpen(id: string, open: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(`pi-inspector-section-v2-${id}`, String(open));
  } catch {
    // ignore
  }
}

export const InspectorSection: React.FC<InspectorSectionProps> = ({
  id,
  icon: Icon,
  title,
  subtitle,
  collapsedSummary,
  collapsedBarPercent = null,
  collapsedBarColor = 'bg-[var(--accent-brand)]',
  badge,
  defaultOpen = true,
  open: controlledOpen,
  onOpenChange,
  openSignal = 0,
  children,
  className = '',
}) => {
  const [uncontrolledOpen, setUncontrolledOpen] = useState<boolean>(() =>
    readInspectorSectionOpen(id, defaultOpen),
  );
  const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
  const { present, visible } = usePresence(open, 200);
  const [expandedVisual, setExpandedVisual] = useState<boolean>(open);

  useEffect(() => {
    if (!visible) {
      setExpandedVisual(false);
      return;
    }
    if (expandedVisual) return;
    if (typeof requestAnimationFrame !== 'function') {
      setExpandedVisual(true);
      return;
    }
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        setExpandedVisual(true);
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [visible, expandedVisual]);

  const isOpenVisual = visible && expandedVisual;

  useEffect(() => {
    if (openSignal > 0) {
      if (controlledOpen === undefined) setUncontrolledOpen(true);
      onOpenChange?.(true);
      writeInspectorSectionOpen(id, true);
    }
  }, [openSignal, id, controlledOpen, onOpenChange]);

  const toggle = () => {
    const next = !open;
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
    writeInspectorSectionOpen(id, next);
  };

  const effectiveSubtitle = !open && collapsedSummary !== undefined ? collapsedSummary : subtitle;
  const showCollapsedBar =
    !open && typeof collapsedBarPercent === 'number' && Number.isFinite(collapsedBarPercent) && collapsedBarPercent > 0;

  return (
    <section
      data-inspector-section={id}
      className={`rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] overflow-hidden shadow-xs transition-all ${className}`}
    >
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="flex items-center justify-between gap-2 w-full px-3 py-2 hover:bg-[var(--bg-hover)] transition-colors cursor-pointer select-none text-left"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <div className="w-5 h-5 rounded-[var(--radius-sm)] bg-[var(--bg-surface-2)] flex items-center justify-center text-[var(--text-secondary)] shrink-0">
            <Icon className="w-3 h-3" />
          </div>
          <div className="min-w-0 flex-1 truncate">
            <div className="flex items-center gap-1.5 min-w-0">
              <h4 className="text-xs font-semibold text-[var(--text-primary)] leading-none truncate">
                {title}
              </h4>
            </div>
            {effectiveSubtitle && (
              <div className="text-[10.5px] text-[var(--text-muted)] mt-0.5 truncate leading-tight">
                {effectiveSubtitle}
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0 text-[var(--text-muted)] pl-1">
          {badge && <div className="shrink-0 whitespace-nowrap">{badge}</div>}
          <ChevronDown
            className={`w-3.5 h-3.5 shrink-0 transition-transform duration-200 ${
              open ? 'rotate-180' : ''
            }`}
          />
        </div>
      </button>

      {showCollapsedBar && (
        <div className="h-[2px] w-full bg-[var(--bg-surface-2)] overflow-hidden">
          <div
            className={`h-full transition-all duration-300 ${collapsedBarColor}`}
            style={{ width: `${Math.min(100, Math.max(collapsedBarPercent, 2))}%` }}
          />
        </div>
      )}

      {present && (
        <div
          className={`pibot-collapse ${!visible ? 'pointer-events-none' : ''}`}
          data-open={isOpenVisual ? 'true' : 'false'}
          aria-hidden={!visible || undefined}
        >
          <div className="pibot-collapse-inner">
            <div className="border-t border-[var(--border-subtle)] p-2.5 pt-2">
              {children}
            </div>
          </div>
        </div>
      )}
    </section>
  );
};

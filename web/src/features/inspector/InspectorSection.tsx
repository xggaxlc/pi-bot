import React, { useState } from 'react';
import { ChevronDown } from 'lucide-react';

interface InspectorSectionProps {
  id: string;
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  subtitle?: string;
  badge?: React.ReactNode;
  defaultOpen?: boolean;
  children: React.ReactNode;
  className?: string;
}

export const InspectorSection: React.FC<InspectorSectionProps> = ({
  id,
  icon: Icon,
  title,
  subtitle,
  badge,
  defaultOpen = true,
  children,
  className = '',
}) => {
  const storageKey = `pi-inspector-section-v2-${id}`;
  const [open, setOpen] = useState<boolean>(() => {
    if (typeof window === 'undefined') return defaultOpen;
    try {
      const saved = window.localStorage.getItem(storageKey);
      if (saved !== null) return saved === 'true';
    } catch {
      // 忽略隐私模式下的 localStorage 异常
    }
    return defaultOpen;
  });

  const toggle = () => {
    setOpen((prev) => {
      const next = !prev;
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(storageKey, String(next));
        } catch {
          // ignore
        }
      }
      return next;
    });
  };

  return (
    <section
      className={`rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] overflow-hidden shadow-[var(--shadow-xs)] transition-all ${className}`}
    >
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="flex items-center justify-between gap-2 w-full px-3.5 py-2.5 hover:bg-[var(--bg-hover)] transition-colors cursor-pointer select-none text-left"
      >
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <div className="w-6 h-6 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] flex items-center justify-center text-[var(--text-secondary)] shrink-0">
            <Icon className="w-3.5 h-3.5" />
          </div>
          <div className="min-w-0 flex-1 truncate">
            <h4 className="text-xs font-semibold text-[var(--text-primary)] leading-none truncate">
              {title}
            </h4>
            {subtitle && (
              <p className="text-[10.5px] text-[var(--text-muted)] mt-0.5 truncate leading-tight">
                {subtitle}
              </p>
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

      {open && (
        <div className="border-t border-[var(--border-subtle)] p-3 pt-2.5 animate-in fade-in duration-150">
          {children}
        </div>
      )}
    </section>
  );
};

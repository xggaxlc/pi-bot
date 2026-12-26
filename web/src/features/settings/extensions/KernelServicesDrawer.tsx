import React, { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useI18n } from '../../../lib/i18n';
import type { KernelServiceSummary } from '../../../types';

interface KernelServicesDrawerProps {
  services: KernelServiceSummary[];
}

/** Collapsible Active Kernel Services Drawer (extracted from KernelPluginsSection to stay under 800 lines). */
export const KernelServicesDrawer: React.FC<KernelServicesDrawerProps> = ({ services }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  return (
    <div className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-[var(--shadow-xs)]">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="w-full flex items-center gap-1.5 px-3 py-2 text-[11.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
      >
        {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        <span>{t('kplug.servicesTitle', { count: services.length })}</span>
      </button>
      {open && (
        <div className="px-3 pb-2.5 pt-1 border-t border-[var(--border-subtle)] flex flex-wrap gap-1.5">
          {services.map((svc) => (
            <span
              key={svc.name}
              className="px-2 py-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] font-mono text-[10.5px] text-[var(--text-secondary)]"
            >
              {svc.name}{' '}
              <span className="text-[var(--text-muted)]">
                ({svc.providerPluginId === 'core' ? t('kplug.core') : svc.providerPluginId})
              </span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
};

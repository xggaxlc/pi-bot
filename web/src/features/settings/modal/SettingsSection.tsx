import React from 'react';
import { cn } from '../../../lib/utils';

export interface SettingsSectionProps {
  icon?: React.ComponentType<{ className?: string }>;
  title: React.ReactNode;
  description?: React.ReactNode;
  /** 右侧行内控件（如 Switch / SegmentedControl）。 */
  action?: React.ReactNode;
  /** 标题右侧徽标等附加内容。 */
  badge?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
  ariaLabel?: string;
}

/**
 * 设置页统一小节骨架：13px 标题 + 11.5px 说明 + 右侧控件，小节之间用发丝线分隔（不卡片套卡片）。
 */
export const SettingsSection: React.FC<SettingsSectionProps> = ({
  icon: Icon,
  title,
  description,
  action,
  badge,
  children,
  className,
  ariaLabel,
}) => (
  <section aria-label={ariaLabel} className={cn('py-5 first:pt-0 last:pb-0 space-y-3.5', className)}>
    <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2.5 sm:gap-4">
      <div className="min-w-0">
        <h3 className="text-[13px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
          {Icon && <Icon className="w-4 h-4 text-[var(--text-muted)] shrink-0" />}
          <span>{title}</span>
          {badge}
        </h3>
        {description && (
          <p className="mt-1 text-[11.5px] text-[var(--text-muted)] leading-relaxed">{description}</p>
        )}
      </div>
      {action && <div className="shrink-0 max-w-full flex items-center gap-2">{action}</div>}
    </div>
    {children}
  </section>
);

/** 设置页根容器：统一发丝分割线节奏。 */
export const SettingsPageStack: React.FC<{
  children: React.ReactNode;
  className?: string;
}> = ({ children, className }) => (
  <div className={cn('divide-y divide-[var(--border-subtle)]', className)}>{children}</div>
);

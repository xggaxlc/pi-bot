import type * as React from 'react';
import type { ThreadAttachment } from '../../src/contracts/index.js';

export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'icon';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  wrap?: boolean;
}

export interface SwitchProps {
  id?: string;
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
  disabled?: boolean;
  pending?: boolean;
  title?: string;
  className?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
}

export type SelectSize = 'md' | 'sm' | 'xs';

export interface SelectProps extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'size'> {
  size?: SelectSize;
  className?: string;
  wrapperClassName?: string;
}

export interface ErrorBoundaryProps {
  children?: React.ReactNode;
  fallback?: React.ReactNode | ((error: Error, reset: () => void) => React.ReactNode);
  onReset?: () => void;
  title?: string;
  className?: string;
}

export interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  showDetails: boolean;
}

export interface HintProps {
  label: React.ReactNode;
  side?: 'top' | 'right' | 'bottom' | 'left';
  children: React.ReactNode;
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  title?: string;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  options: readonly SegmentedOption<T>[];
  size?: 'xs' | 'sm' | 'md';
  fullWidth?: boolean;
  className?: string;
  'aria-label'?: string;
}

export type SurfaceVariant = 'canvas' | 'sidebar' | 'surface' | 'sunken' | 'elevated' | 'inset';

export interface SurfaceProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: SurfaceVariant;
  interactive?: boolean;
}

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string | React.ReactNode;
  confirmText?: string;
  cancelText?: string;
  variant?: 'danger' | 'warning' | 'default';
  loading?: boolean;
  onConfirm: () => void | Promise<void>;
}

export interface AttachmentListProps {
  attachments: ThreadAttachment[];
  align?: 'start' | 'end';
  variant?: 'default' | 'bot';
  entryId?: string;
  onOpenLightbox?: (options: {
    entryId?: string;
    images?: ThreadAttachment[];
    index: number;
  }) => void;
  className?: string;
  conversationId?: string | null;
  deletable?: boolean;
  onDeleted?: (entryId: string, index: number) => void;
}

export interface CollapsibleTextBubbleProps {
  animateEnter?: boolean;
  text: string;
  copyText: string;
  leading?: React.ReactNode;
}

export interface EntryTimestampProps {
  ts: number;
  fallback?: string;
}

export interface QrCodeProps {
  value: string;
  ariaLabel: string;
  loadingText: string;
  errorText: string;
  className?: string;
}

export interface ExternalMcpSectionProps {
  collapsibleExamples?: boolean;
}

import React, { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertCircle, ChevronDown, RefreshCw } from 'lucide-react';
import { subscribeLocale, t, type MessageKey } from '../lib/i18n';

const BOUNDARY_TITLE_KEYS: Record<string, MessageKey> = {
  'dialogs.eb.settings': 'dialogs.eb.settings',
  'dialogs.eb.botSettings': 'dialogs.eb.botSettings',
  'dialogs.eb.memory': 'dialogs.eb.memory',
  'dialogs.eb.createBot': 'dialogs.eb.createBot',
  'dialogs.eb.group': 'dialogs.eb.group',
  'dialogs.eb.clone': 'dialogs.eb.clone',
  'dialogs.eb.inspector': 'dialogs.eb.inspector',
  'dialogs.eb.desktop': 'dialogs.eb.desktop',
  'dialogs.eb.todo': 'dialogs.eb.todo',
  'dialogs.eb.scheduleDetail': 'dialogs.eb.scheduleDetail',
  'dialogs.eb.stopAll': 'dialogs.eb.stopAll',
  'chat.preview.mdFailed': 'chat.preview.mdFailed',
  'dialogs.eb.bgLog': 'dialogs.eb.bgLog',
  'dialogs.eb.memoryModal': 'dialogs.eb.memoryModal',
  'dialogs.eb.skillsModal': 'dialogs.eb.skillsModal',
};

export interface ErrorBoundaryProps {
  children?: ReactNode;
  fallback?: ReactNode | ((error: Error, reset: () => void) => ReactNode);
  onReset?: () => void;
  title?: string;
  className?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  showDetails: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public state: ErrorBoundaryState = {
    hasError: false,
    error: null,
    showDetails: false,
  };

  private unsubscribeLocale?: () => void;

  public componentDidMount() {
    this.unsubscribeLocale = subscribeLocale(() => this.forceUpdate());
  }

  public componentWillUnmount() {
    this.unsubscribeLocale?.();
  }

  public static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('[ErrorBoundary caught error]:', error, errorInfo);
  }

  public reset = () => {
    this.setState({ hasError: false, error: null, showDetails: false });
    this.props.onReset?.();
  };

  public render() {
    if (this.state.hasError) {
      if (typeof this.props.fallback === 'function') {
        return this.props.fallback(this.state.error ?? new Error(t('dialogs.eb.unknownError')), this.reset);
      }
      if (this.props.fallback) {
        return this.props.fallback;
      }

      const errorMessage = this.state.error?.message || t('dialogs.eb.defaultError');
      const errorStack = this.state.error?.stack;

      return (
        <div
          className={`h-full min-h-[220px] flex flex-col items-center justify-center p-6 text-center ${
            this.props.className ?? ''
          }`}
        >
          <div className="w-full max-w-md p-5 rounded-[var(--radius-xl)] border border-rose-500/25 bg-[var(--bg-elevated)] text-left space-y-3 shadow-sm">
            <div className="flex items-center gap-2.5 text-rose-700 dark:text-rose-300">
              <div className="w-8 h-8 rounded-[var(--radius-md)] bg-rose-500/12 flex items-center justify-center flex-shrink-0 text-rose-600 dark:text-rose-400">
                <AlertCircle className="w-4 h-4" />
              </div>
              <div className="min-w-0 flex-1">
                <h4 className="text-xs font-semibold text-[var(--text-primary)] tracking-tight">
                  {this.props.title
                    ? (BOUNDARY_TITLE_KEYS[this.props.title]
                        ? t(BOUNDARY_TITLE_KEYS[this.props.title])
                        : t('dialogs.eb.title', { title: this.props.title }))
                    : t('dialogs.eb.defaultTitle')}
                </h4>
                <p className="text-[11px] text-[var(--text-secondary)] mt-0.5">{t('dialogs.eb.subtitle')}</p>
              </div>
            </div>

            <div className="p-3 bg-rose-500/5 dark:bg-rose-500/10 rounded-[var(--radius-md)] border border-rose-500/20 text-[11px] font-mono text-rose-800 dark:text-rose-200 break-all leading-relaxed">
              {errorMessage}
            </div>

            {errorStack && (
              <details
                className="group text-[10.5px] text-[var(--text-secondary)]"
                open={this.state.showDetails}
                onToggle={(e) => this.setState({ showDetails: e.currentTarget.open })}
              >
                <summary className="cursor-pointer select-none text-[var(--text-muted)] hover:text-[var(--text-primary)] flex items-center gap-1">
                  <ChevronDown className="w-3 h-3 transition-transform group-open:rotate-180" />
                  <span>{t('dialogs.eb.stackDetails')}</span>
                </summary>
                <pre className="mt-2 p-2.5 bg-[var(--bg-code,#191816)] text-[var(--text-code,#e7e5e4)] border border-[var(--border-code,var(--border-subtle))] rounded-[var(--radius-md)] overflow-x-auto text-[10px] leading-relaxed max-h-36">
                  {errorStack}
                </pre>
              </details>
            )}

            <div className="pt-1 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={this.reset}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-sm)] text-xs font-medium text-[var(--text-primary)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] border border-[var(--border-strong)] shadow-xs transition-colors cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>{t('dialogs.eb.retry')}</span>
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

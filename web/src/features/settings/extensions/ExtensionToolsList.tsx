import React from 'react';
import { useI18n } from '../../../lib/i18n';
import type { ExtensionView } from '../../../types';

interface ExtensionToolsListProps {
  ext: ExtensionView;
}

export const ExtensionToolsList: React.FC<ExtensionToolsListProps> = ({ ext }) => {
  const { t } = useI18n();
  return (
    <>
          {/* Tools list */}
          {ext.tools.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-[var(--text-secondary)]">{t('ext.tools.title')}</div>
              <div className="grid gap-1.5">
                {ext.tools.map((tool) => (
                  <div
                    key={tool.fullName}
                    className="flex items-start justify-between gap-2 px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                  >
                    <div className="min-w-0">
                      <div className="font-mono text-[11px] text-[var(--text-primary)]">{tool.fullName}</div>
                      {tool.description && (
                        <div className="text-[11px] text-[var(--text-muted)] mt-0.5">{tool.description}</div>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {tool.deferred === false && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded border bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-500/25">
                          {t('ext.tools.daemon')}
                        </span>
                      )}
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded border ${
                          tool.risk === 'write'
                            ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25'
                            : 'bg-[var(--bg-hover)] text-[var(--text-muted)] border-[var(--border-subtle)]'
                        }`}
                      >
                        {tool.risk === 'write' ? t('ext.tools.write') : t('ext.tools.read')}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
    </>
  );
};

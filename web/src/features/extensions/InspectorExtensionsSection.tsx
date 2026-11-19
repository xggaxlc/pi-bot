import React, { useEffect, useState } from 'react';
import { Puzzle } from 'lucide-react';
import { fetchExtensionState, submitExtPanelAction } from '../../lib/api';
import { extStateCacheKey, isExtensionEnabledForBot, normalizeUiBlocks } from '../../lib/extExpr';
import type { BotConfig, ExtensionActionPayload, ExtensionView } from '../../types';
import { InspectorSection } from '../inspector/InspectorSection';
import { UiBlockRenderer } from './UiBlockRenderer';

export interface ExtStateEntry {
  value: unknown;
  updatedAt: number;
}

export interface InspectorExtensionsSectionProps {
  extensions?: readonly ExtensionView[];
  activeBot?: BotConfig | null;
  conversationId?: string | null;
  extStates?: Record<string, ExtStateEntry>;
  onPatchExtState?: (
    extId: string,
    scopeType: 'global' | 'bot' | 'conversation',
    scopeId: string,
    key: string,
    value: unknown,
    updatedAt: number,
  ) => void;
}

interface SinglePanelProps {
  ext: ExtensionView;
  activeBotId: string | null;
  conversationId: string | null;
  extStates: Record<string, ExtStateEntry>;
  onPatchExtState?: InspectorExtensionsSectionProps['onPatchExtState'];
}

const SingleExtensionPanel: React.FC<SinglePanelProps> = ({
  ext,
  activeBotId,
  conversationId,
  extStates,
  onPatchExtState,
}) => {
  const panel = ext.ui?.inspectorPanel;
  const scopeType = panel?.scope ?? 'conversation';
  const scopeId =
    scopeType === 'global'
      ? 'global'
      : scopeType === 'bot'
        ? activeBotId ?? ''
        : conversationId ?? '';
  const stateKey = panel?.stateKey || 'panel';
  const cacheKey = scopeId ? extStateCacheKey(ext.id, scopeType, scopeId, stateKey) : '';
  const cached = cacheKey ? extStates[cacheKey] : undefined;

  const [fetched, setFetched] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!panel || !scopeId || typeof window === 'undefined') return;
    let cancelled = false;
    fetchExtensionState(ext.id, scopeType, scopeId, stateKey)
      .then((res) => {
        if (cancelled) return;
        setFetched(res.value);
        if (res.updatedAt !== null) {
          onPatchExtState?.(ext.id, scopeType, scopeId, stateKey, res.value, res.updatedAt);
        }
      })
      .catch(() => {
        // Keep existing cached state if initial fetch fails transiently
      });
    return () => {
      cancelled = true;
    };
  }, [ext.id, panel, scopeType, scopeId, stateKey, onPatchExtState]);

  if (!panel) return null;

  const value = cached !== undefined ? cached.value : fetched;
  const blocks = normalizeUiBlocks(value);

  const handleAction = async (payload: ExtensionActionPayload) => {
    if (!conversationId || pending) return;
    setPending(true);
    setError('');
    try {
      const res = await submitExtPanelAction(ext.id, conversationId, payload);
      if (!res.ok && res.error) {
        setError(res.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败，请重试');
    } finally {
      setPending(false);
    }
  };

  return (
    <InspectorSection
      id={`ext-${ext.id}`}
      icon={Puzzle}
      title={panel.title}
      subtitle={ext.name !== panel.title ? ext.name : undefined}
      defaultOpen={true}
    >
      <div className="px-3 pb-3 pt-1 space-y-2" data-ext-inspector-panel={ext.id}>
        {blocks && blocks.length > 0 ? (
          <UiBlockRenderer
            blocks={blocks}
            compact={true}
            disabled={pending || !conversationId}
            onAction={conversationId ? handleAction : undefined}
          />
        ) : value !== null && value !== undefined && !blocks ? (
          <pre className="text-[11px] font-mono text-[var(--text-secondary)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-2 overflow-x-auto whitespace-pre-wrap break-words">
            {typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
          </pre>
        ) : (
          <p className="text-xs text-[var(--text-muted)] py-1">
            {panel.emptyText || '暂无内容'}
          </p>
        )}

        {error ? (
          <p className="text-[11px] text-rose-600 dark:text-rose-400 break-words" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </InspectorSection>
  );
};

/**
 * Renders all enabled feature extension `ui.inspectorPanel` sections inside `RightTaskPanel`.
 */
export const InspectorExtensionsSection: React.FC<InspectorExtensionsSectionProps> = ({
  extensions = [],
  activeBot,
  conversationId = null,
  extStates = {},
  onPatchExtState,
}) => {
  const panelExtensions = extensions.filter(
    (ext) => Boolean(ext.ui?.inspectorPanel) && isExtensionEnabledForBot(ext, activeBot?.id),
  );

  if (panelExtensions.length === 0) return null;

  return (
    <>
      {panelExtensions.map((ext) => (
        <SingleExtensionPanel
          key={ext.id}
          ext={ext}
          activeBotId={activeBot?.id ?? null}
          conversationId={conversationId}
          extStates={extStates}
          onPatchExtState={onPatchExtState}
        />
      ))}
    </>
  );
};

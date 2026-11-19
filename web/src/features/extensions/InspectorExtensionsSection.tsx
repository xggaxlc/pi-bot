import React, { useEffect, useRef, useState } from 'react';
import { Puzzle } from 'lucide-react';
import { clearExtState } from '../../app/appStore';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { fetchExtensionPanelHtml, fetchExtensionState, submitExtPanelAction } from '../../lib/api';
import { extStateCacheKey, isExtensionEnabledForBot, normalizeUiBlocks } from '../../lib/extExpr';
import { useSlice } from '../../store/useStore';
import type { BotConfig, ExtensionActionPayload, ExtensionView } from '../../types';
import { InspectorSection } from '../inspector/InspectorSection';
import { SandboxedIframeBlock } from './SandboxedIframeBlock';
import { UiBlockRenderer } from './UiBlockRenderer';

export interface ExtStateEntry {
  value: unknown;
  updatedAt: number;
}

export interface InspectorExtensionsSectionProps {
  extensions?: readonly ExtensionView[];
  activeBot?: BotConfig | null;
  conversationId?: string | null;
  /** Optional explicit override map (used by SSR/unit tests). When omitted, subscribes per-key from app store. */
  extStates?: Record<string, ExtStateEntry>;
  onPatchExtState?: (
    extId: string,
    scopeType: 'global' | 'bot' | 'conversation',
    scopeId: string,
    key: string,
    value: unknown,
    updatedAt: number,
  ) => void;
  onClearExtState?: (
    extId: string,
    scopeType: 'global' | 'bot' | 'conversation',
    scopeId: string,
    key: string,
  ) => void;
}

interface SinglePanelProps {
  ext: ExtensionView;
  activeBotId: string | null;
  conversationId: string | null;
  extStatesOverride?: Record<string, ExtStateEntry>;
  onPatchExtState?: InspectorExtensionsSectionProps['onPatchExtState'];
  onClearExtState?: InspectorExtensionsSectionProps['onClearExtState'];
}

const SingleExtensionPanel: React.FC<SinglePanelProps> = ({
  ext,
  activeBotId,
  conversationId,
  extStatesOverride,
  onPatchExtState,
  onClearExtState,
}) => {
  const panel = ext.ui?.inspectorPanel;
  const hasPanel = Boolean(panel);
  const scopeType = panel?.scope ?? 'conversation';
  const scopeId =
    scopeType === 'global'
      ? 'global'
      : scopeType === 'bot'
        ? activeBotId ?? ''
        : conversationId ?? '';
  const stateKey = panel?.stateKey || 'panel';
  const cacheKey = scopeId ? extStateCacheKey(ext.id, scopeType, scopeId, stateKey) : '';

  const storeCached = useSlice((state) =>
    !extStatesOverride && cacheKey ? state.session.extStates[cacheKey] : undefined,
  );
  const sseReconnectSeq = useSlice((state) => state.session.sseReconnectSeq);
  const cached = extStatesOverride ? (cacheKey ? extStatesOverride[cacheKey] : undefined) : storeCached;

  const [fetched, setFetched] = useState<{ cacheKey: string; value: unknown } | null>(null);
  const [panelHtml, setPanelHtml] = useState<{ extId: string; html: string; height?: number } | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setError('');
  }, [cacheKey]);

  const htmlFile = panel?.htmlFile;
  useEffect(() => {
    if (!htmlFile || typeof window === 'undefined') {
      setPanelHtml(null);
      return;
    }
    let cancelled = false;
    fetchExtensionPanelHtml(ext.id)
      .then((res) => {
        if (cancelled) return;
        setPanelHtml({ extId: ext.id, html: res.html, height: res.height });
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : '加载自定义面板失败');
      });
    return () => {
      cancelled = true;
    };
  }, [ext.id, ext.updatedAt, htmlFile]);

  useEffect(() => {
    if (!hasPanel || !scopeId || !cacheKey || typeof window === 'undefined') return;
    let cancelled = false;
    fetchExtensionState(ext.id, scopeType, scopeId, stateKey)
      .then((res) => {
        if (cancelled) return;
        setFetched({ cacheKey, value: res.value });
        if (res.updatedAt !== null) {
          onPatchExtState?.(ext.id, scopeType, scopeId, stateKey, res.value, res.updatedAt);
        } else if (onClearExtState) {
          onClearExtState(ext.id, scopeType, scopeId, stateKey);
        } else if (!extStatesOverride) {
          clearExtState(ext.id, scopeType, scopeId, stateKey);
        }
      })
      .catch(() => {
        // Keep existing cached state if initial fetch fails transiently
      });
    return () => {
      cancelled = true;
    };
  }, [
    ext.id,
    hasPanel,
    scopeType,
    scopeId,
    stateKey,
    cacheKey,
    sseReconnectSeq,
    extStatesOverride,
    onPatchExtState,
    onClearExtState,
  ]);

  if (!panel) return null;

  const fetchedForCurrentKey = fetched && fetched.cacheKey === cacheKey ? fetched.value : undefined;
  const value = cached !== undefined ? cached.value : fetchedForCurrentKey;
  const blocks = normalizeUiBlocks(value);
  const htmlForCurrent = panelHtml && panelHtml.extId === ext.id ? panelHtml : null;

  const handleAction = async (payload: ExtensionActionPayload) => {
    if (!conversationId || pendingRef.current) return;
    pendingRef.current = true;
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
      pendingRef.current = false;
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
      <ErrorBoundary
        fallback={
          <div className="py-1.5 text-[11px] text-rose-600 dark:text-rose-400">
            扩展面板渲染失败，已隔离保护主界面
          </div>
        }
      >
        <div className="pt-0.5 space-y-2 select-text" data-ext-inspector-panel={ext.id}>
          {htmlForCurrent ? (
            <SandboxedIframeBlock
              id={`panel-${ext.id}`}
              title={panel.title}
              html={htmlForCurrent.html}
              height={htmlForCurrent.height ?? panel.height}
              data={value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : { value: value ?? null }}
              disabled={pending || !conversationId}
              onAction={conversationId && ext.runtime === 'node' ? handleAction : undefined}
            />
          ) : blocks && blocks.length > 0 ? (
            <UiBlockRenderer
              blocks={blocks}
              compact={true}
              allowSecretFields={false}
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
      </ErrorBoundary>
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
  extStates,
  onPatchExtState,
  onClearExtState,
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
          extStatesOverride={extStates}
          onPatchExtState={onPatchExtState}
          onClearExtState={onClearExtState}
        />
      ))}
    </>
  );
};

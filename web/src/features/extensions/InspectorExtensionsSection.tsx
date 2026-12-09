import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Puzzle } from 'lucide-react';
import { clearExtState } from '../../app/appStore';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { fetchExtensionPanelHtml, fetchExtensionState, submitExtPanelAction } from '../../lib/api';
import { getExtensionPausedNotice, extStateCacheKey, isExtensionEnabledForBot, isExtensionPaused, normalizeUiBlocks } from '../../lib/extExpr';
import { useSlice } from '../../store/useStore';
import type { BotConfig, ExtensionActionPayload, ExtensionView } from '../../types';
import { InspectorSection } from '../inspector/InspectorSection';
import { SandboxedIframeBlock } from './SandboxedIframeBlock';
import { UiBlockRenderer } from './UiBlockRenderer';
import { useI18n } from '../../lib/i18n';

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

type PanelHtmlState =
  | { status: 'idle' }
  | { status: 'loading'; extId: string }
  | { status: 'ready'; extId: string; html: string; height?: number }
  | { status: 'error'; extId: string; message: string };

const SingleExtensionPanel: React.FC<SinglePanelProps> = React.memo(({
  ext,
  activeBotId,
  conversationId,
  extStatesOverride,
  onPatchExtState,
  onClearExtState,
}) => {
  const { t } = useI18n();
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

  const htmlFile = panel?.htmlFile;
  const [fetched, setFetched] = useState<{ cacheKey: string; value: unknown } | null>(null);
  const [htmlState, setHtmlState] = useState<PanelHtmlState>(() =>
    htmlFile ? { status: 'loading', extId: ext.id } : { status: 'idle' },
  );
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const conversationIdRef = useRef(conversationId);
  conversationIdRef.current = conversationId;
  const [error, setError] = useState('');

  useEffect(() => {
    setError('');
    pendingRef.current = false;
    setPending(false);
  }, [cacheKey, conversationId]);

  useEffect(() => {
    if (!htmlFile) {
      setHtmlState({ status: 'idle' });
      return;
    }
    if (typeof window === 'undefined') {
      setHtmlState({ status: 'loading', extId: ext.id });
      return;
    }
    let cancelled = false;
    setHtmlState({ status: 'loading', extId: ext.id });
    fetchExtensionPanelHtml(ext.id)
      .then((res) => {
        if (cancelled) return;
        setHtmlState({ status: 'ready', extId: ext.id, html: res.html, height: res.height });
      })
      .catch((err) => {
        if (cancelled) return;
        setHtmlState({
          status: 'error',
          extId: ext.id,
          message: err instanceof Error ? err.message : t('ws.ext.panelLoadFailed'),
        });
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

  const fetchedForCurrentKey = fetched && fetched.cacheKey === cacheKey ? fetched.value : undefined;
  const value = cached !== undefined ? cached.value : fetchedForCurrentKey;

  const iframeData = useMemo<Record<string, unknown>>(
    () =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : { value: value ?? null },
    [value],
  );

  const handleAction = useCallback(
    async (payload: ExtensionActionPayload) => {
      const originCid = conversationIdRef.current;
      if (!originCid || pendingRef.current) return;
      pendingRef.current = true;
      setPending(true);
      setError('');
      try {
        const res = await submitExtPanelAction(ext.id, originCid, payload);
        if (conversationIdRef.current === originCid && !res.ok && res.error) {
          setError(res.error);
        }
      } catch (err) {
        if (conversationIdRef.current === originCid) {
          setError(err instanceof Error ? err.message : t('ws.ext.actionFailed'));
        }
      } finally {
        if (conversationIdRef.current === originCid) {
          pendingRef.current = false;
          setPending(false);
        }
      }
    },
    [ext.id],
  );

  if (!panel) return null;

  const blocks = normalizeUiBlocks(value);
  const currentHtmlState =
    htmlFile && htmlState.status !== 'idle' && htmlState.extId === ext.id
      ? htmlState
      : htmlFile
        ? ({ status: 'loading', extId: ext.id } as const)
        : null;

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
            {t('ws.ext.renderError')}
          </div>
        }
      >
        <div className="pt-0.5 space-y-2 select-text" data-ext-inspector-panel={ext.id}>
          {/* 熔断 / 报错的扩展仍然画（后端还给它命令与 ui 规则），但必须说一句它已经停了，
              而不是像旧行为那样整块面板静默消失。 */}
          {isExtensionPaused(ext) && (
            <p
              role="status"
              data-ext-paused={ext.id}
              className="text-[11px] text-amber-700 dark:text-amber-300 leading-relaxed"
            >
              {getExtensionPausedNotice()}
            </p>
          )}
          {currentHtmlState ? (
            currentHtmlState.status === 'ready' ? (
              <SandboxedIframeBlock
                id={`panel-${ext.id}`}
                title={panel.title}
                html={currentHtmlState.html}
                height={currentHtmlState.height ?? panel.height}
                data={iframeData}
                disabled={pending || !conversationId}
                onAction={conversationId && ext.runtime === 'node' ? handleAction : undefined}
              />
            ) : currentHtmlState.status === 'error' ? (
              <p className="text-[11px] text-rose-600 dark:text-rose-400 break-words" role="alert">
                {currentHtmlState.message}
              </p>
            ) : (
              <p className="text-xs text-[var(--text-muted)] py-1">{t('ws.ext.panelLoading')}</p>
            )
          ) : blocks && blocks.length > 0 ? (
            <UiBlockRenderer
              blocks={blocks}
              compact={true}
              allowSecretFields={false}
              disabled={pending || !conversationId}
              onAction={conversationId ? handleAction : undefined}
            />
          ) : value !== null && value !== undefined && !blocks ? (
            <pre className="text-[11px] font-mono text-[var(--text-secondary)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-[var(--radius-md)] p-2 overflow-x-auto whitespace-pre-wrap break-words">
              {typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
            </pre>
          ) : (
            <p className="text-xs text-[var(--text-muted)] py-1">
              {panel.emptyText || t('ws.ext.emptyPanel')}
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
});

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

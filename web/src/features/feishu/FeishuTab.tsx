import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  AlertTriangle,
  ExternalLink,
  MessageSquare,
  QrCode,
  RefreshCw,
} from 'lucide-react';
import type { FeishuBindingView } from '../../types';
import { useI18n, type MessageKey } from '../../lib/i18n';
import { resolveSafeHttpUrl } from '../../lib/safeUrl';
import { Button } from '../../ui/Button';
import { Surface } from '../../ui/Surface';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { FeishuAccessSection } from './FeishuAccessSection';
import { FeishuCandidateList } from './FeishuCandidateList';
import { FeishuQrCode } from './FeishuQrCode';
import {
  FeishuController,
  formatCountdownMs,
  type FeishuApiClient,
  type FeishuConfirmKind,
} from './controller';

export interface FeishuTabProps {
  active: boolean;
  modalOpen: boolean;
  botId: string | null;
  api?: FeishuApiClient;
  controller?: FeishuController;
}

const CONNECTION_BADGES: Record<
  FeishuBindingView['connection'],
  { labelKey: MessageKey; pill: string; dot: string }
> = {
  connecting: {
    labelKey: 'feishu.conn.connecting',
    pill: 'text-sky-700 bg-sky-500/10 border-sky-500/20 dark:text-sky-300 dark:bg-sky-500/15 dark:border-sky-400/25',
    dot: 'bg-sky-500 dark:bg-sky-400 animate-pulse',
  },
  connected: {
    labelKey: 'feishu.conn.connected',
    pill: 'text-emerald-700 bg-emerald-500/10 border-emerald-500/20 dark:text-emerald-300 dark:bg-emerald-500/15 dark:border-emerald-400/25',
    dot: 'bg-emerald-500 dark:bg-emerald-400',
  },
  disconnected: {
    labelKey: 'feishu.conn.disconnected',
    pill: 'text-amber-700 bg-amber-500/10 border-amber-500/25 dark:text-amber-300 dark:bg-amber-500/15 dark:border-amber-400/25',
    dot: 'bg-amber-500 dark:bg-amber-400',
  },
  blocked_other_instance: {
    labelKey: 'feishu.conn.blocked_other_instance',
    pill: 'text-rose-700 bg-rose-500/10 border-rose-500/20 dark:text-rose-300 dark:bg-rose-500/15 dark:border-rose-400/25',
    dot: 'bg-rose-500 dark:bg-rose-400',
  },
};

function ConnectionBadge({ connection }: { connection: FeishuBindingView['connection'] }) {
  const { t } = useI18n();
  const badge = CONNECTION_BADGES[connection];
  return (
    <span
      className={`inline-flex items-center gap-1 shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${badge.pill}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${badge.dot}`} />
      <span>{t(badge.labelKey)}</span>
    </span>
  );
}

function resolveSafeFeishuUrl(raw: string): string {
  const safe = resolveSafeHttpUrl(raw, { allowCredentials: false });
  return safe && /^https:\/\//i.test(safe) ? safe : '';
}

export const FeishuTab: React.FC<FeishuTabProps> = ({
  active,
  modalOpen,
  botId,
  api,
  controller: externalController,
}) => {
  const { t } = useI18n();
  const ownedControllerRef = useRef<FeishuController | null>(null);
  if (!externalController && !ownedControllerRef.current) {
    ownedControllerRef.current = new FeishuController({
      api,
      loadFailedError: () => t('feishu.loadFailed'),
      actionFailedError: () => t('feishu.actionFailed'),
      pollFailedError: () => t('feishu.waiting.pollError'),
      stateChangedError: () => t('feishu.stateChanged'),
    });
  }
  const controller = externalController ?? ownedControllerRef.current!;

  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  const [confirmKind, setConfirmKind] = useState<FeishuConfirmKind | null>(null);
  const confirmTriggerRef = useRef<HTMLElement | null>(null);
  const prevConfirmKindRef = useRef<FeishuConfirmKind | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const registerHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const moveFocusToRegisterRef = useRef(false);

  useEffect(() => {
    controller.sync({ botId, modalOpen, tabActive: active });
  }, [controller, botId, modalOpen, active]);

  useEffect(() => {
    if (!modalOpen) {
      setConfirmKind(null);
    }
  }, [modalOpen]);

  useEffect(() => {
    if (prevConfirmKindRef.current !== null && confirmKind === null) {
      const trigger = confirmTriggerRef.current;
      confirmTriggerRef.current = null;
      if (trigger && trigger.isConnected) {
        trigger.focus();
      } else {
        panelRef.current?.focus();
      }
    }
    prevConfirmKindRef.current = confirmKind;
  }, [confirmKind]);

  useEffect(() => {
    if (!moveFocusToRegisterRef.current) return;
    if (snapshot.phase === 'registering' || snapshot.phase === 'register_failed') {
      moveFocusToRegisterRef.current = false;
      registerHeadingRef.current?.focus();
    } else if (snapshot.phase === 'binding' || snapshot.phase === 'load_error') {
      moveFocusToRegisterRef.current = false;
    }
  }, [snapshot.phase]);

  useEffect(() => {
    return () => {
      if (ownedControllerRef.current) {
        ownedControllerRef.current.dispose();
        ownedControllerRef.current = null;
      }
    };
  }, []);

  const openConfirm = (kind: FeishuConfirmKind, trigger: HTMLElement | null) => {
    confirmTriggerRef.current = trigger;
    controller.clearError();
    setConfirmKind(kind);
  };

  const handleConfirmOpenChange = (open: boolean) => {
    if (!open) {
      setConfirmKind(null);
    }
  };

  const handleConfirmAction = async () => {
    if (!confirmKind) return;
    if (confirmKind === 'rebind_group') {
      await controller.rebind(false);
    } else if (confirmKind === 'rebind_owner') {
      await controller.rebind(true);
    } else {
      await controller.unbind();
    }
  };

  const handleStartRegister = () => {
    moveFocusToRegisterRef.current = true;
    void controller.startRegister();
  };

  const binding = snapshot.binding;
  const isBlocked = binding !== null && binding.connection === 'blocked_other_instance';
  const isSuspendedOnly = binding !== null && binding.status === 'suspended' && !isBlocked;
  const isSuspendedOrBlocked = isBlocked || isSuspendedOnly;
  const rawRegisterUrl = snapshot.registerSession?.url ?? '';
  const isReusingCredentials =
    snapshot.phase === 'registering' && snapshot.registerSession !== null && rawRegisterUrl === '';
  const safeRegisterUrl = isReusingCredentials ? '' : resolveSafeFeishuUrl(rawRegisterUrl);

  const pollErrorRow = snapshot.pollError ? (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-[10.5px] text-rose-600 dark:text-rose-400">
      <span>{snapshot.pollError}</span>
      {snapshot.pollStopped && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => controller.retryPoll()}
        >
          <RefreshCw className="w-3 h-3" aria-hidden="true" />
          {t('feishu.retry')}
        </Button>
      )}
    </div>
  ) : null;

  const confirmMeta = confirmKind
    ? confirmKind === 'rebind_group'
      ? {
          title: t('feishu.confirm.rebindGroup.title'),
          desc: t('feishu.confirm.rebindGroup.desc'),
          confirmText: t('feishu.confirm.rebindGroup.confirm'),
          variant: 'warning' as const,
          loading: snapshot.busyAction === 'rebind_group',
        }
      : confirmKind === 'rebind_owner'
        ? {
            title: t('feishu.confirm.rebindOwner.title'),
            desc: t('feishu.confirm.rebindOwner.desc'),
            confirmText: t('feishu.confirm.rebindOwner.confirm'),
            variant: 'warning' as const,
            loading: snapshot.busyAction === 'rebind_owner',
          }
        : {
            title: t('feishu.confirm.unbind.title'),
            desc: t('feishu.confirm.unbind.desc'),
            confirmText: t('feishu.confirm.unbind.confirm'),
            variant: 'danger' as const,
            loading: snapshot.busyAction === 'unbind',
          }
    : null;

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      role="tabpanel"
      id="edit-bot-panel-feishu"
      aria-labelledby="edit-bot-tab-feishu"
      hidden={!active}
      className={active ? 'space-y-3 text-xs pb-2 outline-none' : 'hidden'}
    >
      <div
        role="note"
        className="flex items-start gap-2 rounded-[var(--radius-md)] border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-800 dark:text-amber-200"
      >
        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
        <span>{t('feishu.singleInstanceWarning')}</span>
      </div>

      {snapshot.error && snapshot.phase !== 'load_error' && confirmKind === null && (
        <p
          role="alert"
          className="rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[11px] leading-snug text-rose-700 dark:text-rose-300"
        >
          {snapshot.error}
        </p>
      )}

      {(snapshot.phase === 'idle' || snapshot.phase === 'loading') && (
        <p className="py-10 text-center text-[var(--text-muted)]">{t('feishu.loading')}</p>
      )}

      {snapshot.phase === 'load_error' && (
        <Surface variant="inset" className="p-4 text-center space-y-2.5">
          <p role="alert" className="text-[11.5px] text-rose-600 dark:text-rose-400">
            {t('feishu.loadFailed')}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void controller.loadState()}
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            {t('feishu.retry')}
          </Button>
        </Surface>
      )}

      {snapshot.phase === 'unbound' && (
        <Surface variant="inset" className="p-4 space-y-3">
          <div className="flex items-start gap-2.5">
            <span className="w-7 h-7 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center justify-center shrink-0 text-[var(--text-secondary)]">
              <MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
            </span>
            <div className="min-w-0 space-y-1">
              <h3 className="font-medium text-[var(--text-primary)]">{t('feishu.unbound.title')}</h3>
              <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                {t('feishu.unbound.desc')}
              </p>
            </div>
          </div>
          <div className="flex justify-end">
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={snapshot.starting}
              onClick={handleStartRegister}
            >
              <QrCode className="w-3.5 h-3.5" aria-hidden="true" />
              {snapshot.starting ? t('feishu.unbound.connecting') : t('feishu.unbound.connect')}
            </Button>
          </div>
        </Surface>
      )}

      {snapshot.phase === 'registering' && snapshot.registerSession && (
        <Surface variant="inset" className="p-4 space-y-3">
          {isReusingCredentials ? (
            <div className="flex flex-col items-center gap-3 py-4">
              <h3
                ref={registerHeadingRef}
                tabIndex={-1}
                className="font-medium text-[var(--text-primary)] outline-none"
              >
                {t('feishu.register.connecting')}
              </h3>
              {pollErrorRow}
            </div>
          ) : (
            <>
              <div className="space-y-1">
                <h3
                  ref={registerHeadingRef}
                  tabIndex={-1}
                  className="font-medium text-[var(--text-primary)] outline-none"
                >
                  {t('feishu.register.title')}
                </h3>
                <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {t('feishu.register.desc')}
                </p>
                <p className="text-[10.5px] leading-relaxed text-[var(--text-muted)]">
                  {t('feishu.register.pickHint')}
                </p>
              </div>

              <div className="flex flex-col items-center gap-3 py-1">
                {safeRegisterUrl ? (
                  <>
                    <FeishuQrCode key={snapshot.registerSession.sessionId} value={safeRegisterUrl} />
                    <a
                      href={safeRegisterUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      referrerPolicy="no-referrer"
                      className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--accent-brand)] hover:bg-[var(--bg-hover)] transition-colors"
                    >
                      <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      <span>{t('feishu.register.openLink')}</span>
                    </a>
                  </>
                ) : (
                  <p
                    role="alert"
                    className="rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-700 dark:text-rose-300"
                  >
                    {t('feishu.register.invalidUrl')}
                  </p>
                )}
                <p
                  className={
                    snapshot.remainingMs > 0
                      ? 'text-[11px] font-mono text-[var(--text-muted)]'
                      : 'text-[11px] text-[var(--text-muted)]'
                  }
                >
                  {snapshot.remainingMs > 0
                    ? t('feishu.register.countdown', { time: formatCountdownMs(snapshot.remainingMs) })
                    : t('feishu.register.confirming')}
                </p>
                {pollErrorRow}
              </div>
            </>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              loading={snapshot.cancelling}
              onClick={() => void controller.cancelRegister()}
            >
              {snapshot.cancelling ? t('feishu.register.cancelling') : t('feishu.register.cancel')}
            </Button>
          </div>
        </Surface>
      )}

      {snapshot.phase === 'register_failed' && (
        <Surface variant="inset" className="p-4 space-y-3">
          <div className="space-y-1">
            <h3
              ref={registerHeadingRef}
              tabIndex={-1}
              role="alert"
              className="font-medium text-rose-600 dark:text-rose-400 outline-none"
            >
              {snapshot.registerOutcome === 'expired'
                ? t('feishu.register.failed.expired')
                : snapshot.registerOutcome === 'denied'
                  ? t('feishu.register.failed.denied')
                  : snapshot.registerMessage || t('feishu.register.failed.error')}
            </h3>
          </div>
          <div className="flex justify-end">
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={snapshot.starting}
              onClick={handleStartRegister}
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              {t('feishu.register.rescan')}
            </Button>
          </div>
        </Surface>
      )}

      {snapshot.phase === 'binding' && binding && (
        <div className="space-y-3">
          {isSuspendedOrBlocked && (
            <div
              role="alert"
              className="rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 p-3 space-y-2.5"
            >
              <div className="space-y-1">
                <p className="font-medium text-rose-700 dark:text-rose-300">
                  {binding.connection === 'blocked_other_instance'
                    ? t('feishu.blocked.title')
                    : t('feishu.suspended.title')}
                </p>
                {binding.lastError && (
                  <p className="text-[11px] leading-relaxed text-rose-700/90 dark:text-rose-200 break-words">
                    {binding.lastError}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  variant={isSuspendedOnly ? 'outline' : 'primary'}
                  size="sm"
                  loading={snapshot.busyAction === 'enable'}
                  disabled={snapshot.busyAction !== null}
                  onClick={() => void controller.enable()}
                >
                  {snapshot.busyAction === 'enable' ? t('feishu.enabling') : t('feishu.enableHere')}
                </Button>
                {isSuspendedOnly && (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={snapshot.busyAction !== null}
                    onClick={(e) => openConfirm('rebind_group', e.currentTarget)}
                  >
                    {t('feishu.actions.rebindGroup')}
                  </Button>
                )}
              </div>
            </div>
          )}

          {binding.status === 'waiting_group' && (
            <Surface variant="inset" className="p-4 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-1 min-w-0">
                  <h3 className="font-medium text-[var(--text-primary)]">{t('feishu.waiting.title')}</h3>
                  <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                    {binding.ownerKnown
                      ? t('feishu.waiting.ownerKnownHint')
                      : t('feishu.waiting.ownerUnknownHint')}
                  </p>
                  <p className="text-[10.5px] text-[var(--text-muted)]">
                    {t('feishu.waiting.pollingHint')}
                  </p>
                  <p className="text-[10.5px] leading-relaxed text-[var(--text-muted)]">
                    {t('feishu.waiting.receiveHint')}
                  </p>
                </div>
                <ConnectionBadge connection={binding.connection} />
              </div>

              {binding.lastError && !isSuspendedOrBlocked && (
                <p
                  role="alert"
                  className="rounded-[var(--radius-sm)] border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-800 dark:text-amber-200 break-words"
                >
                  {binding.lastError}
                </p>
              )}

              {pollErrorRow}

              <FeishuCandidateList
                candidates={binding.candidates}
                ownerKnown={binding.ownerKnown}
                busyAction={snapshot.busyAction}
                onConfirm={(messageId) => void controller.confirmCandidate(messageId)}
                onReject={(messageId) => void controller.rejectCandidate(messageId)}
              />

              <div className="flex justify-end pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={snapshot.busyAction !== null}
                  onClick={(e) => openConfirm('unbind', e.currentTarget)}
                >
                  {t('feishu.actions.unbind')}
                </Button>
              </div>
            </Surface>
          )}

          {binding.status !== 'waiting_group' && (
            <Surface variant="inset" className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-medium text-[var(--text-primary)]">
                  {binding.status === 'suspended' ? t('feishu.binding.summary') : t('feishu.active.title')}
                </h3>
                <ConnectionBadge connection={binding.connection} />
              </div>

              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-[11px]">
                <div className="space-y-0.5 min-w-0">
                  <dt className="text-[var(--text-muted)]">{t('feishu.active.owner')}</dt>
                  <dd className="font-medium text-[var(--text-primary)] break-words">
                    {binding.ownerName || t('feishu.active.ownerUnknown')}
                  </dd>
                </div>
                <div className="space-y-0.5 min-w-0">
                  <dt className="text-[var(--text-muted)]">{t('feishu.active.chat')}</dt>
                  <dd className="font-medium text-[var(--text-primary)] break-words">
                    {binding.chatName || t('feishu.active.chatUnknown')}
                  </dd>
                </div>
              </dl>

              <FeishuAccessSection
                botId={snapshot.botId}
                active={modalOpen && active}
                accessMode={binding.accessMode ?? 'owner'}
                onSaved={(id, state) => controller.acceptState(id, state)}
              />

              {binding.lastError && !isSuspendedOrBlocked && (
                <p
                  role="alert"
                  className="rounded-[var(--radius-sm)] border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-800 dark:text-amber-200 break-words"
                >
                  {binding.lastError}
                </p>
              )}

              {pollErrorRow}

              <div className="flex flex-wrap items-center justify-end gap-2">
                {(binding.status === 'active' || (binding.status === 'suspended' && isBlocked)) && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={snapshot.busyAction !== null}
                    onClick={(e) => openConfirm('rebind_group', e.currentTarget)}
                  >
                    {t('feishu.actions.rebindGroup')}
                  </Button>
                )}
                {binding.status === 'active' && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={snapshot.busyAction !== null}
                    onClick={(e) => openConfirm('rebind_owner', e.currentTarget)}
                  >
                    {t('feishu.actions.rebindOwner')}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  disabled={snapshot.busyAction !== null}
                  onClick={(e) => openConfirm('unbind', e.currentTarget)}
                >
                  {t('feishu.actions.unbind')}
                </Button>
              </div>
            </Surface>
          )}
        </div>
      )}

      <p className="text-[10.5px] text-[var(--text-muted)]">{t('feishu.immediateEffect')}</p>

      {confirmMeta && (
        <ConfirmDialog
          open={confirmKind !== null}
          onOpenChange={handleConfirmOpenChange}
          title={confirmMeta.title}
          description={
            <div className="space-y-2">
              <p>{confirmMeta.desc}</p>
              {snapshot.error && (
                <p role="alert" className="text-[11px] text-rose-600 dark:text-rose-400 break-words">
                  {snapshot.error}
                </p>
              )}
            </div>
          }
          confirmText={confirmMeta.confirmText}
          variant={confirmMeta.variant}
          loading={confirmMeta.loading}
          onConfirm={handleConfirmAction}
        />
      )}
    </div>
  );
};

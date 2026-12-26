import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  Button,
  ConfirmDialog,
  QrCode,
  Surface,
  resolveSafeHttpUrl,
} from 'pi-bot/client';
import type { FeishuBindingView } from '../shared/types.js';
import type { FeishuAccessApi } from './accessController';
import {
  FeishuController,
  formatCountdownMs,
  type FeishuApiClient,
  type FeishuConfirmKind,
} from './controller';
import { FeishuAccessSection } from './FeishuAccessSection';
import { FeishuCandidateList } from './FeishuCandidateList';
import { useFeishuI18n, type FeishuMessageKey } from './i18n';
import {
  AlertTriangleIcon,
  ExternalLinkIcon,
  MessageSquareIcon,
  QrCodeIcon,
  RefreshCwIcon,
} from './icons';

export interface FeishuTabProps {
  active: boolean;
  modalOpen: boolean;
  botId: string | null;
  api?: FeishuApiClient;
  accessApi?: FeishuAccessApi;
  controller?: FeishuController;
  /** True when mounted inside a host `bot.settings.tab` tabpanel wrapper. */
  embedded?: boolean;
}

const CONNECTION_BADGE_KEYS: Record<FeishuBindingView['connection'], FeishuMessageKey> = {
  connecting: 'feishu.conn.connecting',
  connected: 'feishu.conn.connected',
  disconnected: 'feishu.conn.disconnected',
  blocked_other_instance: 'feishu.conn.blocked_other_instance',
};

function ConnectionBadge({ connection }: { connection: FeishuBindingView['connection'] }) {
  const { t } = useFeishuI18n();
  return (
    <span className={`pibot-feishu-badge pibot-feishu-badge--${connection}`}>
      <span className="pibot-feishu-badge-dot" aria-hidden="true" />
      <span>{t(CONNECTION_BADGE_KEYS[connection])}</span>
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
  accessApi,
  controller: externalController,
  embedded = false,
}) => {
  const { t } = useFeishuI18n();
  const tRef = useRef(t);
  tRef.current = t;

  const ownedControllerRef = useRef<FeishuController | null>(null);
  if (!externalController && !ownedControllerRef.current) {
    ownedControllerRef.current = new FeishuController({
      api,
      loadFailedError: () => tRef.current('feishu.loadFailed'),
      actionFailedError: () => tRef.current('feishu.actionFailed'),
      pollFailedError: () => tRef.current('feishu.waiting.pollError'),
      stateChangedError: () => tRef.current('feishu.stateChanged'),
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
    <div role="alert" className="pibot-feishu-poll-error">
      <span>{snapshot.pollError}</span>
      {snapshot.pollStopped && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => controller.retryPoll()}
        >
          <RefreshCwIcon className="pibot-feishu-icon-xs" />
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

  const panelAttrs = embedded
    ? {}
    : {
        role: 'tabpanel' as const,
        id: 'edit-bot-panel-feishu',
        'aria-labelledby': 'edit-bot-tab-feishu',
      };

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      {...panelAttrs}
      hidden={!active}
      className={active ? 'pibot-feishu-panel' : 'pibot-feishu-panel pibot-feishu-panel--hidden'}
    >
      <div role="note" className="pibot-feishu-notice">
        <AlertTriangleIcon className="pibot-feishu-icon-sm pibot-feishu-icon-offset" />
        <span>{t('feishu.singleInstanceWarning')}</span>
      </div>

      {snapshot.error && snapshot.phase !== 'load_error' && confirmKind === null && (
        <p role="alert" className="pibot-feishu-alert">
          {snapshot.error}
        </p>
      )}

      {(snapshot.phase === 'idle' || snapshot.phase === 'loading') && (
        <p className="pibot-feishu-loading">{t('feishu.loading')}</p>
      )}

      {snapshot.phase === 'load_error' && (
        <Surface variant="inset" className="pibot-feishu-surface pibot-feishu-stack-md pibot-feishu-surface--center">
          <p role="alert" className="pibot-feishu-error-text">
            {t('feishu.loadFailed')}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void controller.loadState()}
          >
            <RefreshCwIcon className="pibot-feishu-icon-sm" />
            {t('feishu.retry')}
          </Button>
        </Surface>
      )}

      {snapshot.phase === 'unbound' && (
        <Surface variant="inset" className="pibot-feishu-surface pibot-feishu-stack-lg">
          <div className="pibot-feishu-unbound-header">
            <span className="pibot-feishu-unbound-icon">
              <MessageSquareIcon className="pibot-feishu-icon-sm" />
            </span>
            <div className="pibot-feishu-min-0 pibot-feishu-stack-sm">
              <h3 className="pibot-feishu-heading">{t('feishu.unbound.title')}</h3>
              <p className="pibot-feishu-text-secondary">
                {t('feishu.unbound.desc')}
              </p>
            </div>
          </div>
          <div className="pibot-feishu-actions">
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={snapshot.starting}
              onClick={handleStartRegister}
            >
              <QrCodeIcon className="pibot-feishu-icon-sm" />
              {snapshot.starting ? t('feishu.unbound.connecting') : t('feishu.unbound.connect')}
            </Button>
          </div>
        </Surface>
      )}

      {snapshot.phase === 'registering' && snapshot.registerSession && (
        <Surface variant="inset" className="pibot-feishu-surface pibot-feishu-stack-lg">
          {isReusingCredentials ? (
            <div className="pibot-feishu-register-center pibot-feishu-register-center--reuse">
              <h3
                ref={registerHeadingRef}
                tabIndex={-1}
                className="pibot-feishu-heading"
              >
                {t('feishu.register.connecting')}
              </h3>
              {pollErrorRow}
            </div>
          ) : (
            <>
              <div className="pibot-feishu-stack-sm">
                <h3
                  ref={registerHeadingRef}
                  tabIndex={-1}
                  className="pibot-feishu-heading"
                >
                  {t('feishu.register.title')}
                </h3>
                <p className="pibot-feishu-text-secondary">
                  {t('feishu.register.desc')}
                </p>
                <p className="pibot-feishu-text-muted">
                  {t('feishu.register.pickHint')}
                </p>
              </div>

              <div className="pibot-feishu-register-center">
                {safeRegisterUrl ? (
                  <>
                    <QrCode
                      key={snapshot.registerSession.sessionId}
                      value={safeRegisterUrl}
                      ariaLabel={t('feishu.register.qrAria')}
                      loadingText={t('feishu.register.qrLoading')}
                      errorText={t('feishu.register.qrFailed')}
                    />
                    <a
                      href={safeRegisterUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      referrerPolicy="no-referrer"
                      className="pibot-feishu-register-link"
                    >
                      <ExternalLinkIcon className="pibot-feishu-icon-sm" />
                      <span>{t('feishu.register.openLink')}</span>
                    </a>
                  </>
                ) : (
                  <p role="alert" className="pibot-feishu-alert">
                    {t('feishu.register.invalidUrl')}
                  </p>
                )}
                <p
                  className={
                    snapshot.remainingMs > 0
                      ? 'pibot-feishu-countdown pibot-feishu-countdown--mono'
                      : 'pibot-feishu-countdown'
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

          <div className="pibot-feishu-actions">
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
        <Surface variant="inset" className="pibot-feishu-surface pibot-feishu-stack-lg">
          <div className="pibot-feishu-stack-sm">
            <h3
              ref={registerHeadingRef}
              tabIndex={-1}
              role="alert"
              className="pibot-feishu-heading pibot-feishu-heading--error"
            >
              {snapshot.registerOutcome === 'expired'
                ? t('feishu.register.failed.expired')
                : snapshot.registerOutcome === 'denied'
                  ? t('feishu.register.failed.denied')
                  : snapshot.registerMessage || t('feishu.register.failed.error')}
            </h3>
          </div>
          <div className="pibot-feishu-actions">
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={snapshot.starting}
              onClick={handleStartRegister}
            >
              <RefreshCwIcon className="pibot-feishu-icon-sm" />
              {t('feishu.register.rescan')}
            </Button>
          </div>
        </Surface>
      )}

      {snapshot.phase === 'binding' && binding && (
        <div className="pibot-feishu-stack-lg">
          {isSuspendedOrBlocked && (
            <div role="alert" className="pibot-feishu-alert-card">
              <div className="pibot-feishu-stack-sm">
                <p className="pibot-feishu-alert-title">
                  {binding.connection === 'blocked_other_instance'
                    ? t('feishu.blocked.title')
                    : t('feishu.suspended.title')}
                </p>
                {binding.lastError && (
                  <p className="pibot-feishu-alert-detail">
                    {binding.lastError}
                  </p>
                )}
              </div>
              <div className="pibot-feishu-actions">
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
            <Surface variant="inset" className="pibot-feishu-surface pibot-feishu-stack-lg">
              <div className="pibot-feishu-section-header">
                <div className="pibot-feishu-stack-sm pibot-feishu-min-0">
                  <h3 className="pibot-feishu-heading">{t('feishu.waiting.title')}</h3>
                  <p className="pibot-feishu-text-secondary">
                    {binding.ownerKnown
                      ? t('feishu.waiting.ownerKnownHint')
                      : t('feishu.waiting.ownerUnknownHint')}
                  </p>
                  <p className="pibot-feishu-text-muted">
                    {t('feishu.waiting.pollingHint')}
                  </p>
                  <p className="pibot-feishu-text-muted">
                    {t('feishu.waiting.receiveHint')}
                  </p>
                </div>
                <ConnectionBadge connection={binding.connection} />
              </div>

              {binding.lastError && !isSuspendedOrBlocked && (
                <p role="alert" className="pibot-feishu-notice pibot-feishu-notice--inline">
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

              <div className="pibot-feishu-actions pibot-feishu-actions--unbind">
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
            <Surface variant="inset" className="pibot-feishu-surface pibot-feishu-stack-lg">
              <div className="pibot-feishu-section-header pibot-feishu-section-header--center">
                <h3 className="pibot-feishu-heading">
                  {binding.status === 'suspended' ? t('feishu.binding.summary') : t('feishu.active.title')}
                </h3>
                <ConnectionBadge connection={binding.connection} />
              </div>

              <dl className="pibot-feishu-dl">
                <div className="pibot-feishu-dl-item">
                  <dt className="pibot-feishu-dl-term">{t('feishu.active.owner')}</dt>
                  <dd className="pibot-feishu-dl-desc">
                    {binding.ownerName || t('feishu.active.ownerUnknown')}
                  </dd>
                </div>
                <div className="pibot-feishu-dl-item">
                  <dt className="pibot-feishu-dl-term">{t('feishu.active.chat')}</dt>
                  <dd className="pibot-feishu-dl-desc">
                    {binding.chatName || t('feishu.active.chatUnknown')}
                  </dd>
                </div>
              </dl>

              <FeishuAccessSection
                botId={snapshot.botId}
                active={modalOpen && active}
                accessMode={binding.accessMode ?? 'owner'}
                api={accessApi}
                onSaved={(id, state) => controller.acceptState(id, state)}
              />

              {binding.lastError && !isSuspendedOrBlocked && (
                <p role="alert" className="pibot-feishu-notice pibot-feishu-notice--inline">
                  {binding.lastError}
                </p>
              )}

              {pollErrorRow}

              <div className="pibot-feishu-actions">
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

      <p className="pibot-feishu-text-muted">{t('feishu.immediateEffect')}</p>

      {confirmMeta && (
        <ConfirmDialog
          open={confirmKind !== null}
          onOpenChange={handleConfirmOpenChange}
          title={confirmMeta.title}
          description={
            <div className="pibot-feishu-stack-md">
              <p>{confirmMeta.desc}</p>
              {snapshot.error && (
                <p role="alert" className="pibot-feishu-confirm-error">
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

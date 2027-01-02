import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronUp,
  Eye,
  Lock,
  Shield,
  ShieldCheck,
  ShieldOff,
  Zap,
} from 'lucide-react';
import { setBots } from '../../app/appStore';
import { api } from '../../lib/api';
import { useI18n, type MessageKey } from '../../lib/i18n';
import { POPOVER_EXIT_MS, usePresence } from '../../lib/usePresence';
import type { AcpAgentStatus, AcpPermissionMode, BotConfig, SecurityPreset } from '../../types';

const PRESET_ORDER: readonly SecurityPreset[] = ['readonly', 'strict', 'standard', 'open'];

const PRESET_LABEL_KEY: Record<SecurityPreset, MessageKey> = {
  readonly: 'chat.security.preset.readonly',
  strict: 'chat.security.preset.strict',
  standard: 'chat.security.preset.standard',
  open: 'chat.security.preset.open',
};

const PRESET_DESC_KEY: Record<SecurityPreset, MessageKey> = {
  readonly: 'chat.security.preset.readonlyDesc',
  strict: 'chat.security.preset.strictDesc',
  standard: 'chat.security.preset.standardDesc',
  open: 'chat.security.preset.openDesc',
};

const PRESET_ICON: Record<SecurityPreset, React.ComponentType<{ className?: string }>> = {
  readonly: Eye,
  strict: ShieldCheck,
  standard: Shield,
  open: Zap,
};

const ACP_MODE_LABEL_KEY: Record<AcpPermissionMode, MessageKey> = {
  follow_policy: 'acp.perm.follow_policy',
  ask: 'acp.perm.ask',
  auto_allow: 'acp.perm.auto_allow',
  read_only: 'acp.perm.read_only',
  deny_all: 'acp.perm.deny_all',
  workspace_edits: 'acp.perm.workspace_edits',
};

function isLockedCeilingMode(mode?: AcpPermissionMode): mode is 'read_only' | 'deny_all' {
  return mode === 'read_only' || mode === 'deny_all';
}

function isLegacyOverrideMode(
  mode?: AcpPermissionMode,
): mode is 'ask' | 'auto_allow' | 'workspace_edits' {
  return mode === 'ask' || mode === 'auto_allow' || mode === 'workspace_edits';
}

async function defaultSaveBotSecurity(botId: string, preset: SecurityPreset | null): Promise<void> {
  const updated = await api<BotConfig>(`/api/bots/${encodeURIComponent(botId)}`, {
    method: 'PATCH',
    body: { security: { preset } },
  });
  setBots((prev) =>
    prev.map((b) =>
      b.id === botId
        ? {
            ...b,
            ...updated,
            security: updated.security,
            sortOrder: updated.sortOrder,
            pinnedOrder: updated.pinnedOrder,
          }
        : b,
    ),
  );
}

export interface ComposerSecurityPickerProps {
  activeBot: BotConfig | null;
  globalPreset: SecurityPreset;
  linkedAcpAgent?: AcpAgentStatus;
  onSaveSecurity?: (botId: string, preset: SecurityPreset | null) => Promise<void>;
  onOpenAcpSettings?: () => void;
  /** Controlled open state for tests; uncontrolled when omitted. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export const ComposerSecurityPicker: React.FC<ComposerSecurityPickerProps> = ({
  activeBot,
  globalPreset,
  linkedAcpAgent,
  onSaveSecurity = defaultSaveBotSecurity,
  onOpenAcpSettings,
  open: controlledOpen,
  onOpenChange,
}) => {
  const { t } = useI18n();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const { present, visible } = usePresence(open, POPOVER_EXIT_MS);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const [savingBotIds, setSavingBotIds] = useState<Readonly<Record<string, boolean>>>({});
  const [pendingByBotId, setPendingByBotId] = useState<Readonly<Record<string, SecurityPreset | null>>>({});
  const [errorsByBotId, setErrorsByBotId] = useState<Readonly<Record<string, string>>>({});

  const activeBotId = activeBot?.id ?? null;
  const activeBotIdRef = useRef<string | null>(activeBotId);
  activeBotIdRef.current = activeBotId;
  const prevBotIdRef = useRef<string | null>(activeBotId);
  const savingBotIdsRef = useRef<Set<string>>(new Set());

  const setOpen = useCallback(
    (next: boolean) => {
      setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );

  // Close an open menu when switching Bots so it cannot silently retarget the new Bot.
  // Per-bot pending/error records are kept keyed by botId so switching back shows true status.
  useEffect(() => {
    if (prevBotIdRef.current !== activeBotId) {
      prevBotIdRef.current = activeBotId;
      setOpen(false);
    }
  }, [activeBotId, setOpen]);

  useEffect(() => {
    if (!open) return;
    const menuEl = menuRef.current;
    const focusItems = () =>
      Array.from(
        menuEl?.querySelectorAll?.<HTMLButtonElement>('[role="menuitemradio"]:not([disabled])') ?? [],
      );
    const items = focusItems();
    const checked = items.find((el) => el.getAttribute('aria-checked') === 'true');
    (checked ?? items[0])?.focus?.();

    const handlePointerDown = (event: PointerEvent) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && root.contains(event.target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') {
        return;
      }
      const list = focusItems();
      if (list.length === 0) return;
      const activeIdx = list.findIndex((el) => el === document.activeElement);
      let nextIdx = 0;
      if (event.key === 'ArrowDown') nextIdx = activeIdx < 0 ? 0 : (activeIdx + 1) % list.length;
      else if (event.key === 'ArrowUp') nextIdx = activeIdx < 0 ? list.length - 1 : (activeIdx - 1 + list.length) % list.length;
      else if (event.key === 'Home') nextIdx = 0;
      else if (event.key === 'End') nextIdx = list.length - 1;
      event.preventDefault();
      list[nextIdx]?.focus?.();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, setOpen]);

  if (!activeBot) return null;

  const botId = activeBot.id;
  const botPreset = activeBot.security?.preset;
  const hasPending = Object.prototype.hasOwnProperty.call(pendingByBotId, botId);
  const scopedError = errorsByBotId[botId] ?? '';
  const isSaving = Boolean(savingBotIds[botId]);

  const selectedOverride: SecurityPreset | null = hasPending
    ? pendingByBotId[botId] ?? null
    : (botPreset ?? null);
  const effectivePreset: SecurityPreset = selectedOverride ?? globalPreset;
  const customRulesCount = activeBot.security?.rules
    ? Object.values(activeBot.security.rules).filter((dec) => dec !== undefined).length
    : 0;

  const acpMode = linkedAcpAgent?.permissionMode;
  const hasCeiling = Boolean(linkedAcpAgent && isLockedCeilingMode(acpMode));
  const hasLegacyOverride = Boolean(linkedAcpAgent && isLegacyOverrideMode(acpMode));
  const engineDisplayName = linkedAcpAgent?.name || linkedAcpAgent?.id || '';

  const handleSelect = async (nextPreset: SecurityPreset | null) => {
    if (savingBotIdsRef.current.has(botId)) return;
    const currentOverride = botPreset ?? null;
    if (nextPreset === currentOverride && !scopedError) {
      setOpen(false);
      return;
    }
    savingBotIdsRef.current.add(botId);
    setSavingBotIds((prev) => ({ ...prev, [botId]: true }));
    setPendingByBotId((prev) => ({ ...prev, [botId]: nextPreset }));
    setErrorsByBotId((prev) => {
      if (!(botId in prev)) return prev;
      const next = { ...prev };
      delete next[botId];
      return next;
    });
    try {
      await onSaveSecurity(botId, nextPreset);
      if (activeBotIdRef.current === botId) {
        setOpen(false);
        triggerRef.current?.focus();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorsByBotId((prev) => ({
        ...prev,
        [botId]: t('chat.security.saveFailed', { error: msg }),
      }));
    } finally {
      savingBotIdsRef.current.delete(botId);
      setSavingBotIds((prev) => {
        if (!(botId in prev)) return prev;
        const next = { ...prev };
        delete next[botId];
        return next;
      });
      setPendingByBotId((prev) => {
        if (!(botId in prev)) return prev;
        const next = { ...prev };
        delete next[botId];
        return next;
      });
    }
  };

  // Trigger visual appearance: honestly reflect engine ceilings / legacy auto_allow above Bot preset.
  let TriggerIcon = PRESET_ICON[effectivePreset];
  let triggerLabel = t(PRESET_LABEL_KEY[effectivePreset]);
  let triggerTone =
    'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]';

  if (hasCeiling && (acpMode === 'read_only' || acpMode === 'deny_all')) {
    TriggerIcon = acpMode === 'deny_all' ? ShieldOff : Lock;
    triggerLabel = t(
      acpMode === 'deny_all' ? 'chat.security.ceiling.deny_all' : 'chat.security.ceiling.read_only',
    );
    triggerTone =
      'bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]';
  } else if (hasLegacyOverride && acpMode === 'auto_allow') {
    TriggerIcon = Zap;
    triggerLabel = t('chat.security.preset.open');
    triggerTone =
      'bg-amber-500/15 border border-amber-500/30 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20';
  } else if (effectivePreset === 'readonly') {
    triggerTone =
      'bg-sky-500/10 border border-sky-500/25 text-sky-700 dark:text-sky-300 hover:bg-sky-500/15';
  } else if (effectivePreset === 'open') {
    triggerTone =
      'bg-amber-500/15 border border-amber-500/30 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20';
  }

  const globalPresetLabel = t(PRESET_LABEL_KEY[globalPreset]);

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        data-testid="composer-security-trigger"
        data-security-mode={hasCeiling ? `acp:${acpMode}` : hasLegacyOverride && acpMode === 'auto_allow' ? 'acp:auto_allow' : effectivePreset}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('chat.security.triggerAria', { label: triggerLabel })}
        title={t('chat.security.triggerAria', { label: triggerLabel })}
        onClick={() => setOpen(!open)}
        className={`inline-flex items-center gap-1 px-2 max-sm:px-1.5 py-1 rounded-full text-xs font-medium transition-colors select-none outline-none cursor-pointer whitespace-nowrap shrink-0 ${triggerTone}`}
      >
        <TriggerIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span className="max-[420px]:hidden">{triggerLabel}</span>
        {customRulesCount > 0 && (
          <span
            aria-hidden="true"
            className="w-1.5 h-1.5 rounded-full bg-[var(--accent-brand)] shrink-0"
          />
        )}
        <ChevronUp
          aria-hidden="true"
          className={`w-3 h-3 shrink-0 opacity-70 transition-transform duration-150 ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {present && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={t('chat.security.menuLabel')}
          data-testid="composer-security-menu"
          className={`absolute bottom-full right-0 sm:left-0 sm:right-auto mb-2 z-50 w-[280px] max-w-[calc(100vw-24px)] rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-lg p-1.5 transition-all duration-120 origin-bottom-right sm:origin-bottom-left ${
            visible ? 'opacity-100 translate-y-0 scale-100' : 'opacity-0 translate-y-1 scale-95 pointer-events-none'
          }`}
        >
          {(hasCeiling || hasLegacyOverride) && acpMode && (
            <div
              data-testid="composer-security-acp-banner"
              className="mb-1.5 rounded-[var(--radius-md)] border border-amber-500/25 bg-amber-500/10 px-2.5 py-2 text-[11px] leading-relaxed text-amber-800 dark:text-amber-200"
            >
              <p>
                {t(
                  hasCeiling ? 'chat.security.acpCeilingBanner' : 'chat.security.acpLegacyBanner',
                  {
                    name: engineDisplayName,
                    mode: t(ACP_MODE_LABEL_KEY[acpMode]),
                  },
                )}
              </p>
              {onOpenAcpSettings && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onOpenAcpSettings();
                  }}
                  className="mt-1 font-medium underline underline-offset-2 hover:opacity-80 cursor-pointer"
                >
                  {t('chat.security.openAcpSettings')}
                </button>
              )}
            </div>
          )}

          <button
            type="button"
            role="menuitemradio"
            aria-checked={selectedOverride === null}
            data-testid="composer-security-opt-inherit"
            disabled={isSaving}
            onClick={() => void handleSelect(null)}
            className="w-full flex items-start gap-2 px-2.5 py-2 rounded-[var(--radius-md)] text-left hover:bg-[var(--bg-hover)] disabled:opacity-60 transition-colors cursor-pointer"
          >
            <Shield className="w-3.5 h-3.5 mt-0.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]">
                <span>{t('chat.security.inheritTitle')}</span>
                <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] font-normal text-[var(--text-secondary)]">
                  {globalPresetLabel}
                </span>
              </span>
              <span className="block text-[10.5px] text-[var(--text-muted)] leading-snug mt-0.5">
                {t('chat.security.inheritDesc', { preset: globalPresetLabel })}
              </span>
            </span>
            {selectedOverride === null && (
              <Check className="w-3.5 h-3.5 mt-0.5 shrink-0 text-[var(--accent-brand)]" aria-hidden="true" />
            )}
          </button>

          <div role="separator" className="my-1 border-t border-[var(--border-subtle)]" />

          {PRESET_ORDER.map((preset) => {
            const Icon = PRESET_ICON[preset];
            const selected = selectedOverride === preset;
            const isYolo = preset === 'open';
            const isReadonly = preset === 'readonly';
            return (
              <button
                key={preset}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                data-testid={`composer-security-opt-${preset}`}
                disabled={isSaving}
                onClick={() => void handleSelect(preset)}
                className="w-full flex items-start gap-2 px-2.5 py-2 rounded-[var(--radius-md)] text-left hover:bg-[var(--bg-hover)] disabled:opacity-60 transition-colors cursor-pointer"
              >
                <Icon
                  className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${
                    isYolo
                      ? 'text-amber-600 dark:text-amber-400'
                      : isReadonly
                        ? 'text-sky-600 dark:text-sky-400'
                        : 'text-[var(--text-muted)]'
                  }`}
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1">
                  <span
                    className={`block text-xs font-medium ${
                      isYolo ? 'text-amber-700 dark:text-amber-300' : 'text-[var(--text-primary)]'
                    }`}
                  >
                    {t(PRESET_LABEL_KEY[preset])}
                  </span>
                  <span className="block text-[10.5px] text-[var(--text-muted)] leading-snug mt-0.5">
                    {t(PRESET_DESC_KEY[preset])}
                  </span>
                </span>
                {selected && (
                  <Check className="w-3.5 h-3.5 mt-0.5 shrink-0 text-[var(--accent-brand)]" aria-hidden="true" />
                )}
              </button>
            );
          })}

          {scopedError && (
            <div
              role="alert"
              className="mt-1.5 flex items-start gap-1.5 rounded-[var(--radius-md)] bg-rose-500/10 border border-rose-500/25 px-2.5 py-1.5 text-[10.5px] text-rose-600 dark:text-rose-400"
            >
              <AlertCircle className="w-3 h-3 mt-0.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">{scopedError}</span>
            </div>
          )}

          <div className="mt-1 pt-1.5 border-t border-[var(--border-subtle)] px-2.5 pb-1 space-y-1 text-[10.5px] text-[var(--text-muted)] leading-snug">
            {isSaving && <div>{t('chat.security.saving')}</div>}
            {customRulesCount > 0 && (
              <div>{t('chat.security.customRulesHint', { count: customRulesCount })}</div>
            )}
            <div>
              {linkedAcpAgent && !hasCeiling && !hasLegacyOverride
                ? t('chat.security.acpFollowHint', { name: engineDisplayName })
                : t('chat.security.hardRulesHint')}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

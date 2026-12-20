import React, { useEffect, useId, useMemo, useRef } from 'react';
import { Clock, OctagonX, RotateCcw, Settings2 } from 'lucide-react';
import type { AcpAgentStatus, SendMode, SkillEntry } from '../../../types';
import { writeDraft } from '../../../lib/drafts';
import {
  applySlashInsert,
  composeSlashSubmit,
  extractSlashQuery,
  filterSlashMenuItems,
  isSkillSlashQuery,
  type SlashMenuItem,
} from '../../../lib/slashCommands';
import type { ResolvedExtensionCommand } from '../../../lib/extensionCommands';
import { SlashCommandMenu, type SlashActionContext, type SlashActionItem } from './SlashCommandMenu';
import { useI18n } from '../../../lib/i18n';

export type { SlashActionContext };

function stripLeadingSlashTrigger(text: string, cursor: number): string {
  const end = Math.max(0, Math.min(cursor, text.length));
  const remaining = text.slice(end).replace(/^[ \n]/, '');
  return remaining.trim().length === 0 ? '' : remaining;
}

export function useComposerSlash(params: {
  text: string;
  setText: React.Dispatch<React.SetStateAction<string>>;
  textRef: React.MutableRefObject<string>;
  slashCursor?: number;
  setSlashCursor?: React.Dispatch<React.SetStateAction<number>>;
  slashCursorRef?: React.MutableRefObject<number>;
  pendingSelectionRef?: React.MutableRefObject<number | null>;
  draftKey: string | undefined;
  textareaRef: React.RefObject<HTMLTextAreaElement>;
  adjustHeight: () => void;
  resetHeight: () => void;
  slashDismissed: boolean;
  setSlashDismissed: React.Dispatch<React.SetStateAction<boolean>>;
  slashIndex: number;
  setSlashIndex: React.Dispatch<React.SetStateAction<number>>;
  onSlashNewTopic?: (ctx: SlashActionContext) => void;
  onSlashStopAll?: (ctx: SlashActionContext) => void;
  onSlashSchedule?: () => void;
  onSlashSettings?: () => void;
  extensionCommands: readonly ResolvedExtensionCommand[];
  acpAgents: readonly AcpAgentStatus[];
  slashSkills: readonly SkillEntry[];
  slashSkillsLoading: boolean;
  onSlashMenuOpen?: () => void;
  running: boolean;
  submitRef: React.MutableRefObject<
    (mode?: SendMode, overrideText?: string) => Promise<void> | void
  >;
}): {
  slashActionItems: SlashActionItem[];
  executeSlashAction: (action: SlashActionItem, options?: { standalone?: boolean }) => void;
  slashOpen: boolean;
  slashSkillEmpty: boolean;
  slashListboxId: string;
  hasSkillOptions: boolean;
  filteredSlashItems: SlashMenuItem<SlashActionItem>[];
  activeSlashIndex: number;
  slashOptionRefs: React.MutableRefObject<Array<HTMLButtonElement | null>>;
  setSlashIndex: React.Dispatch<React.SetStateAction<number>>;
  pickSlashItem: (item: SlashMenuItem<SlashActionItem>, trigger: 'enter' | 'tab' | 'click') => void;
  handleMenuKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => boolean;
  slashMenu: React.ReactNode;
} {
  const { t } = useI18n();
  const {
    text,
    setText,
    textRef,
    slashCursor,
    setSlashCursor,
    slashCursorRef,
    pendingSelectionRef,
    draftKey,
    textareaRef,
    adjustHeight,
    resetHeight,
    slashDismissed,
    setSlashDismissed,
    slashIndex,
    setSlashIndex,
    onSlashNewTopic,
    onSlashStopAll,
    onSlashSchedule,
    onSlashSettings,
    extensionCommands,
    acpAgents,
    slashSkills,
    slashSkillsLoading,
    onSlashMenuOpen,
    running,
    submitRef,
  } = params;

  const slashActionItems = useMemo<SlashActionItem[]>(() => {
    const items: SlashActionItem[] = [];
    if (onSlashNewTopic) {
      items.push({
        command: '/new',
        label: t('chat.slash.cmd.newLabel'),
        description: t('chat.slash.cmd.newDesc'),
        icon: <RotateCcw className="w-3.5 h-3.5" />,
        deferClear: true,
        run: onSlashNewTopic,
      });
    }
    if (onSlashStopAll) {
      items.push({
        command: '/stop',
        label: t('chat.slash.cmd.stopLabel'),
        description: t('chat.slash.cmd.stopDesc'),
        icon: <OctagonX className="w-3.5 h-3.5" />,
        deferClear: true,
        run: onSlashStopAll,
      });
    }
    if (onSlashSchedule) {
      items.push({
        command: '/schedule',
        label: t('chat.slash.cmd.schedulesLabel'),
        description: t('chat.slash.cmd.schedulesDesc'),
        icon: <Clock className="w-3.5 h-3.5" />,
        run: onSlashSchedule,
      });
    }
    if (onSlashSettings) {
      items.push({
        command: '/settings',
        label: t('chat.slash.cmd.settingsLabel'),
        description: t('chat.slash.cmd.settingsDesc'),
        icon: <Settings2 className="w-3.5 h-3.5" />,
        run: onSlashSettings,
      });
    }
    return items;
  }, [onSlashNewTopic, onSlashStopAll, onSlashSchedule, onSlashSettings, t]);

  const slashQuery = useMemo(() => extractSlashQuery(text, slashCursor), [text, slashCursor]);

  const filteredSlashItems = useMemo(
    () =>
      filterSlashMenuItems({
        query: slashQuery,
        actions: slashActionItems,
        extensionCommands,
        acpAgents,
        skills: slashSkills,
        skillsLoading: slashSkillsLoading,
      }),
    [slashQuery, slashActionItems, extensionCommands, acpAgents, slashSkills, slashSkillsLoading],
  );

  const slashOpen = !slashDismissed && filteredSlashItems.length > 0;
  const slashSkillEmpty = !slashDismissed && isSkillSlashQuery(slashQuery) && filteredSlashItems.length === 0;
  const slashMenuVisible = slashOpen || slashSkillEmpty;
  const activeSlashIndex =
    filteredSlashItems.length > 0
      ? Math.min(slashIndex, filteredSlashItems.length - 1)
      : 0;
  const hasSkillOptions = filteredSlashItems.some((item) => item.kind === 'skill');

  const slashListboxId = useId();
  const slashOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  slashOptionRefs.current.length = filteredSlashItems.length;
  const wasSlashVisibleRef = useRef(false);
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;

  useEffect(() => {
    if (slashMenuVisible && !wasSlashVisibleRef.current) {
      onSlashMenuOpen?.();
    }
    wasSlashVisibleRef.current = slashMenuVisible;
  }, [slashMenuVisible, onSlashMenuOpen]);

  useEffect(() => {
    if (!slashOpen) return;
    slashOptionRefs.current[activeSlashIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [slashOpen, activeSlashIndex]);

  const currentCursor = (): number => {
    const el = textareaRef.current;
    if (
      el &&
      typeof document !== 'undefined' &&
      document.activeElement === el &&
      typeof el.selectionStart === 'number'
    ) {
      return el.selectionStart;
    }
    if (typeof slashCursorRef?.current === 'number') {
      return slashCursorRef.current;
    }
    if (typeof slashCursor === 'number') {
      return slashCursor;
    }
    return textRef.current.length;
  };

  const insertSlashText = (
    prefix: string,
    options: { dismissMenu?: boolean; trailingSpace?: boolean } = {},
  ) => {
    const { dismissMenu = false, trailingSpace = false } = options;
    const result = applySlashInsert({
      text: textRef.current,
      cursor: currentCursor(),
      insert: prefix,
      trailingSpace,
    });
    textRef.current = result.text;
    if (slashCursorRef) slashCursorRef.current = result.cursor;
    if (pendingSelectionRef) pendingSelectionRef.current = result.cursor;
    setText(result.text);
    setSlashCursor?.(result.cursor);
    setSlashDismissed(dismissMenu);
    setSlashIndex(0);
    writeDraft(draftKey, result.text);
    adjustHeight();
    if (!pendingSelectionRef && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(result.cursor, result.cursor);
      });
    }
  };

  const applyConsumedTrigger = (
    expectedKey: string | undefined,
    expectedText: string,
    triggerEnd: number,
    standalone: boolean,
  ) => {
    if (draftKeyRef.current !== expectedKey || textRef.current !== expectedText) return;
    const nextValue = standalone ? '' : stripLeadingSlashTrigger(expectedText, triggerEnd);
    writeDraft(expectedKey, nextValue);
    textRef.current = nextValue;
    if (slashCursorRef) slashCursorRef.current = 0;
    if (pendingSelectionRef) pendingSelectionRef.current = nextValue ? 0 : null;
    setText(nextValue);
    setSlashCursor?.(0);
    setSlashDismissed(nextValue.length > 0);
    setSlashIndex(0);
    if (nextValue) adjustHeight();
    else resetHeight();
  };

  const executeSlashAction = (action: SlashActionItem, options?: { standalone?: boolean }) => {
    const standalone = options?.standalone === true;
    const expectedKey = draftKeyRef.current;
    const expectedText = textRef.current;
    const triggerEnd = currentCursor();
    const consume = () => applyConsumedTrigger(expectedKey, expectedText, triggerEnd, standalone);
    // 二次确认类动作（/new、/stop）不在打开弹窗前清空输入/草稿，交由确认成功后的 consume 仅移除触发词。
    if (action.deferClear) {
      setSlashDismissed(true);
      setSlashIndex(0);
      action.run({ consume });
      return;
    }
    consume();
    action.run({ consume });
  };

  const pickSlashItem = (item: SlashMenuItem<SlashActionItem>, trigger: 'enter' | 'tab' | 'click') => {
    if (item.kind === 'action') {
      executeSlashAction(item.action);
      return;
    }
    if (item.kind === 'skill-prefix') {
      insertSlashText('/skill:');
      return;
    }
    if (item.kind === 'acp-agent') {
      insertSlashText(item.command, { dismissMenu: true, trailingSpace: true });
      return;
    }
    if (item.kind === 'ext-command') {
      if (trigger === 'tab' || item.extCommand.takesArgs) {
        insertSlashText(item.command, { dismissMenu: true, trailingSpace: true });
        return;
      }
      if (trigger === 'enter' || (item.extCommand.actionId && !item.extCommand.promptTemplate)) {
        const outbound = composeSlashSubmit({
          text: textRef.current,
          cursor: currentCursor(),
          command: item.command,
        });
        setSlashDismissed(false);
        setSlashIndex(0);
        void submitRef.current(running ? 'followUp' : undefined, outbound);
        return;
      }
      insertSlashText(item.command, { dismissMenu: true, trailingSpace: true });
      return;
    }
    if (trigger === 'enter') {
      const outbound = composeSlashSubmit({
        text: textRef.current,
        cursor: currentCursor(),
        command: item.command,
      });
      setSlashDismissed(false);
      setSlashIndex(0);
      void submitRef.current(running ? 'followUp' : undefined, outbound);
      return;
    }
    insertSlashText(item.command, { trailingSpace: true });
  };

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if ((slashOpen || slashSkillEmpty) && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashDismissed(true);
        return true;
      }
    }
    if (slashOpen && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIndex((prev) => (prev + 1) % filteredSlashItems.length);
        return true;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIndex((prev) => (prev - 1 + filteredSlashItems.length) % filteredSlashItems.length);
        return true;
      }
      if ((e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey) {
        const picked = filteredSlashItems[activeSlashIndex];
        if (picked) {
          e.preventDefault();
          pickSlashItem(picked, e.key === 'Tab' ? 'tab' : 'enter');
          return true;
        }
      }
    }
    return false;
  };

  const slashMenu = (
    <SlashCommandMenu
      slashOpen={slashOpen}
      slashSkillEmpty={slashSkillEmpty}
      slashListboxId={slashListboxId}
      hasSkillOptions={hasSkillOptions}
      slashSkillsLoading={slashSkillsLoading}
      slashSkills={slashSkills}
      filteredSlashItems={filteredSlashItems}
      activeSlashIndex={activeSlashIndex}
      slashOptionRefs={slashOptionRefs}
      onHoverIndex={setSlashIndex}
      onPickItem={pickSlashItem}
    />
  );

  return {
    slashActionItems,
    executeSlashAction,
    slashOpen,
    slashSkillEmpty,
    slashListboxId,
    hasSkillOptions,
    filteredSlashItems,
    activeSlashIndex,
    slashOptionRefs,
    setSlashIndex,
    pickSlashItem,
    handleMenuKeyDown,
    slashMenu,
  };
}

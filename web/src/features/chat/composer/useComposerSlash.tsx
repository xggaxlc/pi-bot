import React, { useEffect, useId, useMemo, useRef } from 'react';
import { Clock, Network, OctagonX, RotateCcw, Settings2 } from 'lucide-react';
import { openSwarmKickoff } from '../../../store/swarmStore';
import type { AcpAgentStatus, SendMode, SkillEntry } from '../../../types';
import { writeDraft } from '../../../lib/drafts';
import {
  extractSlashQuery,
  filterSlashMenuItems,
  isSkillSlashQuery,
  type SlashMenuItem,
} from '../../../lib/slashCommands';
import type { ResolvedExtensionCommand } from '../../../lib/extensionCommands';
import { SlashCommandMenu, type SlashActionItem } from './SlashCommandMenu';
import { useI18n } from '../../../lib/i18n';

export function useComposerSlash(params: {
  text: string;
  setText: React.Dispatch<React.SetStateAction<string>>;
  textRef: React.MutableRefObject<string>;
  draftKey: string | undefined;
  textareaRef: React.RefObject<HTMLTextAreaElement>;
  adjustHeight: () => void;
  resetHeight: () => void;
  slashDismissed: boolean;
  setSlashDismissed: React.Dispatch<React.SetStateAction<boolean>>;
  slashIndex: number;
  setSlashIndex: React.Dispatch<React.SetStateAction<number>>;
  onSlashNewTopic?: () => void;
  onSlashStopAll?: () => void;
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
  executeSlashAction: (action: SlashActionItem) => void;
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
        run: onSlashNewTopic,
      });
    }
    if (onSlashStopAll) {
      items.push({
        command: '/stop',
        label: t('chat.slash.cmd.stopLabel'),
        description: t('chat.slash.cmd.stopDesc'),
        icon: <OctagonX className="w-3.5 h-3.5" />,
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
    items.push({
      command: '/swarm',
      label: t('chat.slash.cmd.swarmLabel'),
      description: t('chat.slash.cmd.swarmDesc'),
      icon: <Network className="w-3.5 h-3.5" />,
      run: openSwarmKickoff,
    });
    return items;
  }, [onSlashNewTopic, onSlashStopAll, onSlashSchedule, onSlashSettings, t]);

  const slashQuery = useMemo(() => extractSlashQuery(text), [text]);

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

  const insertSlashText = (nextValue: string, dismissMenu = false) => {
    textRef.current = nextValue;
    setText(nextValue);
    setSlashDismissed(dismissMenu);
    setSlashIndex(0);
    writeDraft(draftKey, nextValue);
    adjustHeight();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextValue.length, nextValue.length);
      });
    }
  };

  const executeSlashAction = (action: SlashActionItem) => {
    writeDraft(draftKey, '');
    setText('');
    textRef.current = '';
    setSlashDismissed(false);
    setSlashIndex(0);
    resetHeight();
    action.run();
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
      insertSlashText(`${item.command} `, true);
      return;
    }
    if (item.kind === 'ext-command') {
      if (trigger === 'tab' || item.extCommand.takesArgs) {
        insertSlashText(`${item.command} `, true);
        return;
      }
      if (trigger === 'enter' || (item.extCommand.actionId && !item.extCommand.promptTemplate)) {
        setSlashDismissed(false);
        setSlashIndex(0);
        void submitRef.current(running ? 'followUp' : undefined, item.command);
        return;
      }
      insertSlashText(`${item.command} `, true);
      return;
    }
    if (trigger === 'enter') {
      setSlashDismissed(false);
      setSlashIndex(0);
      void submitRef.current(running ? 'followUp' : undefined, item.command);
      return;
    }
    insertSlashText(`${item.command} `);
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

import React from 'react';
import { defineClientPlugin } from 'pi-bot/client';
import './client/feishu.css';
import { createFeishuAccessApi, createFeishuApiClient } from './client/api';
import { FeishuTab } from './client/FeishuTab';
import { FeishuMessageRow, type FeishuMessageRowProps } from './client/FeishuMessageRow';
import { FEISHU_TOOL_LABELS, getFeishuCopy } from './client/i18n';
import { MessageSquareIcon } from './client/icons';

export { FeishuTab, type FeishuTabProps } from './client/FeishuTab';
export { FeishuAccessSection, type FeishuAccessSectionProps } from './client/FeishuAccessSection';
export { FeishuCandidateList, type FeishuCandidateListProps } from './client/FeishuCandidateList';
export {
  FeishuMessageRow,
  parseFeishuMessagePluginData,
  type FeishuMessageRowProps,
} from './client/FeishuMessageRow';
export {
  FeishuController,
  defaultFeishuApi,
  formatCountdownMs,
  type FeishuApiClient,
  type FeishuConfirmKind,
  type FeishuControllerOptions,
  type FeishuPhase,
  type FeishuRegisterOutcome,
  type FeishuSnapshot,
} from './client/controller';
export {
  FeishuAccessController,
  defaultFeishuAccessApi,
  type FeishuAccessApi,
  type FeishuAccessControllerOptions,
  type FeishuAccessSnapshot,
} from './client/accessController';
export {
  FEISHU_LOCALE_MESSAGES,
  FEISHU_TOOL_LABELS,
  formatFeishuShortDateTime,
  getFeishuCopy,
  resolveFeishuLocale,
  translateFeishu,
  useFeishuI18n,
} from './client/i18n';
export {
  createFeishuAccessApi,
  createFeishuApiClient,
  getFeishuState,
  startFeishuRegister,
  getFeishuRegisterStatus,
  cancelFeishuRegister,
  confirmFeishuCandidate,
  rejectFeishuCandidate,
  rebindFeishu,
  enableFeishu,
  unbindFeishu,
  setFeishuAccess,
} from './client/api';

interface FeishuBotSettingsTabEntryProps {
  bot: { id: string } | null;
  active: boolean;
  modalOpen: boolean;
}

export default defineClientPlugin({
  apply(ctx) {
    const feishuApiClient = createFeishuApiClient(ctx.api);
    const feishuAccessApi = createFeishuAccessApi(ctx.api);

    const FeishuTabEntry: React.FC<FeishuBotSettingsTabEntryProps> = ({
      bot,
      active,
      modalOpen,
    }) => (
      <FeishuTab
        botId={bot?.id ?? null}
        active={active}
        modalOpen={modalOpen}
        api={feishuApiClient}
        accessApi={feishuAccessApi}
        embedded
      />
    );

    const FeishuMessageRowEntry: React.FC<FeishuMessageRowProps> = ({
      entry,
      displayTs,
      onOpenLightbox,
    }) => (
      <FeishuMessageRow
        entry={entry}
        displayTs={displayTs}
        onOpenLightbox={onOpenLightbox}
      />
    );

    const offTab = ctx.slots.registerKeyed('bot.settings.tab', 'feishu', FeishuTabEntry, {
      meta: {
        id: 'feishu',
        // Tab-bar copy follows the active UI locale (飞书 / 飛書 / Feishu).
        label: (locale: string) => getFeishuCopy(locale).tabLabel,
        shortLabel: (locale: string) => getFeishuCopy(locale).tabLabel,
        icon: MessageSquareIcon,
      },
    });

    const offRow = ctx.slots.registerKeyed('entry.renderer', 'app.feishu-message', FeishuMessageRowEntry);

    const offToolLabel = ctx.toolLabels.register('feishu_send', FEISHU_TOOL_LABELS);

    ctx.effect(() => () => {
      offTab();
      offRow();
      offToolLabel();
    });
  },
});

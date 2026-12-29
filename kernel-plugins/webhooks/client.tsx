import React from 'react';
import { defineClientPlugin } from 'pi-bot/client';
import './client/styles.css';
import { createWebhooksApiClient } from './client/api';
import { WebhooksTab } from './client/WebhooksTab';
import { getWebhooksCopy } from './client/i18n';

export { WebhooksTab, type WebhooksTabProps } from './client/WebhooksTab';

function WebhookIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2" />
      <path d="m6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06" />
      <path d="m12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8" />
    </svg>
  );
}

interface WebhooksBotSettingsTabEntryProps {
  bot: { id: string } | null;
  active: boolean;
  modalOpen: boolean;
}

export default defineClientPlugin({
  apply(ctx) {
    const apiClient = createWebhooksApiClient(ctx.api);

    const WebhooksTabEntry: React.FC<WebhooksBotSettingsTabEntryProps> = ({
      bot,
      active,
      modalOpen,
    }) => (
      <WebhooksTab
        botId={bot?.id ?? null}
        active={active}
        modalOpen={modalOpen}
        api={apiClient}
      />
    );

    const offTab = ctx.slots.registerKeyed('bot.settings.tab', 'webhooks', WebhooksTabEntry, {
      meta: {
        id: 'webhooks',
        label: (locale: string) => getWebhooksCopy(locale).tabLabel,
        shortLabel: (locale: string) => getWebhooksCopy(locale).tabLabel,
        icon: WebhookIcon,
      },
    });

    ctx.effect(() => offTab);
  },
});

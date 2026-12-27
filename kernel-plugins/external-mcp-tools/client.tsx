import React from 'react';
import { defineClientPlugin } from 'pi-bot/client';
import './client/styles.css';
import { ExternalMcpToolsTab } from './client/ExternalMcpToolsTab';
import { getCopy } from './client/i18n';

export { ExternalMcpToolsTab } from './client/ExternalMcpToolsTab';

export default defineClientPlugin({
  apply(ctx) {
    const offTab = ctx.slots.registerKeyed(
      'app.settings.tab',
      'external-mcp-tools',
      () => <ExternalMcpToolsTab />,
      {
        meta: {
          id: 'external-mcp-tools',
          label: (locale?: string) => getCopy(locale ?? 'zh-Hans').tabLabel,
          group: 'extensions',
          hostedSections: ['external-mcp'],
        } as never,
        order: 30,
      },
    );
    ctx.effect(() => offTab);
  },
});

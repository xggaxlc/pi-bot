import React from 'react';
import { defineClientPlugin } from 'pi-bot/client';
import './client/styles.css';
import { ExternalMcpToolsTab } from './client/ExternalMcpToolsTab';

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
          label: '外部 MCP 工具',
          group: 'extensions',
        } as never,
        order: 30,
      },
    );
    ctx.effect(() => offTab);
  },
});

import { defineKernelPlugin, type Context } from 'pi-bot/kernel';
import { EXTERNAL_MCP_TOOLS_PLUGIN_ID } from './shared/catalog.js';
import { createExternalMcpToolsApi } from './server/routes.js';
import { ExternalMcpToolsStore } from './server/store.js';
import { registerExternalMcpTools } from './server/tools.js';

export default defineKernelPlugin({
  name: EXTERNAL_MCP_TOOLS_PLUGIN_ID,
  inject: [
    'externalMcp',
    'http',
    'storage',
    'store',
    'db',
    'memory',
    'browserExt',
    'pluginServices',
    'lifecycle',
    'logger',
  ],
  apply(ctx: Context) {
    const db = ctx.storage.openDb(EXTERNAL_MCP_TOOLS_PLUGIN_ID, 'settings.db');
    const store = new ExternalMcpToolsStore(db, ctx.externalMcp.hostTools);
    const api = createExternalMcpToolsApi(store);
    const offApi = ctx.http.mountApi(EXTERNAL_MCP_TOOLS_PLUGIN_ID, api);
    const offTools = registerExternalMcpTools(ctx, store);

    ctx.effect(() => () => {
      offApi();
      for (const off of offTools) {
        try {
          off();
        } catch {
          // ignore disposer errors
        }
      }
    });
  },
});

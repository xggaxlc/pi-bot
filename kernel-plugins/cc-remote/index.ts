import { defineKernelPlugin, type Context } from 'pi-bot/kernel';
import { CC_REMOTE_PLUGIN_ID } from './shared/constants.js';
import { createCcRemoteApi } from './server/routes.js';
import { CcRemoteService } from './server/service.js';

export default defineKernelPlugin({
  name: CC_REMOTE_PLUGIN_ID,
  inject: ['acp', 'http', 'storage', 'logger'],
  apply(ctx: Context) {
    const log = ctx.logger(CC_REMOTE_PLUGIN_ID);
    const dataDir = ctx.storage.dataDir(CC_REMOTE_PLUGIN_ID);
    const service = new CcRemoteService({
      dataDir,
      pluginVersion: '0.1.0',
      acp: ctx.acp,
      onLog: (level, msg) => {
        if (level === 'error') log.error(msg);
        else if (level === 'warn') log.warn(msg);
        else log.info(msg);
      },
    });

    // Startup health check only logs warnings; never downloads or modifies acp.json.
    service.logStartupHealth();

    const api = createCcRemoteApi(service);
    const offApi = ctx.http.mountApi(CC_REMOTE_PLUGIN_ID, api);

    // Do NOT remove or disable the cc-remote ACP agent when the plugin stops or reloads.
    ctx.effect(() => () => {
      offApi();
      service.dispose();
    });
  },
});

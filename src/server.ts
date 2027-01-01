import {
  createServerApp,
  createServerRuntime,
  installServerShutdownHandlers,
  startServer,
  type CreatedServerApp,
  type ServerRuntime,
  type StartedServer,
} from './server/app.js';

// 实现已搬进 `src/routes/http.ts`（D129）；保留同名导出，`import { parseJsonBody } from './server.js'` 不变。
export { parseJsonBody } from './routes/http.js';
export { createServerApp, type CreatedServerApp, type ServerRuntime, type StartedServer };

const runtime = await createServerRuntime();
const { app, platform, maintenance } = runtime;

// In-process tests import this module and drive `app.request()` directly; listening would bind the live port.
const started = process.env.PI_BOT_NO_SERVE ? undefined : startServer(runtime);

export { app, platform, maintenance };

installServerShutdownHandlers(() => runtime.stop(started));

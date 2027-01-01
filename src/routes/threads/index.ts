import type { Hono } from 'hono';
import { registerThreadBackgroundJobs, type ThreadBackgroundJobsRouteDeps } from './background-jobs.js';
import { registerThreadLifecycle, type ThreadLifecycleRouteDeps } from './lifecycle.js';
import { registerThreadQueue, type ThreadQueueRouteDeps } from './queue.js';
import { registerThreadReads, type ThreadReadsRouteDeps } from './reads.js';
import { registerThreadUploads, type ThreadUploadsRouteDeps } from './uploads.js';

export type ThreadsRouteDeps = ThreadReadsRouteDeps &
  ThreadQueueRouteDeps &
  ThreadLifecycleRouteDeps &
  ThreadBackgroundJobsRouteDeps &
  ThreadUploadsRouteDeps;

// 线程与消息域路由（D129 Step 1）：原 src/server.ts 的 `// ---- threads` 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
export function registerThreads(app: Hono, platform: ThreadsRouteDeps): void {
  registerThreadReads(app, platform);
  registerThreadQueue(app, platform);
  registerThreadLifecycle(app, platform);
  registerThreadBackgroundJobs(app, platform);
  registerThreadUploads(app, platform);
}

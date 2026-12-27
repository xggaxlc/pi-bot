/**
 * Feishu step 1, end to end (split from feishu-flow.test.ts): native approval timer and non-crash queued cancel/edit cases.
 */
import { registerFeishuFlowQueueNonCrashTests } from './helpers/feishu-flow-cases.js';

registerFeishuFlowQueueNonCrashTests('native');

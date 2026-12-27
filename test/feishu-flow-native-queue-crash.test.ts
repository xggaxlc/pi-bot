/**
 * Feishu step 1, end to end (split from feishu-flow-native-queue.test.ts): native SIGKILL queued cancel/edit cases.
 */
import { registerFeishuFlowQueueCrashTests } from './helpers/feishu-flow-cases.js';

registerFeishuFlowQueueCrashTests('native');

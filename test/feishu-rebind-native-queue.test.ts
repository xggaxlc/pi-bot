/**
 * Feishu step 1, end to end (split from feishu-rebind-native.test.ts): native queue, lost-group, unbind and SIGKILL rebind cases.
 */
import { registerFeishuRebindQueueTests } from './helpers/feishu-rebind-cases.js';

registerFeishuRebindQueueTests('native');

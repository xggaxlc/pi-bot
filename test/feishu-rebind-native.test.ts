/**
 * Feishu step 1, end to end (split from feishu-rebind.test.ts): native rebind, unbind and lost group cases.
 */
import { registerFeishuRebindQueueTests, registerFeishuRebindSwitchTests } from './helpers/feishu-rebind-cases.js';

registerFeishuRebindSwitchTests('native');
registerFeishuRebindQueueTests('native');

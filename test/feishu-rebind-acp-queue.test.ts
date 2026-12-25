/**
 * Feishu step 1, end to end (split from feishu-rebind.test.ts): ACP queue/lost-group/unbind and retention cases.
 */
import { registerFeishuRebindQueueTests, registerFeishuRetentionTest } from './helpers/feishu-rebind-cases.js';

registerFeishuRebindQueueTests('acp');
registerFeishuRetentionTest();

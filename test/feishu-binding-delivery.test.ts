/**
 * Feishu step 1, end to end (split from feishu-binding-e2e.test.ts): submit retry, two bots in one group and withdrawn replies.
 */
import { registerFeishuBindingDeliveryTests } from './helpers/feishu-binding-cases.js';

registerFeishuBindingDeliveryTests('native');
registerFeishuBindingDeliveryTests('acp');

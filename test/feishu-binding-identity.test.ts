/**
 * Feishu step 1, end to end (split from feishu-binding-e2e.test.ts): account labels, owner @ binding and group rules.
 */
import { registerFeishuBindingIdentityTests } from './helpers/feishu-binding-cases.js';

registerFeishuBindingIdentityTests('native');
registerFeishuBindingIdentityTests('acp');

/**
 * Feishu step 1, end to end (split from feishu-binding-e2e.test.ts): owner change, bare @/media presets, @主人 and bot deletion.
 */
import { registerFeishuBindingExtrasTests, registerFeishuBindingLifecycleTests } from './helpers/feishu-binding-cases.js';

registerFeishuBindingLifecycleTests('native');
registerFeishuBindingLifecycleTests('acp');
registerFeishuBindingExtrasTests();

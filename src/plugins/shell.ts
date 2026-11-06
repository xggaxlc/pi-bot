import { createBashTool } from '@earendil-works/pi-durable/tools';
import { defineExtension } from '@earendil-works/pi-durable';

/** `bash` runs in the conversation's working directory; dangerous commands are gated by `security`. */
export const bashTool = createBashTool();

export function createShellPlugin() {
  return defineExtension({ name: 'shell', tools: [bashTool] });
}

import type { Extension } from '@earendil-works/pi-durable';
import type { PluginMeta } from '../domain/plugins.js';
import type { PluginServices } from '../runtime/services.js';
import { createIdentityPlugin } from './identity.js';
import { createCodingPlugin } from './coding.js';
import { createShellPlugin } from './shell.js';
import { createWebPlugin } from './web.js';
import { createTodoPlugin } from './todo.js';
import { createMemoryPlugin } from './memory.js';
import { createSkillsPlugin } from './skills.js';
import { createTeamCommPlugin, LEAD_ONLY_TOOLS } from './team-comm.js';
import { createSecurityPlugin } from './security.js';

/** Install order is significant: later tools with the same name win, and hooks run in this order. */
export const PLUGIN_META: PluginMeta[] = [
  { id: 'identity', alwaysOn: true },
  { id: 'security', alwaysOn: true },
  { id: 'coding' },
  { id: 'shell' },
  { id: 'web' },
  { id: 'todo' },
  { id: 'memory' },
  { id: 'skills' },
  { id: 'team-comm' },
];

export function buildExtensions(services: PluginServices): Map<string, Extension> {
  const extensions = new Map<string, Extension>();
  const add = (extension: Extension) => extensions.set(extension.name, extension);

  add(createIdentityPlugin(services));
  add(createSecurityPlugin(services));
  add(createCodingPlugin());
  add(createShellPlugin());
  add(createWebPlugin());
  add(createTodoPlugin());
  add(createMemoryPlugin(services));
  add(createSkillsPlugin(services));
  add(createTeamCommPlugin(services));

  return extensions;
}

export { LEAD_ONLY_TOOLS };

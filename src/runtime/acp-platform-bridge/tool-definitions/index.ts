import type { AcpBridgeSessionKind, McpToolDef } from '../types.js';
import { buildBackgroundJobToolDefinitions } from './background-jobs.js';
import { buildBrowserToolDefinitions } from './browser.js';
import { buildFollowUpToolDefinitions } from './followups.js';
import { buildPlatformMcpToolDefinitions } from './mcp.js';
import { buildMemoryToolDefinitions } from './memory.js';
import {
  reportToUserToolDefinition,
  sendFileToolDefinition,
  sendMessageToolDefinition,
} from './messaging.js';
import { buildPlatformAdminToolDefinitions } from './platform-admin.js';
import { buildPlatformToolDefinitions } from './platform.js';
import { buildRemoteFileToolDefinitions } from './remote-files.js';
import { buildRoutineToolDefinitions } from './routines.js';
import { buildSecretsToolDefinitions } from './secrets.js';
import { buildSkillsToolDefinitions } from './skills.js';
import { buildSwarmToolDefinitions } from './swarm.js';
import { buildTodoToolDefinitions } from './todos.js';
import {
  assignTaskToolDefinition,
  cancelSubagentToolDefinition,
  cancelTaskToolDefinition,
  listTasksToolDefinition,
  messageTaskToolDefinition,
  spawnSubagentToolDefinition,
} from './tasks.js';

/** 按既有固定顺序拼装全部平台工具定义（前 29 个与紧随的浏览器工具顺序影响模型视图，禁止重排；新增能力一律追加在末尾）。 */
export function buildToolDefinitions(
  sessionKind: AcpBridgeSessionKind = 'dm',
  options?: { includeBrowserEval?: boolean },
): McpToolDef[] {
  return [
    ...buildMemoryToolDefinitions(),
    sendFileToolDefinition(),
    ...buildPlatformToolDefinitions(),
    listTasksToolDefinition(),
    sendMessageToolDefinition(),
    assignTaskToolDefinition(),
    messageTaskToolDefinition(),
    cancelTaskToolDefinition(),
    reportToUserToolDefinition(sessionKind),
    spawnSubagentToolDefinition(),
    cancelSubagentToolDefinition(),
    ...buildRoutineToolDefinitions(),
    ...buildSwarmToolDefinitions(sessionKind),
    ...buildBrowserToolDefinitions({ includeEval: options?.includeBrowserEval }),
    ...buildSecretsToolDefinitions(),
    ...buildSkillsToolDefinitions(),
    ...buildFollowUpToolDefinitions(),
    ...buildPlatformMcpToolDefinitions(),
    ...buildPlatformAdminToolDefinitions(),
    ...buildRemoteFileToolDefinitions(),
    ...buildBackgroundJobToolDefinitions(),
    ...buildTodoToolDefinitions(),
  ];
}

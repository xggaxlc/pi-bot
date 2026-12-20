import type { AcpBridgeSessionKind, McpToolDef } from '../types.js';
import { buildMemoryToolDefinitions } from './memory.js';
import {
  reportToUserToolDefinition,
  sendFileToolDefinition,
  sendMessageToolDefinition,
} from './messaging.js';
import { buildPlatformToolDefinitions } from './platform.js';
import { buildRoutineToolDefinitions } from './routines.js';
import { buildSwarmToolDefinitions } from './swarm.js';
import {
  assignTaskToolDefinition,
  cancelSubagentToolDefinition,
  cancelTaskToolDefinition,
  listTasksToolDefinition,
  messageTaskToolDefinition,
  spawnSubagentToolDefinition,
} from './tasks.js';

/** 按既有固定顺序拼装全部 29 个平台工具定义（顺序影响模型视图，禁止随意重排）。 */
export function buildToolDefinitions(sessionKind: AcpBridgeSessionKind = 'dm'): McpToolDef[] {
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
  ];
}

import { renderPrompt } from '../../../prompts/render.js';
import {
  routineCompleteParameters,
  routineCreateParameters,
  routineIdParameters,
  routineListParameters,
  routineUpdateParameters,
} from '../../tool-params/routines.js';
import { toMcpInputSchema } from '../../tool-params/projection.js';
import type { McpToolDef } from '../types.js';

/**
 * `routine_update.deliver` 的描述在 ACP 桥历来是短文案（原生侧是长文案）。
 * 显式覆写以保留两边各自的对外文案逐字不变。
 */
const ACP_ROUTINE_UPDATE_DELIVER_DESCRIPTION = '送达方式：if_needed / wake / card';

/** 参数 schema 来自共享 pi-schema 定义（与原生 `schedule` / `routine-worker` 插件同一来源），见 `runtime/tool-params/routines.ts`。 */
export function buildRoutineToolDefinitions(): McpToolDef[] {
  return [
    {
      name: 'routine_list',
      description: renderPrompt('tools/routine_list').trim(),
      inputSchema: toMcpInputSchema(routineListParameters()),
    },
    {
      name: 'routine_create',
      description: renderPrompt('tools/routine_create').trim(),
      inputSchema: toMcpInputSchema(routineCreateParameters()),
    },
    {
      name: 'routine_update',
      description: renderPrompt('tools/routine_update').trim(),
      inputSchema: toMcpInputSchema(
        routineUpdateParameters({ deliverDescription: ACP_ROUTINE_UPDATE_DELIVER_DESCRIPTION }),
      ),
    },
    {
      name: 'routine_pause',
      description: renderPrompt('tools/routine_pause').trim(),
      inputSchema: toMcpInputSchema(routineIdParameters()),
    },
    {
      name: 'routine_resume',
      description: renderPrompt('tools/routine_resume').trim(),
      inputSchema: toMcpInputSchema(routineIdParameters()),
    },
    {
      name: 'routine_delete',
      description: renderPrompt('tools/routine_delete').trim(),
      inputSchema: toMcpInputSchema(routineIdParameters()),
    },
    {
      name: 'routine_run_now',
      description: renderPrompt('tools/routine_run_now').trim(),
      inputSchema: toMcpInputSchema(routineIdParameters()),
    },
    {
      name: 'routine_cancel_run',
      description: renderPrompt('tools/routine_cancel_run').trim(),
      inputSchema: toMcpInputSchema(routineIdParameters()),
    },
    {
      name: 'routine_history',
      description: renderPrompt('tools/routine_history').trim(),
      inputSchema: toMcpInputSchema(routineIdParameters()),
    },
    {
      name: 'routine_complete',
      description: renderPrompt('tools/routine_complete').trim(),
      inputSchema: toMcpInputSchema(routineCompleteParameters()),
    },
  ];
}

import { renderPrompt } from '../../../prompts/render.js';
import {
  SWARM_ACP_AGENT_ID_DESC_MANAGER,
  SWARM_ACP_AGENT_ID_DESC_MEMBER,
  SWARM_MODEL_DESC_MANAGER,
  SWARM_MODEL_DESC_MEMBER,
} from '../../swarm/member-spawn.js';
import {
  SWARM_ACTION_DESCRIPTION_COORDINATOR,
  SWARM_ACTION_DESCRIPTION_DM,
  SWARM_TITLE_DESCRIPTION_MANAGER,
  SWARM_TITLE_DESCRIPTION_MEMBER,
} from '../../swarm/tool-actions.js';
import type { AcpBridgeSessionKind, McpToolDef } from '../types.js';

/** Swarm 管理与共享消息板工具（参数 schema 与原生 `src/plugins/swarm.ts` 对齐）。 */
export function buildSwarmToolDefinitions(sessionKind: AcpBridgeSessionKind = 'dm'): McpToolDef[] {
  const member = sessionKind === 'swarm';
  const coordinator = sessionKind === 'swarm_coordinator';
  const swarmTool: McpToolDef = member
    ? {
        name: 'swarm',
        description: renderPrompt('tools/swarm').trim(),
        inputSchema: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              description:
                '操作类型：status / models / add（按层级分裂下级，受层级与名额上限约束）/ kill（仅限自己子树，级联终止下级）。',
            },
            name: { type: 'string', description: '成员名（add/kill 使用）：小写字母/数字/-/_，1–24 位。' },
            title: { type: 'string', description: SWARM_TITLE_DESCRIPTION_MEMBER },
            brief: { type: 'string', description: 'add 必填：下级成员初始任务书，自包含并自动发到消息板 @成员。' },
            role: { type: 'string', description: 'add 可选：worker（默认）或 verifier。' },
            model: { type: 'string', description: SWARM_MODEL_DESC_MEMBER },
            thinkingLevel: {
              type: 'string',
              description: 'add 可选：off / minimal / low / medium / high / xhigh / max。',
            },
            fork: {
              type: 'string',
              description: 'add 可选：仅可 fork 自己或自己子树内的存活成员（无权 fork coordinator、兄弟或已终止成员）。',
            },
            acpAgentId: {
              type: 'string',
              description: SWARM_ACP_AGENT_ID_DESC_MEMBER,
            },
            n: {
              type: 'number',
              description: 'add 可选：批量创建同质分身数量（n>1 时生成 <name>-1..n；n=1 时直接用 <name>）。',
            },
            tasks: {
              type: 'array',
              items: { type: 'string' },
              description: 'add 可选：按分片任务列表创建 <name>-1..k。',
            },
            reason: { type: 'string', description: 'kill 可选：终止原因。' },
          },
          required: ['action'],
        },
      }
    : {
        name: 'swarm',
        description: renderPrompt('tools/swarm').trim(),
        inputSchema: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              description: coordinator
                ? SWARM_ACTION_DESCRIPTION_COORDINATOR
                : SWARM_ACTION_DESCRIPTION_DM,
            },
            goal: { type: 'string', description: 'create 必填：Swarm 总目标，写清要交付的内容与验收方式。' },
            title: { type: 'string', description: SWARM_TITLE_DESCRIPTION_MANAGER },
            workDir: { type: 'string', description: 'create 可选：工作目录锚点（省略时本地环境默认取当前 Bot 工作区）。' },
            name: { type: 'string', description: '成员名（add/model/kill 使用）：小写字母/数字/-/_，1–24 位。' },
            brief: { type: 'string', description: 'add 必填：分身初始任务书，自包含并自动发到消息板 @成员。' },
            role: { type: 'string', description: 'add 可选：worker（默认）或 verifier。' },
            model: { type: 'string', description: SWARM_MODEL_DESC_MANAGER },
            thinkingLevel: {
              type: 'string',
              description: 'add/model 可选：off / minimal / low / medium / high / xhigh / max。',
            },
            fork: { type: 'string', description: 'add 可选：coordinator 或已有成员名，继承其会话上下文。' },
            acpAgentId: {
              type: 'string',
              description: SWARM_ACP_AGENT_ID_DESC_MANAGER,
            },
            n: {
              type: 'number',
              description: 'add 可选：批量创建同质分身数量（n>1 时生成 <name>-1..n；n=1 时直接用 <name>）。',
            },
            tasks: {
              type: 'array',
              items: { type: 'string' },
              description: 'add 可选：按分片任务列表创建 <name>-1..k。',
            },
            wake: { type: 'boolean', description: 'model 可选：切换模型后是否立刻唤醒该成员。' },
            reason: { type: 'string', description: 'pause/kill 可选：原因说明。' },
            outcome: { type: 'string', description: 'close 可选：completed（默认）或 cancelled。' },
            summary: { type: 'string', description: 'overview/close 可选：整体摘要或收口结论。' },
            resetBudget: {
              type: 'boolean',
              description: 'resume 可选：是否重置连续自动唤醒计数（触达 board_limit 时同步重置 Bot 发言计数）。',
            },
            groups: {
              type: 'array',
              description: 'overview 可选：结构化工作组列表（省略时保留现有分组）。',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: '分组 id。' },
                  title: { type: 'string', description: '分组标题。' },
                  status: { type: 'string', description: 'pending / in_progress / done / blocked。' },
                  members: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '所属成员名列表。',
                  },
                  note: { type: 'string', description: '分组说明。' },
                },
                required: ['id', 'title', 'status'],
              },
            },
          },
          required: ['action'],
        },
      };

  return [
    swarmTool,
    {
      name: 'swarm_post',
      description: renderPrompt('tools/swarm_post').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          body: { type: 'string', description: '消息正文（最长 8192 字；长日志请落文件只贴路径和摘要）。' },
          mentions: {
            type: 'array',
            items: { type: 'string' },
            description: '要唤醒的成员名列表（下一步该谁做就 @谁；仅最终结果/卡住/改分工/拍板 @coordinator；禁止 @all）。',
          },
          kind: { type: 'string', description: '消息类型：brief / update / question / handoff / verdict。' },
          verdict: {
            type: 'string',
            description: member
              ? '检查结论：pass 或 fail；填写后 kind 自动归为 verdict。'
              : '检查结论（仅成员可用）：pass 或 fail；填写后 kind 自动归为 verdict。',
          },
          reviewed: {
            type: 'array',
            items: { type: 'string' },
            description: member
              ? '被检查的 worker 成员名数组（须配合 verdict，不能含自己/verifier/coordinator）。'
              : '被检查的 worker 成员名数组（仅成员可用，须配合 verdict）。',
          },
          replyToSeq: { type: 'number', description: '回复的消息板序号。' },
          urgent: { type: 'boolean', description: 'true 时仅对正在工作的原生成员尝试 steer 插话（协调者与 ACP 成员只排队）。' },
        },
        required: ['body'],
      },
    },
    {
      name: 'swarm_read',
      description: renderPrompt('tools/swarm_read').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          afterSeq: { type: 'number', description: '只读取大于该序号的消息；显式传入时从该序号之后增量正序返回。' },
          beforeSeq: { type: 'number', description: '只读取小于该序号的消息（配合 limit 向前翻页）。' },
          tail: {
            type: 'boolean',
            description: '默认 true：未传 afterSeq/beforeSeq 时返回最近 limit 条（正序）；传 false 则从最早开始正序读取。',
          },
          limit: {
            type: 'number',
            description: '返回条数上限（1–100，默认 30；输出约 48KB 封顶，超出会给出 afterSeq 续读游标）。',
          },
          author: { type: 'string', description: '按作者名过滤。' },
          mentionsMe: { type: 'boolean', description: 'true 时仅看提及自己的消息。' },
        },
      },
    },
    {
      name: 'swarm_status',
      description: renderPrompt('tools/swarm_status').trim(),
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
  ];
}

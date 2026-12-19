import { renderPrompt } from '../../../prompts/render.js';
import type { McpToolDef } from '../types.js';

/** Swarm 管理与共享消息板工具（参数 schema 与原生 `src/plugins/swarm.ts` 对齐）。 */
export function buildSwarmToolDefinitions(): McpToolDef[] {
  return [
    {
      name: 'swarm',
      description: renderPrompt('tools/swarm').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            description:
              '操作类型：create / status / models / add / model / overview / pause / resume / kill / close（create 仅在用户明确要求开启 Swarm 时使用）。',
          },
          goal: { type: 'string', description: 'create 必填：Swarm 总目标，写清要交付的内容与验收方式。' },
          title: { type: 'string', description: 'create 可选：Swarm 标题，默认取 goal 首行。' },
          repoPath: {
            type: 'string',
            description: 'create 可选：绑定仓库的绝对路径（成员 worktree 隔离用）；省略则不绑仓库。',
          },
          envId: {
            type: 'string',
            description: 'create 可选：运行环境 id（local 或远程环境）；省略则用 Bot 默认环境。',
          },
          name: { type: 'string', description: '成员名（add/model/kill 使用）：小写字母/数字/-/_，1–24 位。' },
          brief: { type: 'string', description: 'add 必填：分身初始任务书，自包含并自动发到消息板 @成员。' },
          role: { type: 'string', description: 'add 可选：worker（默认）或 verifier。' },
          model: { type: 'string', description: 'add/model 可选：模型引用 provider/modelId 或唯一模型 id。' },
          thinkingLevel: {
            type: 'string',
            description: 'add/model 可选：off / minimal / low / medium / high / xhigh / max。',
          },
          fork: { type: 'string', description: 'add 可选：coordinator 或已有成员名，继承其会话上下文。' },
          workspace: {
            type: 'string',
            description: 'add 可选：inherit（默认）或 worktree（独立 git worktree 隔离，需启动时配置仓库路径）。',
          },
          acpAgentId: {
            type: 'string',
            description: 'add 可选：外部 ACP 智能体 id，如 antigravity/codex/codebuddy；与 model/thinkingLevel 互斥，v1 不支持 fork。',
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
          force: {
            type: 'boolean',
            description: 'kill 可选：若成员 worktree 存在未提交改动或未合并提交，是否强制终止并移除目录（默认 false）。',
          },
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
    },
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
            description: '要唤醒的成员名列表（如 coordinator 或其他成员名，禁止 @all）。',
          },
          kind: { type: 'string', description: '消息类型：brief / update / question / handoff / verdict。' },
          replyToSeq: { type: 'number', description: '回复的消息板序号。' },
          urgent: { type: 'boolean', description: 'true 时对正在执行的成员尝试 steer 插话。' },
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
          afterSeq: { type: 'number', description: '只读取大于该序号的消息，默认 0。' },
          limit: { type: 'number', description: '返回条数上限（1–100，默认 30）。' },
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

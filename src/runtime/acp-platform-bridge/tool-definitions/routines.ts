import { renderPrompt } from '../../../prompts/render.js';
import type { McpToolDef } from '../types.js';

export function buildRoutineToolDefinitions(): McpToolDef[] {
  return [
    {
      name: 'routine_list',
      description: renderPrompt('tools/routine_list').trim(),
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'routine_create',
      description: renderPrompt('tools/routine_create').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '定时任务的标题，一句话说明要做什么' },
          prompt: { type: 'string', description: '每次触发时发给执行会话的完整指令' },
          kind: { type: 'string', description: 'cron / every / at / watch；不传时按给的时间字段推断' },
          cronExpr: { type: 'string', description: 'kind=cron：5 段 cron 表达式，如 "0 9 * * 1-5"' },
          every: { type: 'string', description: 'kind=every / watch：固定间隔，如 "30m"、"2h"' },
          at: { type: 'string', description: 'kind=at：一次性触发时间，ISO 时间或 "in 30m"' },
          timezone: { type: 'string', description: 'IANA 时区，默认取平台设置的时区' },
          enabled: { type: 'boolean', description: '创建后是否立即启用，默认启用' },
          deleteAfterRun: { type: 'boolean', description: 'kind=at：跑完自动删除这个定时任务' },
          context: { type: 'string', description: '运行上下文：fresh（默认，每次新会话）/ continue（复用上一次的执行会话）' },
          deliver: {
            type: 'string',
            description: '送达方式：if_needed（默认，有问题才通知：没事主对话零消息，有事送卡片并叫醒你跟进）/ wake（每次有结果都送卡片并叫醒）/ card（只送卡片，不叫醒）',
          },
        },
        required: ['title', 'prompt'],
      },
    },
    {
      name: 'routine_update',
      description: renderPrompt('tools/routine_update').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '定时任务 id（routine_list 可以查）' },
          title: { type: 'string', description: '新的标题' },
          prompt: { type: 'string', description: '新的触发指令' },
          kind: { type: 'string', description: '新的调度类型：cron / every / at / watch' },
          cronExpr: { type: 'string', description: 'kind=cron：新的 5 段 cron 表达式' },
          every: { type: 'string', description: 'kind=every / watch：新的固定间隔，如 "30m"' },
          at: { type: 'string', description: 'kind=at：新的一次性触发时间' },
          timezone: { type: 'string', description: '新的 IANA 时区' },
          enabled: { type: 'boolean', description: 'true 启用 / false 暂停' },
          deleteAfterRun: { type: 'boolean', description: 'kind=at：跑完是否自动删除' },
          deliver: { type: 'string', description: '送达方式：if_needed / wake / card' },
        },
        required: ['id'],
      },
    },
    {
      name: 'routine_pause',
      description: renderPrompt('tools/routine_pause').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '定时任务 id（routine_list 可以查）' },
        },
        required: ['id'],
      },
    },
    {
      name: 'routine_resume',
      description: renderPrompt('tools/routine_resume').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '定时任务 id（routine_list 可以查）' },
        },
        required: ['id'],
      },
    },
    {
      name: 'routine_delete',
      description: renderPrompt('tools/routine_delete').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '定时任务 id（routine_list 可以查）' },
        },
        required: ['id'],
      },
    },
    {
      name: 'routine_run_now',
      description: renderPrompt('tools/routine_run_now').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '定时任务 id（routine_list 可以查）' },
        },
        required: ['id'],
      },
    },
    {
      name: 'routine_cancel_run',
      description: renderPrompt('tools/routine_cancel_run').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '定时任务 id（routine_list 可以查）' },
        },
        required: ['id'],
      },
    },
    {
      name: 'routine_history',
      description: renderPrompt('tools/routine_history').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '定时任务 id（routine_list 可以查）' },
        },
        required: ['id'],
      },
    },
    {
      name: 'routine_complete',
      description: renderPrompt('tools/routine_complete').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          notify: {
            type: 'boolean',
            description: 'true = 有需要用户知道或处理的问题，送到主对话由主对话处理；false = 没事，不找人。',
          },
          summary: {
            type: 'string',
            description: '一两句结论，写进执行记录；notify 为 true 时也是送到主对话的正文。',
          },
        },
        required: ['notify', 'summary'],
      },
    },
  ];
}

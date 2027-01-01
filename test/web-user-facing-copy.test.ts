/**
 * 面向用户的文案与提示方式（用户可见处说「任务」「分身」，不出现「工单」和工具名；失败不弹浏览器原生弹窗）。
 *
 * - 源码扫描：`web/src` 里没有 `alert(` 调用；非注释行里没有「工单」和 `spawn_subagent` 这类工具名
 *   （`ToolExecutionCard` 的 `case 'assign_task'` 与 `lib/processGroup.ts` 的 `TOOL_LABELS` 键是按工具名取中文标签，
 *   不是显示文本，单独放过）。
 * - 渲染断言：安全审批卡显示 Bot 名字（找不到才退回 id）；卡住面板把看板行叫「任务」，清法里没有工具名。
 * - 发送失败文案：有码走对照表，没码是「发送失败」+ 原文。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { CLEAR_ACTION_BY_KIND } from '../src/runtime/stale-work.js';
import { h, importWeb, renderUi, webSrcRoot } from './helpers/web.js';

const { SafetyApprovalCard } = await importWeb<{ SafetyApprovalCard: any }>('features/board/SafetyApprovalCard');
const { StaleWorkNotice } = await importWeb<{ StaleWorkNotice: any }>('features/settings/StaleWorkNotice');
const { sendErrorMessage } = await importWeb<{ sendErrorMessage: (err: unknown) => string }>('features/chat/lib/sendError');

function webSources(dir = webSrcRoot): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) out.push(...webSources(full));
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

/** 去掉块注释和行注释后剩下的代码行（够用的近似：不处理字符串里的 `//`，这里也没有这种字面量）。 */
function codeLines(source: string): { line: number; text: string }[] {
  const lines: { line: number; text: string }[] = [];
  let inBlock = false;
  source.split('\n').forEach((raw, index) => {
    let text = raw;
    if (inBlock) {
      const end = text.indexOf('*/');
      if (end < 0) return;
      text = text.slice(end + 2);
      inBlock = false;
    }
    text = text.replace(/\/\*.*?\*\//g, '');
    const open = text.indexOf('/*');
    if (open >= 0) {
      inBlock = true;
      text = text.slice(0, open);
    }
    text = text.replace(/(^|[^:])\/\/.*$/, '$1');
    if (text.trim()) lines.push({ line: index + 1, text });
  });
  return lines;
}

test('web/src 里没有 alert() 弹窗：失败一律走就近的提示条 / 对话框', () => {
  const hits: string[] = [];
  for (const file of webSources()) {
    for (const { line, text } of codeLines(fs.readFileSync(file, 'utf8'))) {
      if (/(^|[^\w.'"-])(window\.)?alert\(/.test(text)) hits.push(`${path.relative(webSrcRoot, file)}:${line}`);
    }
  }
  assert.deepEqual(hits, []);
});

test('web/src 的非注释代码里没有「工单」和工具名', () => {
  const hits: string[] = [];
  for (const file of webSources()) {
    const rel = path.relative(webSrcRoot, file);
    for (const { line, text } of codeLines(fs.readFileSync(file, 'utf8'))) {
      if (text.includes('工单')) hits.push(`${rel}:${line} 工单`);
      // 工具名 → 中文标签 / 细化动作映射表的键就是工具名，不是显示文本；字符串字面量本身仍受下方检查。
      // 这两张表随 `lib/processGroup.ts` 拆进了 `lib/process-group/`，两条路径都算。
      const target = rel === path.join('lib', 'processGroup.ts')
        || rel === path.join('lib', 'process-group', 'toolLabels.ts')
        ? text.replace(/^\s*[a-z_]+:\s*/, '')
        : text;
      for (const tool of ['spawn_subagent', 'cancel_task', 'message_task', 'cancel_subagent', 'stop_all_work']) {
        if (target.includes(tool)) hits.push(`${rel}:${line} ${tool}`);
      }
    }
  }
  assert.deepEqual(hits, []);
});

const APPROVAL = {
  id: 'ap-1',
  botId: 'bot-0a1b',
  tool: 'bash',
  args: { command: 'ls' },
  reason: 'x',
  createdAt: 1_800_000_000_000,
};

test('安全审批卡显示 Bot 名字，不显示 botId', async () => {
  const html = await renderUi(h(SafetyApprovalCard, { approval: APPROVAL, botName: '豆见', onDecide: async () => {} }));
  assert.match(html, /豆见/);
  assert.equal(html.includes('bot-0a1b'), false, html);
});

test('安全审批卡：找不到 Bot 名字时才退回 id（不显示空白）', async () => {
  const html = await renderUi(h(SafetyApprovalCard, { approval: APPROVAL, onDecide: async () => {} }));
  assert.match(html, /bot-0a1b/);
});

test('卡住面板：看板行叫「任务」，清法里没有工具名', async () => {
  const report = {
    ok: true,
    checkedAt: 1_800_000_000_000,
    minAgeMs: 120_000,
    total: 1,
    truncated: false,
    items: [{
      kind: 'task' as const,
      id: 't-1',
      title: '夜间巡检',
      botId: 'b-to',
      botName: '豆见',
      runtimeTaskId: '7',
      at: 1_800_000_000_000,
      ageMs: 20 * 60_000,
      status: 'running' as const,
      reason: 'runtime_missing',
      detail: 'x',
      action: CLEAR_ACTION_BY_KIND.task,
    }],
  };
  const html = await renderUi(h(StaleWorkNotice, { report }));
  assert.match(html, /\[任务\]/);
  assert.equal(html.includes('工单'), false, html);
  assert.equal(html.includes('cancel_task'), false, html);
  for (const action of Object.values(CLEAR_ACTION_BY_KIND)) {
    assert.equal(/工单|_task|_subagent/.test(action), false, action);
  }
});

test('发送失败文案：有码走对照表，没码是「发送失败」+ 后端原文', () => {
  const noModel = Object.assign(new Error('raw'), { code: 'no_model' });
  assert.match(sendErrorMessage(noModel), /还没有可用的模型/);
  assert.equal(sendErrorMessage(new Error('网络断了')), '发送失败: 网络断了');
  assert.equal(sendErrorMessage('x'), '发送失败: x');
});

test('安全审批卡：无 onDecide 时禁用按钮；命令卡默认折叠详情，非命令卡默认展开参数', async () => {
  const readonlyHtml = await renderUi(h(SafetyApprovalCard, { approval: APPROVAL, botName: '豆见' }));
  const buttons = readonlyHtml.match(/<button[^>]*>/g) ?? [];
  assert.equal(buttons.length, 3);
  assert.ok(buttons.every((tag) => /\bdisabled\b/.test(tag)), '无 onDecide 时三个按钮都必须禁用');
  assert.equal(/<details[^>]*\bopen\b/.test(readonlyHtml), false, '已有命令展示时详细参数默认折叠');

  const writeApproval = {
    id: 'ap-2',
    botId: 'bot-0a1b',
    tool: 'write',
    capability: 'fs.write.outside',
    args: { path: '/etc/hosts', content: '127.0.0.1 demo' },
    reason: '写入外部路径',
    createdAt: 1_800_000_000_000,
  };
  const writeHtml = await renderUi(h(SafetyApprovalCard, { approval: writeApproval, botName: '豆见', onDecide: async () => {} }));
  assert.ok(writeHtml.includes('/etc/hosts') && writeHtml.includes('写入内容'), '文件写入应显示路径和写入内容预览');
  assert.equal(/<details[^>]*\bopen\b/.test(writeHtml), false, '文件写入无额外参数时不再展开整段 JSON');

  const otherApproval = {
    id: 'ap-3',
    botId: 'bot-0a1b',
    tool: 'mcp_call',
    capability: 'mcp.call',
    args: { server: 'demo', tool: 'fetch', url: 'https://example.com' },
    reason: '外部工具调用',
    createdAt: 1_800_000_000_000,
  };
  const otherHtml = await renderUi(h(SafetyApprovalCard, { approval: otherApproval, botName: '豆见', onDecide: async () => {} }));
  assert.equal(/<details[^>]*\bopen\b/.test(otherHtml), true, '非命令/非文件类工具参数全在 args 里，必须默认展开');
});

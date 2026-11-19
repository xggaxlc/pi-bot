/**
 * 兜底折叠模型正文中异常回显的拍平工具调用记录（`Assistant: [tool call ...]` / `Human: [tool result ...]`）。
 *
 * 现场：部分上游代理把多轮 `tool_use` / `tool_result` 拍平成纯文本喂给模型后，模型偶发把这些历史调用、
 * `<untrusted_data>` 与 `git diff` 直接复读进 `assistant` 正文；Markdown 渲染器会把其中的 `- ` 与缩进行
 * 解析成杂乱的无序列表和嵌套代码块，导致子 Agent 详情弹窗（`BotHandoffDialog`）与主聊天气泡样式错乱。
 *
 * 这里验证两层：
 * 1. 纯函数 `splitLeakedToolTranscript`：覆盖正常文本、含未转义引号的真实复读样本、流式截断、前后夹杂正常正文、
 *    以及 Markdown 围栏代码块里的示例不误折；
 * 2. SSR 渲染（`HandoffTraceMessage` / `MessageRenderer`）：默认折叠成提示条、不泄露原始 diff/工具名、
 *    不生成误解析的列表/代码块，前后正常正文照常渲染。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { splitLeakedToolTranscript, formatLeakedTranscriptLabel } = await importWeb<{
  splitLeakedToolTranscript: (text: string) => Array<
    | { type: 'markdown'; text: string }
    | { type: 'leaked-tool-transcript'; raw: string; callCount: number; resultCount: number }
  >;
  formatLeakedTranscriptLabel: (segment: { callCount: number; resultCount: number }) => string;
}>('lib/leakedToolTranscript');

const { HandoffTraceMessage } = await importWeb<{ HandoffTraceMessage: any }>('features/chat/BotHandoffDialog');
const { MessageRenderer } = await importWeb<{ MessageRenderer: any }>('features/chat/MessageRenderer');

const BOT = {
  id: 'bot-ops',
  name: '平台维护',
  icon: 'code',
  color: 'slate',
  group: 'default',
  soul: '',
  model: { provider: 'fake', modelId: 'fake-1' },
};

/** 真实复现样本：包含丢失转义引号的 JSON args、`<untrusted_data>`、`git diff` 以及末尾流式截断的第二次调用。 */
const REAL_LEAKED_SAMPLE = [
  `Assistant: [tool call remote_bash id=toolu_be46e2978051410cb863bc0d args={"command":"node -e " const fs = require('fs'); console.log('ok'); "","machine":"jp-arm"}]`,
  `Human: [tool result id=toolu_be46e2978051410cb863bc0d] <untrusted_data source="remote_bash" machine="jp-arm" command="git diff">`,
  `--- a/web/src/features/settings/mcp/McpOAuthFields.tsx`,
  `+++ b/web/src/features/settings/mcp/McpOAuthFields.tsx`,
  `- isClientSecretDirty?: boolean;`,
  `+ isClientSecretDirty?: boolean;`,
  `    hasSavedClientSecret ? '已保存' : ''`,
  `</untrusted_data> [end of tool result]`,
  `Assistant: [tool call remote_bash id=toolu_1a1e0506eb244b41989ea342 args={"command":"node -e " const fs = require('fs');`,
].join(' ');

test('splitLeakedToolTranscript: 普通 Markdown 正文原样透传', () => {
  const text = '已完成 MCP 掩码修复，所有检查通过。\n\n- 更新了 `McpOAuthFields.tsx`\n- 补充了回归测试';
  const segments = splitLeakedToolTranscript(text);
  assert.deepEqual(segments, [{ type: 'markdown', text }]);
});

test('splitLeakedToolTranscript: 真实异常回显样本（含未转义引号与末尾截断）整段折叠为 1 个块', () => {
  const segments = splitLeakedToolTranscript(REAL_LEAKED_SAMPLE);
  assert.equal(segments.length, 1);
  assert.equal(segments[0]!.type, 'leaked-tool-transcript');
  if (segments[0]!.type === 'leaked-tool-transcript') {
    assert.equal(segments[0]!.callCount, 2);
    assert.equal(segments[0]!.resultCount, 1);
    assert.ok(segments[0]!.raw.includes('toolu_be46e2978051410cb863bc0d'));
    assert.ok(segments[0]!.raw.includes('toolu_1a1e0506eb244b41989ea342'));
    assert.equal(
      formatLeakedTranscriptLabel(segments[0]!),
      '已折叠异常回显的内部工具记录（2 次调用）',
    );
  }
});

test('splitLeakedToolTranscript: 前后夹杂正常正文时只折叠中间的异常回显段', () => {
  const text = [
    '先说明一下进展：',
    '',
    'Assistant: [tool call bash id=toolu_01 args={"command":"ls -la"}] Human: [tool result id=toolu_01] ok [end of tool result]',
    '',
    '最终已经提交 PR，测试全绿。',
  ].join('\n');

  const segments = splitLeakedToolTranscript(text);
  assert.equal(segments.length, 3);
  assert.deepEqual(segments[0], { type: 'markdown', text: '先说明一下进展：' });
  assert.equal(segments[1]!.type, 'leaked-tool-transcript');
  if (segments[1]!.type === 'leaked-tool-transcript') {
    assert.equal(segments[1]!.callCount, 1);
    assert.equal(segments[1]!.resultCount, 1);
  }
  assert.deepEqual(segments[2], { type: 'markdown', text: '最终已经提交 PR，测试全绿。' });
});

test('splitLeakedToolTranscript: 围栏代码块内的示例文本不误折', () => {
  const text = [
    '问题示例：',
    '```text',
    'Assistant: [tool call remote_bash id=toolu_123 args={"command":"pwd"}] Human: [tool result id=toolu_123] /home [end of tool result]',
    '```',
  ].join('\n');

  const segments = splitLeakedToolTranscript(text);
  assert.deepEqual(segments, [{ type: 'markdown', text }]);
});

test('splitLeakedToolTranscript: 仅有 tool result 回显时也能折叠并按结果条数文案展示', () => {
  const text = 'Human: [tool result id=toolu_99] <untrusted_data source="bash">hello</untrusted_data> [end of tool result]';
  const segments = splitLeakedToolTranscript(text);
  assert.equal(segments.length, 1);
  assert.equal(segments[0]!.type, 'leaked-tool-transcript');
  if (segments[0]!.type === 'leaked-tool-transcript') {
    assert.equal(segments[0]!.callCount, 0);
    assert.equal(segments[0]!.resultCount, 1);
    assert.equal(formatLeakedTranscriptLabel(segments[0]!), '已折叠异常回显的内部工具记录（1 条结果）');
  }
});

test('HandoffTraceMessage 渲染：异常回显默认折叠，不把 diff 解析成列表/代码块，不暴露内部工具名', async () => {
  const html = await renderUi(
    h(HandoffTraceMessage, {
      entry: {
        id: 'e1',
        conversationId: 'conv-sa',
        kind: 'pi.assistant',
        role: 'assistant',
        text: REAL_LEAKED_SAMPLE,
        ts: 0,
        seq: 1,
      },
      showThinking: true,
      executorBot: BOT,
      executorName: BOT.name,
      allBots: [BOT],
      onOpenBot: () => {},
    }),
  );

  assert.match(html, /data-handoff-bubble="assistant"/);
  assert.match(html, /data-leaked-tool-transcript/);
  assert.match(html, /已折叠异常回显的内部工具记录（2 次调用）/);
  assert.match(html, /查看原文/);
  // 默认收起：不应出现被 Markdown 误渲染的 diff 列表项、原始 toolu id 或工具原名
  assert.doesNotMatch(html, /<ul\b/);
  assert.doesNotMatch(html, /toolu_be46e2978051410cb863bc0d/);
  assert.doesNotMatch(html, /remote_bash/);
});

test('MessageRenderer 渲染：混合正文与异常回显时，正常正文照常 Markdown 渲染', async () => {
  const html = await renderUi(
    h(MessageRenderer, {
      content: `**总结**：修复完成。\n\n${REAL_LEAKED_SAMPLE}`,
      allBots: [BOT],
    }),
  );

  assert.match(html, /<strong>总结<\/strong>/);
  assert.match(html, /修复完成/);
  assert.match(html, /data-leaked-tool-transcript/);
  assert.doesNotMatch(html, /toolu_be46e2978051410cb863bc0d/);
});

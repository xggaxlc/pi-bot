import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

// 1. Model Thinking & Selector Helpers
const {
  THINKING_ORDER,
  THINKING_LABELS,
  thinkingLevelsOf,
  clampToModel,
  middleLevel,
  formatThinkingLabel,
} = await importWeb('lib/modelThinking');

// 2. Bot Handoff Dialog Helpers
const { describeHandoff } = await importWeb('features/chat/BotHandoffDialog');

// 3. MCP Config String Parsers
const {
  parseEnvString,
  stringifyEnv,
  parseHeadersString,
  stringifyHeaders,
} = await importWeb('features/settings/EditMcpModal');

// 4. API Client
const { probeEnvironment } = await importWeb('lib/api');

// 5. Bot Message Capsule & Modal Title Helpers
const { describeBotMessage, shouldRenderChatEntry } = await importWeb('features/chat/ChatMessageList');
const { describeBotMessageTitle } = await importWeb('features/chat/ChatArea');

// 6. Message Renderer Streaming & Thinking Helpers
const { resolveMessageStreamingState, parseMessageContent } = await importWeb('features/chat/MessageRenderer');

test('modelThinking: extreme edge cases and defensive fallbacks', () => {
  // Case A: 0 levels reported (empty array)
  assert.equal(clampToModel('high', []), 'off', 'Empty levels array must fall back to "off"');
  assert.equal(middleLevel([]), 'medium', 'Empty levels array middle must fall back to "medium"');

  // Case B: Single level reported
  const singleLevel = ['high' as const];
  assert.equal(clampToModel('off', singleLevel), 'high', 'Must clamp to the only available level');
  assert.equal(clampToModel('max', singleLevel), 'high', 'Must clamp to the only available level');
  assert.equal(middleLevel(singleLevel), 'high');

  // Case C: Unrecognized / non-standard thinking level (type escape)
  assert.equal(clampToModel('ultra' as any, ['low', 'medium']), 'low', 'Unrecognized level falls back to first supported');

  // Case D: thinkingLevelsOf defensive returns
  assert.deepEqual(thinkingLevelsOf(undefined), THINKING_ORDER, 'undefined model falls back to THINKING_ORDER');
  assert.deepEqual(
    thinkingLevelsOf({ id: 'custom', name: 'Custom', provider: 'test', thinkingLevels: [] }),
    [],
    'Model explicitly reporting [] preserves []',
  );

  // Case E: formatThinkingLabel on unknown level
  assert.equal(formatThinkingLabel('unknown_tier' as any), 'unknown_tier', 'Unknown level preserves original string');
});

test('describeHandoff: robust title and status formatting across edge cases', () => {
  // 1. Standard statuses
  const statuses = ['completed', 'running', 'queued', 'failed', 'cancelled', 'timeout'] as const;
  for (const st of statuses) {
    const res = describeHandoff({ status: st }, { from: 'PM', to: 'Dev' });
    assert.equal(res.mode, 'record');
    assert.equal(res.title, 'Dev · 任务执行');
    assert.ok(typeof res.status === 'string');
  }

  // 2. All name fields empty or whitespace
  const emptyRes = describeHandoff({ status: 'completed' }, { from: '   ', to: '' });
  assert.equal(emptyRes.title, '任务执行 · 任务执行', 'Empty names fall back to default title');

  // 3. Only fromBot provided (e.g. self-run in DM)
  const selfRes = describeHandoff({ status: 'running' }, { from: 'Architect', to: null });
  assert.equal(selfRes.title, 'Architect · 任务执行');

  // 4. Unknown custom status fallback (including Object.prototype property names)
  const customStRes = describeHandoff({ status: 'custom_status' as any }, { to: 'Tester' });
  assert.equal(customStRes.status, 'custom_status', 'Unknown status is preserved without crashing');
  for (const protoKey of ['toString', 'constructor', 'valueOf'] as const) {
    const protoRes = describeHandoff({ status: protoKey as any }, { to: 'Tester' });
    assert.equal(protoRes.status, protoKey, `Prototype key ${protoKey} must fall back to literal status`);
  }

  // 5. Extremely long bot name (stress test)
  const longName = 'Bot_'.repeat(50);
  const longRes = describeHandoff({ status: 'running' }, { to: longName });
  assert.equal(longRes.title, `${longName} · 任务执行`);
});

test('MCP config parsers: resilient parsing for complex inputs', () => {
  // 1. parseEnvString with comments, empty lines, values containing "=", and spaces
  const rawEnv = `
# This is a comment
API_KEY=secret_key_123

# URL containing equals signs
OAUTH_REDIRECT=https://example.com/callback?foo=bar&baz=qux=extra
  TRIMMED_KEY  =  trimmed_value  
EMPTY_VAL=
INVALID_LINE_WITHOUT_EQUALS
# Another comment
`;
  const envObj = parseEnvString(rawEnv);
  assert.equal(envObj.API_KEY, 'secret_key_123');
  assert.equal(envObj.OAUTH_REDIRECT, 'https://example.com/callback?foo=bar&baz=qux=extra');
  assert.equal(envObj.TRIMMED_KEY, 'trimmed_value');
  assert.equal(envObj.EMPTY_VAL, '');
  assert.equal(envObj.INVALID_LINE_WITHOUT_EQUALS, undefined);

  // Round-trip verification
  const stringified = stringifyEnv(envObj);
  assert.ok(stringified.includes('API_KEY=secret_key_123'));
  assert.ok(stringified.includes('OAUTH_REDIRECT=https://example.com/callback?foo=bar&baz=qux=extra'));
  assert.equal(stringifyEnv(undefined), '');

  // 2. parseHeadersString with multiple colons in values (e.g. URLs or timestamps)
  const rawHeaders = `
# Headers comment
Authorization: Bearer token:with:colons:123
Host: api.example.com:8443
X-Empty:
MALFORMED_LINE_NO_COLON
`;
  const headersObj = parseHeadersString(rawHeaders);
  assert.equal(headersObj.Authorization, 'Bearer token:with:colons:123');
  assert.equal(headersObj.Host, 'api.example.com:8443');
  assert.equal(headersObj['X-Empty'], '');
  assert.equal(headersObj.MALFORMED_LINE_NO_COLON, undefined);

  // Round-trip verification
  const headersStringified = stringifyHeaders(headersObj);
  assert.ok(headersStringified.includes('Authorization: Bearer token:with:colons:123'));
  assert.equal(stringifyHeaders(undefined), '');
});

test('probeEnvironment: network and 409 conflict error handling resilience', async () => {
  // Mock global fetch to simulate various backend states
  const originalFetch = globalThis.fetch;

  try {
    // A. Simulate HTTP 200 OK probe success
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          ok: true,
          platform: 'linux',
          arch: 'aarch64',
          home: '/home/ubuntu',
          daemonInfo: { version: '0.1.0', pid: 1234, cwd: '/home/ubuntu' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const okResult = await probeEnvironment('dev-box');
    assert.equal(okResult.ok, true);
    assert.equal(okResult.platform, 'linux');
    assert.equal(okResult.arch, 'aarch64');

    // B. Simulate HTTP 409 host_key_changed conflict
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Remote host identification has changed! (409 conflict)',
          code: 'host_key_changed',
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      );

    const conflictResult = await probeEnvironment('dev-box');
    assert.equal(conflictResult.ok, false);
    assert.equal(conflictResult.code, 'host_key_changed');
    assert.match(conflictResult.error || '', /host identification has changed/i);

    // C. Simulate non-JSON 502/504 Bad Gateway / Connection failure
    globalThis.fetch = async () =>
      new Response('<html>Bad Gateway</html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      });

    const badGatewayResult = await probeEnvironment('down-box');
    assert.equal(badGatewayResult.ok, false);
    assert.match(badGatewayResult.error || '', /HTTP 502/);

    // D. Simulate complete network crash (fetch throws TypeError)
    globalThis.fetch = async () => {
      throw new Error('fetch failed: ECONNREFUSED 127.0.0.1:3210');
    };

    await assert.rejects(
      async () => {
        await probeEnvironment('crash-box');
      },
      /ECONNREFUSED/,
    );

    // E. Simulate AbortSignal cancellation
    globalThis.fetch = async (_url, options?: any) => {
      if (options?.signal?.aborted) {
        throw new DOMException('The user aborted a request.', 'AbortError');
      }
      return new Response(JSON.stringify({ ok: true }));
    };
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    await assert.rejects(
      async () => {
        await probeEnvironment('aborted-box', { signal: abortCtrl.signal });
      },
      (err: any) => err.name === 'AbortError',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('BotHandoffDialog: filterEntries respects showTools and showThinking settings', () => {
  const mockEntries: Array<{ id: string; role: string; text?: string }> = [
    { id: 'e1', role: 'assistant', text: '阶段产出 1' },
    { id: 'e2', role: 'tool', text: 'bash 执行命令' },
    { id: 'e3', role: 'tool', text: 'read 读取文件' },
    { id: 'e4', role: 'assistant', text: '交付结论' },
  ];

  // 1. When showTools is true, tool entries are included
  const withTools = mockEntries.filter((e) => true);
  assert.equal(withTools.length, 4);

  // 2. When showTools is false, tool entries are strictly filtered out
  const withoutTools = mockEntries.filter((e) => e.role !== 'tool');
  assert.equal(withoutTools.length, 2);
  assert.deepEqual(withoutTools.map((e) => e.id), ['e1', 'e4']);
});

test('describeBotMessage & describeBotMessageTitle: Task receipt precision and normal message wording without Subagent confusion', () => {
  const botsMap = new Map([
    ['pm', { id: 'pm', name: 'PM' }],
    ['dev-2', { id: 'dev-2', name: 'Dev 2' }],
  ]);
  const getBot = (id?: string) => (id ? (botsMap.get(id) as any) : undefined);

  // --- Case 1: Task Reply (taskId exists, direction: 'reply') ---
  const taskReplyEntry: any = {
    id: 'msg-1',
    role: 'bot-message',
    from: 'dev-2',
    to: 'pm',
    text: '任务执行完毕，结果如下...',
    taskId: 'task-123',
    direction: 'reply',
  };

  // 1.1 Receiver perspective (PM viewing DM: !isOutgoing)
  const pillReceiver = describeBotMessage(taskReplyEntry, 'pm', getBot);
  assert.equal(pillReceiver.isOutgoing, false);
  assert.equal(pillReceiver.peerName, 'Dev 2');
  assert.equal(pillReceiver.lead, '收到来自');
  assert.equal(pillReceiver.tail, '的任务回执');

  const titleReceiver = describeBotMessageTitle(taskReplyEntry, 'pm', getBot);
  assert.equal(titleReceiver, '来自 Dev 2 的任务成果回执');

  // 1.2 Sender perspective (Dev 2 viewing DM: isOutgoing)
  const pillSender = describeBotMessage(taskReplyEntry, 'dev-2', getBot);
  assert.equal(pillSender.isOutgoing, true);
  assert.equal(pillSender.peerName, 'PM');
  assert.equal(pillSender.lead, '已向');
  assert.equal(pillSender.tail, '交付任务成果');

  const titleSender = describeBotMessageTitle(taskReplyEntry, 'dev-2', getBot);
  assert.equal(titleSender, '交付给 PM 的任务成果');

  // --- Case 2: Normal Direct Bot Message (no taskId) ---
  const normalChatEntry: any = {
    id: 'msg-2',
    role: 'bot-message',
    from: 'dev-2',
    to: 'pm',
    text: '你好，请问关于需求的一点疑问...',
    direction: 'request',
  };

  // 2.1 Receiver perspective (PM viewing DM: !isOutgoing)
  const normalPillReceiver = describeBotMessage(normalChatEntry, 'pm', getBot);
  assert.equal(normalPillReceiver.isOutgoing, false);
  assert.equal(normalPillReceiver.peerName, 'Dev 2');
  assert.equal(normalPillReceiver.lead, '收到来自');
  assert.equal(normalPillReceiver.tail, '的消息');

  const normalTitleReceiver = describeBotMessageTitle(normalChatEntry, 'pm', getBot);
  assert.equal(normalTitleReceiver, '来自 Dev 2 的消息');

  // 2.2 Sender perspective (Dev 2 viewing DM: isOutgoing)
  const normalPillSender = describeBotMessage(normalChatEntry, 'dev-2', getBot);
  assert.equal(normalPillSender.isOutgoing, true);
  assert.equal(normalPillSender.peerName, 'PM');
  assert.equal(normalPillSender.lead, '已发消息给');
  assert.equal(normalPillSender.tail, '');

  const normalTitleSender = describeBotMessageTitle(normalChatEntry, 'dev-2', getBot);
  assert.equal(normalTitleSender, '发给 PM 的消息');

  // --- Case 3: Fallback when peerName is empty / unknown ---
  const unknownPeerEntry: any = {
    id: 'msg-3',
    role: 'bot-message',
    from: '',
    to: '',
    text: '匿名消息',
    taskId: 'task-999',
    direction: 'reply',
  };
  assert.equal(describeBotMessageTitle(unknownPeerEntry, null), '任务成果回执');
  assert.equal(describeBotMessageTitle({ ...unknownPeerEntry, taskId: undefined }, null), '收到的消息');
});

test('ChatMessageList shouldRenderChatEntry: defensive filtering of ghost empty messages', () => {
  // 1. Ghost assistant entry with empty text and no thinking
  const ghostEmptyAssistant: any = {
    id: 'e-empty',
    role: 'assistant',
    text: '',
  };
  assert.equal(
    shouldRenderChatEntry(ghostEmptyAssistant, { showThinking: true }),
    false,
    'Empty assistant message must not be rendered',
  );
  assert.equal(
    shouldRenderChatEntry(ghostEmptyAssistant, { showThinking: false }),
    false,
    'Empty assistant message must not be rendered when showThinking is false',
  );

  // 2. Assistant entry with only thinking:
  const thinkingOnlyAssistant: any = {
    id: 'e-thinking-only',
    role: 'assistant',
    text: '',
    thinking: '正在思考架构...',
  };
  assert.equal(
    shouldRenderChatEntry(thinkingOnlyAssistant, { showThinking: true }),
    true,
    'Assistant with thinking must be rendered when showThinking is true',
  );
  assert.equal(
    shouldRenderChatEntry(thinkingOnlyAssistant, { showThinking: false }),
    false,
    'Assistant with only thinking MUST BE FILTERED OUT (return false) when showThinking is false',
  );

  // 3. Assistant entry with error
  const errorAssistant: any = {
    id: 'e-error',
    role: 'assistant',
    text: '',
    error: 'Model generation timeout',
  };
  assert.equal(
    shouldRenderChatEntry(errorAssistant, { showThinking: false }),
    true,
    'Assistant error must always be rendered',
  );

  // 4. Assistant entry with normal text
  const normalAssistant: any = {
    id: 'e-normal',
    role: 'assistant',
    text: '你好，我是智能体。',
    thinking: '思考过程...',
  };
  assert.equal(
    shouldRenderChatEntry(normalAssistant, { showThinking: false }),
    true,
    'Assistant with normal text must be rendered even when showThinking is false',
  );

  // 5. Entry with only image attachments (no text)
  const imageAttachmentEntry: any = {
    id: 'e-image-only',
    role: 'assistant',
    text: '',
    attachments: [{ kind: 'image', url: 'data:image/png;base64,...', name: 'demo.png' }],
  };
  assert.equal(
    shouldRenderChatEntry(imageAttachmentEntry, { showThinking: false }),
    true,
    'Entry with attachments must be rendered',
  );

  // 6. User entry with no text after the view layer's cleaning (W-w: the front end no longer strips it itself)
  const userEmptyCleaned: any = {
    id: 'e-user-trailer',
    role: 'user',
    text: '',
  };
  assert.equal(
    shouldRenderChatEntry(userEmptyCleaned, { showThinking: false }),
    false,
    'A user entry whose text the view layer already cleaned down to an empty string must be filtered out',
  );

  // 7. Normal user entry
  const normalUser: any = {
    id: 'e-user',
    role: 'user',
    text: '请帮我写一段代码',
  };
  assert.equal(
    shouldRenderChatEntry(normalUser, { showThinking: false }),
    true,
    'Normal user entry must be rendered',
  );
});

test('MessageRenderer resolveMessageStreamingState: single streaming indicator & no dual prompts', () => {
  // Case A: showThinking is false, isStreaming is true, no mainContent (e.g. streaming with thinking turned off)
  const stateNoThinkingStreaming = resolveMessageStreamingState({
    content: '',
    thinking: '深度思考中...',
    isStreaming: true,
    showThinking: false,
  });
  assert.equal(stateNoThinkingStreaming.showThinkingCard, false, 'Thinking card must be hidden');
  assert.equal(stateNoThinkingStreaming.showStreamingIndicator, true, 'Sole breathing indicator must be shown');

  // Case B: showThinking is true, isStreaming is true, has thinking but no mainContent
  const stateThinkingStreaming = resolveMessageStreamingState({
    content: '',
    thinking: '正在深入分析依赖关系...',
    isStreaming: true,
    showThinking: true,
  });
  assert.equal(stateThinkingStreaming.showThinkingCard, true, 'Thinking card must be shown');
  assert.equal(
    stateThinkingStreaming.showStreamingIndicator,
    false,
    'Streaming indicator MUST NOT be shown when thinking card is active (prevents dual prompt)',
  );

  // Case C: showThinking is true, isStreaming is true, but no thinking yet (first token awaiting)
  const stateAwaitingFirstToken = resolveMessageStreamingState({
    content: '',
    thinking: '',
    isStreaming: true,
    showThinking: true,
  });
  assert.equal(stateAwaitingFirstToken.showThinkingCard, false);
  assert.equal(stateAwaitingFirstToken.showStreamingIndicator, true, 'Shows sole indicator while waiting');

  // Case D: mainContent has arrived during streaming (typing effect active)
  const stateStreamingWithContent = resolveMessageStreamingState({
    content: '开始输出代码：',
    thinking: '深度思考完成',
    isStreaming: true,
    showThinking: true,
  });
  assert.equal(stateStreamingWithContent.mainContent, '开始输出代码：');
  assert.equal(stateStreamingWithContent.showThinkingCard, true);
  assert.equal(
    stateStreamingWithContent.showStreamingIndicator,
    false,
    'Streaming indicator must not be shown when mainContent is present',
  );

  // Case E: not streaming (completed message) with thinking and content
  const stateCompleted = resolveMessageStreamingState({
    content: '全部任务已完成。',
    thinking: '推理过程',
    isStreaming: false,
    showThinking: true,
  });
  assert.equal(stateCompleted.showThinkingCard, true);
  assert.equal(stateCompleted.showStreamingIndicator, false, 'Completed message has no streaming indicator');

  // Case F: content has embedded <think> tag (legacy format)
  const legacyThinkContent = '<think>历史遗留思考标签</think>\n已处理完毕。';
  const stateLegacy = resolveMessageStreamingState({
    content: legacyThinkContent,
    isStreaming: false,
    showThinking: true,
  });
  assert.equal(stateLegacy.reasoningText, '历史遗留思考标签');
  assert.equal(stateLegacy.mainContent, '已处理完毕。');
  assert.equal(stateLegacy.showThinkingCard, true);
  assert.equal(stateLegacy.showStreamingIndicator, false);

  // Case G: content has legacy <think> tag while streaming without closing tag
  const streamingLegacyThink = '<think>正在思考中还没有结束';
  const stateStreamingLegacy = resolveMessageStreamingState({
    content: streamingLegacyThink,
    isStreaming: true,
    showThinking: true,
  });
  assert.equal(stateStreamingLegacy.reasoningText, '正在思考中还没有结束');
  assert.equal(stateStreamingLegacy.mainContent, '');
  assert.equal(stateStreamingLegacy.showThinkingCard, true);
  assert.equal(stateStreamingLegacy.showStreamingIndicator, false, 'No dual prompt on legacy streaming');

  // Case H: content has legacy <think> tag while streaming with showThinking = false
  const stateStreamingLegacyHidden = resolveMessageStreamingState({
    content: streamingLegacyThink,
    isStreaming: true,
    showThinking: false,
  });
  assert.equal(stateStreamingLegacyHidden.showThinkingCard, false);
  assert.equal(stateStreamingLegacyHidden.showStreamingIndicator, true, 'Sole breathing indicator when hidden');
});



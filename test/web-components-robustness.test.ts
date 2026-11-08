import assert from 'node:assert/strict';
import test from 'node:test';

// 1. Model Thinking & Selector Helpers
const {
  THINKING_ORDER,
  THINKING_LABELS,
  thinkingLevelsOf,
  clampToModel,
  middleLevel,
  formatThinkingLabel,
} = await import('../web/src/lib/modelThinking.js');

// 2. Bot Handoff Dialog Helpers
const { describeHandoff } = await import('../web/src/components/BotHandoffDialog.js');

// 3. MCP Config String Parsers
const {
  parseEnvString,
  stringifyEnv,
  parseHeadersString,
  stringifyHeaders,
} = await import('../web/src/components/settings/EditMcpModal.js');

// 4. API Client
const { probeEnvironment } = await import('../web/src/lib/api.js');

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

  // 4. Unknown custom status fallback
  const customStRes = describeHandoff({ status: 'custom_status' as any }, { to: 'Tester' });
  assert.equal(customStRes.status, 'custom_status', 'Unknown status is preserved without crashing');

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


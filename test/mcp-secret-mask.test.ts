import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-mcp-secret-mask-'));
const dataDir = path.join(testDir, 'data');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { MCP_MASKED_SECRET, maskMcpConfigForDisplay, restoreMaskedMcpSecrets } = await import(
  '../src/domain/mcp-secrets.js'
);
type McpHttpServerConfig = import('../src/contracts/mcp.js').McpHttpServerConfig;
type McpStdioServerConfig = import('../src/contracts/mcp.js').McpStdioServerConfig;

const asStdio = (config: unknown): McpStdioServerConfig => config as McpStdioServerConfig;
const asHttp = (config: unknown): McpHttpServerConfig => config as McpHttpServerConfig;

test('P2: args 内的明文密钥在展示时被掩码，普通参数与占位符不受影响', () => {
  const masked = asStdio(
    maskMcpConfigForDisplay({
      command: 'npx',
      args: [
        '-y',
        '@scope/server',
        '--api-key=plain-api-key-value',
        '--token',
        'plain-token-value',
        '--port=8080',
        '--path=/tmp/workspace',
        '--secret-ref=${MY_SECRET}',
        '--log-level',
        'debug',
      ],
    }),
  );

  assert.deepEqual(masked.args, [
    '-y',
    '@scope/server',
    `--api-key=${MCP_MASKED_SECRET}`,
    '--token',
    MCP_MASKED_SECRET,
    '--port=8080',
    '--path=/tmp/workspace',
    '--secret-ref=${MY_SECRET}',
    '--log-level',
    'debug',
  ]);
});

test('P2: 提交带哨兵的 args 时按 flag 名还原旧值，对不上的哨兵被丢弃', () => {
  const existing: McpStdioServerConfig = {
    command: 'npx',
    args: ['--api-key', 'stored-api-key', '--token=stored-token'],
  };

  const restored = asStdio(
    restoreMaskedMcpSecrets(
      {
        command: 'npx',
        args: [
          '-y',
          'pkg',
          `--token=${MCP_MASKED_SECRET}`,
          '--api-key',
          MCP_MASKED_SECRET,
          `--renamed-flag=${MCP_MASKED_SECRET}`,
        ],
      },
      existing,
    ),
  );

  assert.deepEqual(restored.args, ['-y', 'pkg', '--token=stored-token', '--api-key', 'stored-api-key']);
  assert.equal(JSON.stringify(restored.args).includes(MCP_MASKED_SECRET), false);
});

test('P2: url query 内的明文密钥被掩码，${VAR} 逐字保留不被编码，普通参数不动', () => {
  const masked = asHttp(
    maskMcpConfigForDisplay({
      url: 'https://mcp.example.com/sse?api_key=plain-key-value&access_token=${MCP_TOKEN}&limit=10&path=%2Ftmp',
    }),
  );

  assert.equal(
    masked.url,
    'https://mcp.example.com/sse?api_key=' + MCP_MASKED_SECRET + '&access_token=${MCP_TOKEN}&limit=10&path=%2Ftmp',
  );
});

test('P2: 提交带哨兵的 url 时按 query key 还原旧值，对不上的参数被丢弃', () => {
  const restored = asHttp(
    restoreMaskedMcpSecrets(
      {
        url:
          'https://mcp.example.com/sse?api_key=' +
          MCP_MASKED_SECRET +
          '&access_token=' +
          MCP_MASKED_SECRET +
          '&limit=10#frag',
      },
      { url: 'https://mcp.example.com/sse?api_key=stored-key&access_token=stored-token' },
    ),
  );
  assert.equal(
    restored.url,
    'https://mcp.example.com/sse?api_key=stored-key&access_token=stored-token&limit=10#frag',
  );

  const dropped = asHttp(
    restoreMaskedMcpSecrets({ url: 'https://mcp.example.com/sse?api_key=' + MCP_MASKED_SECRET + '&limit=10' }),
  );
  assert.equal(dropped.url, 'https://mcp.example.com/sse?limit=10');
});

test('P2: 展示掩码与提交还原互为逆运算（stdio args / http url）', () => {
  const stdio: McpStdioServerConfig = { command: 'npx', args: ['--token=secret-token', '--port=8080'] };
  const maskedStdio = maskMcpConfigForDisplay(stdio);
  assert.notEqual(asStdio(maskedStdio).args?.[0], stdio.args?.[0]);
  assert.deepEqual(restoreMaskedMcpSecrets(maskedStdio, stdio), stdio);

  const http: McpHttpServerConfig = { url: 'https://h/mcp?api_key=secret-key&limit=5' };
  const maskedHttp = maskMcpConfigForDisplay(http);
  assert.notEqual(asHttp(maskedHttp).url, http.url);
  assert.deepEqual(restoreMaskedMcpSecrets(maskedHttp, http), http);
});

test('P3: 占位符 + 明文混合值按明文掩码，纯引用不掩码', () => {
  const cases: Array<[string, boolean]> = [
    ['Bearer ${TOKEN}', false],
    ['Bearer ${TOKEN}-plainfallback', true],
    ['${TOKEN}', false],
    ['${USER}:${PASS}', false],
    ['Basic ${USER}:plain-password', true],
    ['Token ${TOKEN}', false],
    ['Digest ${DIGEST}', false],
    ['Bearer raw-header-token', true],
  ];

  for (const [value, shouldMask] of cases) {
    const masked = asHttp(
      maskMcpConfigForDisplay({ url: 'https://h/mcp', headers: { Authorization: value } }),
    );
    assert.equal(
      masked.headers?.Authorization === MCP_MASKED_SECRET,
      shouldMask,
      `Authorization=${value} 期望${shouldMask ? '掩码' : '保持原样'}`,
    );
  }
});

test('P4: 提交空 clientSecret 删除已保存的 secret，提交哨兵则还原旧值', () => {
  const existing: McpHttpServerConfig = {
    url: 'https://h/mcp',
    oauth: { clientId: 'cid', clientSecret: 'stored-client-secret' },
  };

  const cleared = asHttp(
    restoreMaskedMcpSecrets({ url: 'https://h/mcp', oauth: { clientId: 'cid', clientSecret: '' } }, existing),
  );
  assert.equal(cleared.oauth !== undefined && 'clientSecret' in cleared.oauth, false);
  assert.equal(cleared.oauth?.clientId, 'cid');

  const untouchedSentinel = asHttp(
    restoreMaskedMcpSecrets(
      { url: 'https://h/mcp', oauth: { clientId: 'cid-2', clientSecret: MCP_MASKED_SECRET } },
      existing,
    ),
  );
  assert.equal(untouchedSentinel.oauth?.clientSecret, 'stored-client-secret');

  const clearedWithoutStoredSecret = asHttp(
    restoreMaskedMcpSecrets({ url: 'https://h/mcp', oauth: { clientId: 'cid', clientSecret: '' } }),
  );
  assert.equal(
    clearedWithoutStoredSecret.oauth !== undefined && 'clientSecret' in clearedWithoutStoredSecret.oauth,
    false,
  );
});

test('P9: 掩码哨兵不与合法字面值冲突', () => {
  assert.equal(MCP_MASKED_SECRET, '__MCP_MASKED_SECRET__');

  const masked = asHttp(
    maskMcpConfigForDisplay({ url: 'https://h/mcp', headers: { Authorization: 'raw-token-value' } }),
  );
  assert.equal(masked.headers?.Authorization, MCP_MASKED_SECRET);

  // 旧版哨兵字样（••••••••）现在是合法字面值：不得被悄悄替换成旧 secret
  const legacyBullets = asHttp(
    restoreMaskedMcpSecrets(
      { url: 'https://h/mcp', headers: { Authorization: '••••••••' } },
      { url: 'https://h/mcp', headers: { Authorization: 'stored-token' } },
    ),
  );
  assert.equal(legacyBullets.headers?.Authorization, '••••••••');
});

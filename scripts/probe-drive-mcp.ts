/**
 * Manual verification script against Google Drive's live stateless MCP endpoint.
 * Usage: npx tsx scripts/probe-drive-mcp.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-drive-probe-'));
process.env.PI_BOT_DATA = tmpData;
process.env.PI_BOT_NO_SERVE = '1';

const { McpClientManager } = await import('../src/runtime/mcp-manager/client.js');

const manager = new McpClientManager();
try {
  const client = await manager.connectServer('drive', {
    url: 'https://drivemcp.googleapis.com/mcp/v1',
    protocol: '2026-07-28',
  });
  const tools = await client.listTools();
  console.log(
    JSON.stringify(
      {
        ok: true,
        protocol: client.options.protocol,
        protocolVersion: client.protocolVersion,
        serverInfo: client.serverInfo,
        toolCount: tools.length,
        tools: tools.map((t) => t.name),
      },
      null,
      2,
    ),
  );
} finally {
  await manager.closeAll();
  fs.rmSync(tmpData, { recursive: true, force: true });
}

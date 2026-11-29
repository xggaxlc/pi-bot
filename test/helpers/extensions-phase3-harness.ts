import './hermetic-models.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-phase3-'));
process.env.PI_BOT_DATA = tmpRoot;

export const { EventBus } = await import('../../src/runtime/events.js');
export const { ExtensionHostService } = await import('../../src/runtime/extension-host.js');
export const { ExtensionAuthoringService } = await import('../../src/runtime/extension-authoring.js');
export const { registerExtensions } = await import('../../src/routes/extensions.js');
export const { writeGuard } = await import('../../src/routes/write-guard.js');
export const {
  validateExtensionManifest,
  extractSecretFieldNames,
  validateUiBlockLimits,
  MAX_IFRAME_HTML_BYTES,
} = await import('../../src/domain/extensions-manifest.js');

export function writeExtensionFixture(
  rootDir: string,
  extId: string,
  manifest: Record<string, unknown>,
  files?: Record<string, string>,
): string {
  const dir = path.join(rootDir, extId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  if (files) {
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
    }
  }
  return dir;
}

export const COMMAND_EXT_CODE = `
import http from 'node:http';

const port = Number(process.env.PI_BOT_EXT_PORT);
const extToken = process.env.PI_BOT_EXT_TOKEN;

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, nonce: process.env.PI_BOT_EXT_NONCE }));
    return;
  }
  if (req.headers.authorization !== 'Bearer ' + extToken) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }
  const body = await readJson(req);
  if (req.url === '/action') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      result: {
        kind: body.kind,
        commandName: body.commandName,
        actionId: body.actionId,
        customText: body.customText,
        botId: body.context?.botId,
        conversationId: body.context?.conversationId,
      },
    }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`;

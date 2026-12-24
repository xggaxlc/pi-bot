import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';

const host = process.env.PI_BOT_HOST_URL;
const headers = { authorization: `Bearer ${process.env.PI_BOT_HOST_TOKEN}`, 'content-type': 'application/json' };
const origin = path.join(process.env.PI_BOT_EXT_DIR, 'demo');

async function call(endpoint, payload) {
  const res = await fetch(`${host}/host/channels/${endpoint}`, {
    headers, ...(payload === undefined ? {} : { method: 'POST', body: JSON.stringify(payload) }),
    signal: AbortSignal.timeout(5_000),
  });
  return { status: res.status, body: await res.json() };
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' || req.url !== '/health' || req.headers.authorization !== `Bearer ${process.env.PI_BOT_EXT_TOKEN}`) {
    res.writeHead(404).end();
    return;
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ nonce: process.env.PI_BOT_EXT_NONCE }));
});

async function poll() {
  // This adapter trusts only files placed by the local operator in a private directory.
  // In a real adapter authenticate the upstream identity BEFORE normalizing and submitting events.
  for (const file of await fs.readdir(origin)) {
    if (!/^in-[A-Za-z0-9_-]+\.json$/.test(file)) continue;
    const input = path.join(origin, file);
    const stat = await fs.lstat(input);
    if (!stat.isFile() || stat.size > 20_000) continue;
    let event;
    try { event = JSON.parse(await fs.readFile(input, 'utf8')); } catch { continue; }
    const result = await call('inbound', event);
    if (result.status === 202 || result.status === 200) await fs.unlink(input);
    else if (result.status === 400 || result.status === 403) await fs.rename(input, path.join(origin, `rejected-${file}`));
  }

  const { body } = await call('outbox');
  for (const item of body.deliveries ?? []) {
    // Leave the final file named by deliveryId. Adapter restarts repeat the same delivery id.
    const target = path.join(origin, `out-${item.deliveryId}.json`);
    await fs.writeFile(`${target}.tmp`, JSON.stringify(item), { mode: 0o600 });
    await fs.rename(`${target}.tmp`, target);
    await call('ack', { deliveryId: item.deliveryId });
  }
}

let running = false;
await fs.mkdir(origin, { mode: 0o700, recursive: true });
server.listen(Number(process.env.PI_BOT_EXT_PORT), '127.0.0.1', () => {
  setInterval(async () => {
    if (running) return;
    running = true;
    try { await poll(); } catch { /* Retry; never log payloads or credentials. */ }
    finally { running = false; }
  }, 300);
});

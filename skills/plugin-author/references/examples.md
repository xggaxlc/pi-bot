# 扩展最小可运行骨架

纯声明式扩展示例（`runtime: "none"`）直接参考仓库内置 `extensions/perf-metrics/manifest.json`。

## Node 扩展子进程骨架（`/health` + `/tool/:name` + `/action` + `SecretRef`）

```js
import crypto from 'node:crypto';
import http from 'node:http';

const PORT = Number(process.env.PI_BOT_EXT_PORT);
const EXT_TOKEN = process.env.PI_BOT_EXT_TOKEN || '';
const EXT_NONCE = process.env.PI_BOT_EXT_NONCE || '';
const HOST_URL = (process.env.PI_BOT_HOST_URL || '').replace(/\/+$/, '');
const HOST_TOKEN = process.env.PI_BOT_HOST_TOKEN || '';

function tokenEquals(header, expected) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const a = Buffer.from(header.slice(7), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

async function hostApi(method, apiPath, body) {
  const res = await fetch(`${HOST_URL}${apiPath}`, {
    method,
    headers: {
      authorization: `Bearer ${HOST_TOKEN}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Host API ${res.status}`);
  return data;
}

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
  const send = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  if (!tokenEquals(req.headers.authorization, EXT_TOKEN)) {
    return send(401, { error: 'unauthorized' });
  }
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/health') {
    return send(200, { ok: true, nonce: EXT_NONCE });
  }
  try {
    const body = await readJson(req);
    if (req.method === 'POST' && url.pathname.startsWith('/tool/')) {
      const toolName = decodeURIComponent(url.pathname.slice('/tool/'.length));
      // 交互凭据卡片示例：{ type: 'form', id: 'sec_form', fields: [{ name: 'secret', label: '密钥', type: 'secret', required: true }] }
      return send(200, { text: `ok: ${toolName}` });
    }
    if (req.method === 'POST' && url.pathname === '/action') {
      // 凭据提交示例：const secretRef = body.values?.secret?.secretRef;
      // await hostApi('POST', '/host/secrets/save', { secretRef, keyName: 'MY_KEY', label: 'My Key' });
      return send(200, { ok: true, card: { status: 'resolved', resolvedText: '已完成' } });
    }
    return send(404, { error: 'not found' });
  } catch (err) {
    return send(500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
```

# 四类常见扩展范本

## 范本 1：纯声明式消息页脚（缓存命中 / 首字耗时 / 输出速度）

无需任何 JS，仅 `manifest.json`：

```json
{
  "id": "perf-metrics",
  "name": "响应性能指标",
  "version": "1.0.0",
  "description": "在助手消息底部展示缓存命中率、首字耗时与输出速度",
  "runtime": "none",
  "ui": {
    "messageFooter": {
      "items": [
        {
          "label": "缓存",
          "when": "telemetry.cacheHitRatio > 0",
          "template": "{{ pct(telemetry.cacheHitRatio) }}",
          "tone": "success"
        },
        {
          "label": "首字",
          "when": "telemetry.ttftMs > 0",
          "template": "{{ ms(telemetry.ttftMs) }}",
          "tone": "info"
        },
        {
          "when": "telemetry.tokensPerSecond > 0",
          "template": "{{ fixed(telemetry.tokensPerSecond, 1) }} tok/s",
          "tone": "neutral"
        }
      ]
    }
  }
}
```

## 范本 2：Node 扩展骨架（统一处理 `/health`、`/tool/:name`、`/action`）

```js
import http from 'node:http';

const PORT = Number(process.env.PI_BOT_EXT_PORT);
const EXT_TOKEN = process.env.PI_BOT_EXT_TOKEN || '';
const EXT_NONCE = process.env.PI_BOT_EXT_NONCE || '';
const HOST_URL = process.env.PI_BOT_HOST_URL || '';
const HOST_TOKEN = process.env.PI_BOT_HOST_TOKEN || '';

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
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (req.headers.authorization !== `Bearer ${EXT_TOKEN}`) {
    return send(401, { error: 'unauthorized' });
  }
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/health') {
    // 必须回显 PI_BOT_EXT_NONCE：平台用它在启动时确认监听这个端口的确实是自己的子进程。
    return send(200, { ok: true, nonce: EXT_NONCE });
  }
  try {
    const body = await readJson(req);
    if (req.method === 'POST' && url.pathname.startsWith('/tool/')) {
      const toolName = decodeURIComponent(url.pathname.slice('/tool/'.length));
      return send(200, { text: `ok: ${toolName}` });
    }
    if (req.method === 'POST' && url.pathname === '/action') {
      return send(200, { ok: true });
    }
    return send(404, { error: 'not found' });
  } catch (err) {
    return send(500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
```

## 范本 3：交互选项卡 + 待办面板 + 凭据采集核心片段

- **交互选项卡**：工具调用 `POST /host/cards` 发送 `choice` 块（`closeOnUserMessage: true`）；用户点选后 `/action` 收到 `selectedIds`，调用 `POST /host/reply` 把结果回投给对话，并返回 `{ ok: true, card: { status: 'resolved', resolvedText: '...' } }`。
- **待办面板 + 尾部提醒**：工具把 `{ blocks: [progress, checklist] }` 写入 `POST /host/state`（`scopeType: 'conversation'`, `scopeId: conversationId`, `key: 'todos'`），并同步 `POST /host/reminder` 写一句当前进度（全部完成时 `text: null` 清空）；用户在右侧面板勾选时 `/action`（`kind: 'panel'`）更新同一份状态与提醒。
- **安全凭据输入卡**：工具发送含 `{ name: 'secret', label: '密钥', type: 'secret', required: true }` 的 `form` 卡片；用户提交后 `/action` 从 `values.secret.secretRef` 取出一次性句柄，调用 `POST /host/secrets/save`（`{ secretRef, keyName, label }`）写入智能体凭据库，再回投「凭据 `keyName` 已保存（不含明文）」即可。

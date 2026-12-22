import readline from 'node:readline';

const baseUrl = (process.env.PI_BOT_ACP_MCP_URL || '').replace(/\/+$/, '');
const token = process.env.PI_BOT_ACP_MCP_TOKEN || '';
const shutdownController = new AbortController();

function writeMessage(payload) {
  if (process.stdout.destroyed) return;
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function sendResult(id, result) {
  if (id === undefined) return;
  writeMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  if (id === undefined) return;
  writeMessage({ jsonrpc: '2.0', id, error: { code, message } });
}

async function callBridge(endpoint, body) {
  if (!baseUrl || !token) {
    throw new Error('MCP bridge environment not configured');
  }
  const res = await fetch(`${baseUrl}${endpoint}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body ?? {}),
    signal: shutdownController.signal,
  });
  const text = await res.text();
  let parsed = {};
  if (text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text };
    }
  }
  if (!res.ok) {
    const errMsg = typeof parsed?.error === 'string' ? parsed.error : `Bridge HTTP ${res.status}`;
    throw new Error(errMsg);
  }
  return parsed;
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});



async function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  const id = msg.id;
  const method = msg.method;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  // Ignore notifications (including `notifications/initialized`).
  if (id === undefined) {
    return;
  }

  try {
    if (method === 'initialize') {
      sendResult(id, {
        protocolVersion:
          typeof params.protocolVersion === 'string' && params.protocolVersion
            ? params.protocolVersion
            : '2025-11-25',
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: 'pibot-platform',
          version: '1.0.0',
        },
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      const data = await callBridge('/tools/list', {});
      sendResult(id, { tools: Array.isArray(data.tools) ? data.tools : [] });
      return;
    }

    if (method === 'tools/call') {
      const name = typeof params.name === 'string' ? params.name : '';
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const data = await callBridge('/tools/call', { name, arguments: args });
      const content =
        Array.isArray(data.content) && data.content.length > 0
          ? data.content
          : [{ type: 'text', text: typeof data.text === 'string' ? data.text : JSON.stringify(data) }];
      sendResult(id, {
        content,
        isError: Boolean(data.isError),
      });
      return;
    }

    // Must reply immediately with -32601 to unknown methods (e.g. `server/discover` sent by antigravity-client).
    sendError(id, -32601, `Method not found: ${String(method)}`);
  } catch (error) {
    sendError(id, -32000, error instanceof Error ? error.message : String(error));
  }
}

// Dispatch concurrently by JSON-RPC id so a slow remote_bash call does not stall lightweight calls.
rl.on('line', (line) => {
  void handleLine(line);
});

rl.once('close', () => {
  shutdownController.abort();
});

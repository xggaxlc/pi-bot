import http from 'node:http';

const port = Number(process.env.PI_BOT_EXT_PORT || 0);
const extToken = process.env.PI_BOT_EXT_TOKEN || '';
const hostUrl = process.env.PI_BOT_HOST_URL || '';
const hostToken = process.env.PI_BOT_HOST_TOKEN || '';

async function hostCall(method, urlPath, body) {
  const res = await fetch(`${hostUrl}${urlPath}`, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${hostToken}`,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const raw = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(raw),
  });
  res.end(raw);
}

const VALID_STATUSES = new Set(['pending', 'in_progress', 'completed', 'blocked']);

function normalizeTodoItems(rawItems) {
  if (!Array.isArray(rawItems)) return [];
  const out = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const item = rawItems[i];
    if (!item || typeof item !== 'object') continue;
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (!text) continue;
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `todo-${i + 1}`;
    const status = VALID_STATUSES.has(item.status) ? item.status : 'pending';
    out.push({ id, text, status });
  }
  return out;
}

function buildTodoBlocks(items) {
  if (items.length === 0) {
    return [{ type: 'callout', tone: 'info', content: '当前会话待办已清空。' }];
  }
  const doneCount = items.filter((item) => item.status === 'completed').length;
  const blocks = [
    {
      type: 'progress',
      label: '完成进度',
      value: doneCount,
      max: items.length,
      detail: `${doneCount}/${items.length}`,
      tone: doneCount === items.length ? 'success' : 'info',
    },
    {
      type: 'checklist',
      items: items.map((item) => ({
        id: item.id,
        text: item.text,
        status: item.status,
        actionId: 'toggle_todo',
      })),
    },
  ];
  if (doneCount > 0) {
    blocks.push({
      type: 'actions',
      items: [{ id: 'clear_completed', label: '清理已完成', variant: 'ghost' }],
    });
  }
  return blocks;
}

async function saveTodosAndReminder(conversationId, items, config) {
  const blocks = buildTodoBlocks(items);
  await hostCall('POST', '/host/state', {
    scopeType: 'conversation',
    scopeId: conversationId,
    key: 'todos',
    value: { items, blocks },
  });

  const shouldRemind = config?.injectTodoReminder !== false;
  const openItems = items.filter((item) => item.status !== 'completed');
  const reminderText =
    shouldRemind && openItems.length > 0
      ? `未完成待办（${openItems.length} 项）：${openItems
          .slice(0, 8)
          .map((item) => `[${item.status}] ${item.text}`)
          .join('；')}`
      : null;

  await hostCall('POST', '/host/reminder', {
    conversationId,
    text: reminderText,
  });

  return { items, blocks, openCount: openItems.length };
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.url === '/health') {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.headers.authorization !== `Bearer ${extToken}`) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const body = await readJson(req);

    // Tool 1: ask_choice -> send choice card
    if (url.pathname === '/tool/ask_choice') {
      const { args = {}, context = {} } = body;
      const rawOptions = Array.isArray(args.options) ? args.options : [];
      const options = rawOptions
        .filter((o) => o && typeof o.id === 'string' && typeof o.label === 'string')
        .map((o) => ({
          id: o.id,
          label: o.label,
          ...(typeof o.description === 'string' && o.description ? { description: o.description } : {}),
        }));
      if (options.length === 0) {
        sendJson(res, 200, { text: '至少需要提供一个有效选项（含 id 与 label）', isError: true });
        return;
      }
      const cardRes = await hostCall('POST', '/host/cards', {
        conversationId: context.conversationId,
        title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '请选择方案',
        closeOnUserMessage: true,
        blocks: [
          {
            type: 'choice',
            id: 'choice_pick',
            prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
            multiSelect: Boolean(args.multiSelect),
            allowCustom: args.allowCustom !== false,
            customPlaceholder: '或输入其他想法…',
            options,
          },
        ],
      });
      if (!cardRes.ok) {
        sendJson(res, 200, {
          text: `创建选择卡片失败：${cardRes.data?.error || cardRes.status}`,
          isError: true,
        });
        return;
      }
      const cardId = cardRes.data.card?.cardId;
      sendJson(res, 200, {
        text: `已发送交互选择卡（cardId: ${cardId}），等待用户点击选项或直接回复文字。`,
        details: { cardId },
      });
      return;
    }

    // Tool 2: todo_update -> update inspector panel state + tail reminder
    if (url.pathname === '/tool/todo_update') {
      const { args = {}, context = {}, config } = body;
      const effectiveConfig = context.config ?? config ?? {};
      const items = normalizeTodoItems(args.items);
      const saved = await saveTodosAndReminder(context.conversationId, items, effectiveConfig);
      sendJson(res, 200, {
        text: `已更新会话待办，共 ${saved.items.length} 项，剩余未完成 ${saved.openCount} 项。`,
        details: { total: saved.items.length, openCount: saved.openCount },
      });
      return;
    }

    // Tool 3: request_credential -> send masked secret form card
    if (url.pathname === '/tool/request_credential') {
      const { args = {}, context = {} } = body;
      const suggestedKey =
        typeof args.keyName === 'string' && args.keyName.trim() ? args.keyName.trim() : '';
      const blocks = [];
      if (typeof args.description === 'string' && args.description.trim()) {
        blocks.push({
          type: 'callout',
          tone: 'info',
          content: args.description.trim(),
        });
      }
      blocks.push({
        type: 'form',
        id: 'credential_form',
        submitLabel: '安全保存到密钥库',
        cancelLabel: '取消',
        fields: [
          {
            name: 'key_name',
            label: '密钥变量名',
            type: 'text',
            required: true,
            defaultValue: suggestedKey,
            placeholder: '例如 GITHUB_TOKEN',
          },
          {
            name: 'label',
            label: '备注说明（可选）',
            type: 'text',
            defaultValue: typeof args.label === 'string' ? args.label : '',
            placeholder: '便于日后识别用途',
          },
          {
            name: 'secret_value',
            label: '密钥 / 密码内容',
            type: 'secret',
            required: true,
            secretKeyHint: suggestedKey || undefined,
            placeholder: '输入内容将脱敏处理，扩展与模型均不可见明文',
          },
        ],
      });

      const cardRes = await hostCall('POST', '/host/cards', {
        conversationId: context.conversationId,
        title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '安全录入凭据',
        closeOnUserMessage: false,
        blocks,
      });
      if (!cardRes.ok) {
        sendJson(res, 200, {
          text: `创建凭据卡片失败：${cardRes.data?.error || cardRes.status}`,
          isError: true,
        });
        return;
      }
      const cardId = cardRes.data.card?.cardId;
      sendJson(res, 200, {
        text: `已发送脱敏凭据表单卡片（cardId: ${cardId}），等待用户填写并提交。`,
        details: { cardId },
      });
      return;
    }

    // Card & Panel actions
    if (url.pathname === '/action') {
      const { kind, cardId, actionId, values = {}, selectedIds = [], customText, context = {}, config } = body;
      const effectiveConfig = context.config ?? config ?? {};

      // 1) Choice card submitted
      if (kind === 'card' && actionId === 'choice_pick') {
        const picked = Array.isArray(selectedIds) ? selectedIds.filter((s) => typeof s === 'string' && s) : [];
        const custom = typeof customText === 'string' ? customText.trim() : '';
        if (picked.length === 0 && !custom) {
          sendJson(res, 400, { ok: false, error: '请先选择一个选项或填写自定义内容' });
          return;
        }
        const summaryParts = [];
        if (picked.length > 0) summaryParts.push(picked.join('、'));
        if (custom) summaryParts.push(`自定义：${custom}`);
        const summary = summaryParts.join('；');

        await hostCall('POST', `/host/cards/${encodeURIComponent(cardId)}/update`, {
          status: 'resolved',
          resolvedText: `已选择：${summary}`,
        });
        await hostCall('POST', '/host/reply', {
          conversationId: context.conversationId,
          text: `用户在交互选择卡中选择了：${summary}`,
        });
        sendJson(res, 200, { ok: true, summary });
        return;
      }

      // 2) Credential form submitted (receives opaque secretRef, never plaintext)
      if (kind === 'card' && actionId === 'credential_form') {
        if (values?.cancelled) {
          await hostCall('POST', `/host/cards/${encodeURIComponent(cardId)}/update`, {
            status: 'closed',
            closedReason: '用户已取消录入凭据',
          });
          sendJson(res, 200, { ok: true, cancelled: true });
          return;
        }
        const keyName = typeof values.key_name === 'string' ? values.key_name.trim() : '';
        const label = typeof values.label === 'string' ? values.label.trim() : '';
        const rawSecret = values.secret_value;
        const secretRef =
          typeof rawSecret === 'string'
            ? rawSecret.trim()
            : rawSecret && typeof rawSecret === 'object' && typeof rawSecret.secretRef === 'string'
              ? rawSecret.secretRef.trim()
              : '';
        if (!keyName || !secretRef) {
          sendJson(res, 400, { ok: false, error: '密钥变量名和密钥内容均为必填项' });
          return;
        }
        const saveRes = await hostCall('POST', '/host/secrets/save', {
          secretRef,
          keyName,
          ...(label ? { label } : {}),
        });
        if (!saveRes.ok) {
          sendJson(res, saveRes.status || 400, {
            ok: false,
            error: saveRes.data?.error || '写入密钥库失败',
          });
          return;
        }
        await hostCall('POST', `/host/cards/${encodeURIComponent(cardId)}/update`, {
          status: 'resolved',
          resolvedText: `已安全保存密钥 ${keyName} 至当前智能体密钥库`,
        });
        await hostCall('POST', '/host/reply', {
          conversationId: context.conversationId,
          text: `用户已通过安全凭据卡完成密钥 ${keyName} 的配置（已写入密钥库，可在后续工具或环境中按变量名引用）。`,
        });
        sendJson(res, 200, { ok: true, keyName });
        return;
      }

      // 3) Panel checklist toggle / clear_completed
      if (kind === 'panel' && (actionId === 'toggle_todo' || actionId === 'clear_completed')) {
        const params = new URLSearchParams({
          scopeType: 'conversation',
          scopeId: context.conversationId,
          key: 'todos',
        });
        const stateRes = await hostCall('GET', `/host/state?${params.toString()}`);
        const existingItems = normalizeTodoItems(stateRes.data?.value?.items);
        let nextItems = existingItems;
        if (actionId === 'toggle_todo') {
          const targetId = typeof values.itemId === 'string' ? values.itemId : '';
          nextItems = existingItems.map((item) => {
            if (item.id !== targetId) return item;
            return { ...item, status: item.status === 'completed' ? 'pending' : 'completed' };
          });
        } else if (actionId === 'clear_completed') {
          nextItems = existingItems.filter((item) => item.status !== 'completed');
        }
        const saved = await saveTodosAndReminder(context.conversationId, nextItems, effectiveConfig);
        sendJson(res, 200, { ok: true, result: { items: saved.items, openCount: saved.openCount } });
        return;
      }

      sendJson(res, 400, { ok: false, error: `未知交互动作：${kind}/${actionId}` });
      return;
    }

    sendJson(res, 404, { error: `未知路径：${url.pathname}` });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(port, '127.0.0.1');

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

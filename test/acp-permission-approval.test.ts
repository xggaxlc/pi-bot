import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-perm-approval-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { saveSecurityPolicy } = await import('../src/domain/security.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

await platform.ready;

after(async () => {
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
  await closeAllAcpClients();
  await platform.stop();
  fs.rmSync(testDir, { recursive: true, force: true });
});

async function apiJson(
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const res = await app.request(`http://localhost${urlPath}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  label: string,
  timeoutMs = 15_000,
): Promise<Exclude<T, false | null | undefined>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val as Exclude<T, false | null | undefined>;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitFor timed out: ${label}`);
}

async function setupAgent(id: string, permissionMode: string): Promise<void> {
  const res = await apiJson('PUT', `/api/acp/${encodeURIComponent(id)}`, {
    name: `Agent ${id}`,
    description: 'Fake ACP Agent for approval popup tests',
    command: process.execPath,
    args: [fixturePath],
    cwd: workspaceDir,
    permissionMode,
  });
  assert.equal(res.status, 200);
}

async function waitForPendingApproval(conversationId: string): Promise<any> {
  return await waitFor(async () => {
    const res = await apiJson('GET', '/api/approvals?status=pending');
    if (res.status !== 200 || !Array.isArray(res.data)) return false;
    return res.data.find((item: any) => item.conversationId === conversationId) ?? false;
  }, `pending approval for ${conversationId}`);
}

async function waitForTurnReply(conversationId: string, markerText: string): Promise<any> {
  return await waitFor(async () => {
    const res = await apiJson('GET', `/api/threads/${encodeURIComponent(conversationId)}`);
    if (res.status !== 200 || !res.data) return false;
    if (res.data.live?.running) return false;
    const entries: any[] = res.data.entries ?? [];
    const match = entries.find((e) => e.role === 'assistant' && String(e.text ?? '').includes(markerText));
    return match ? res.data : false;
  }, `assistant reply matching "${markerText}"`);
}

test('ACP follow_policy: 弹出审批卡并支持允许 / 拒绝 / 始终允许，且不注入多余 approval-resume', async () => {
  await setupAgent('acp-perm-follow', 'follow_policy');
  const botRes = await apiJson('POST', '/api/bots', {
    name: 'ACP Approval Bot',
    acpAgentId: 'acp-perm-follow',
  });
  assert.equal(botRes.status, 200);
  const botId: string = botRes.data.id;

  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });

  // 1. Trigger dangerous bash -> pending card -> decide allow
  const send1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'run #1 ASK_PERMISSION_BASH',
  });
  assert.equal(send1.status, 200);
  const cid: string = send1.data.conversationId;

  const pending1 = await waitForPendingApproval(cid);
  assert.equal(pending1.botId, botId);
  assert.equal(pending1.capability, 'shell.dangerous');
  assert.equal(pending1.tool, 'bash');

  const decide1 = await apiJson('POST', `/api/approvals/${encodeURIComponent(pending1.id)}/decide`, {
    decision: 'allow',
  });
  assert.equal(decide1.status, 200);

  const thread1 = await waitForTurnReply(cid, 'run #1 ASK_PERMISSION_BASH');
  const reply1 = thread1.entries.find(
    (e: any) => e.role === 'assistant' && String(e.text).includes('run #1 ASK_PERMISSION_BASH'),
  );
  assert.ok(reply1?.text.includes('perm=allow-1'), `expected perm=allow-1, got: ${reply1?.text}`);
  assert.equal(
    thread1.entries.some((e: any) => String(e.kind ?? '').includes('approval-resume')),
    false,
    'ACP 进程内等待完成后不得再向会话注入 Pi LLM 的 approval-resume 恢复消息',
  );

  // 2. Trigger again -> decide deny
  const send2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'run #2 ASK_PERMISSION_BASH',
  });
  assert.equal(send2.status, 200);
  const pending2 = await waitForPendingApproval(cid);
  const decide2 = await apiJson('POST', `/api/approvals/${encodeURIComponent(pending2.id)}/decide`, {
    decision: 'deny',
  });
  assert.equal(decide2.status, 200);

  const thread2 = await waitForTurnReply(cid, 'run #2 ASK_PERMISSION_BASH');
  const reply2 = thread2.entries.find(
    (e: any) => e.role === 'assistant' && String(e.text).includes('run #2 ASK_PERMISSION_BASH'),
  );
  assert.ok(reply2?.text.includes('perm=reject-1'), `expected perm=reject-1, got: ${reply2?.text}`);

  // 3. Decide always -> selects allow-always-1, persists bot rule, next call skips popup
  const send3 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'run #3 ASK_PERMISSION_BASH',
  });
  assert.equal(send3.status, 200);
  const pending3 = await waitForPendingApproval(cid);
  const decide3 = await apiJson('POST', `/api/approvals/${encodeURIComponent(pending3.id)}/decide`, {
    decision: 'always',
  });
  assert.equal(decide3.status, 200);

  const thread3 = await waitForTurnReply(cid, 'run #3 ASK_PERMISSION_BASH');
  const reply3 = thread3.entries.find(
    (e: any) => e.role === 'assistant' && String(e.text).includes('run #3 ASK_PERMISSION_BASH'),
  );
  assert.ok(reply3?.text.includes('perm=allow-always-1'), `expected perm=allow-always-1, got: ${reply3?.text}`);
  assert.equal(platform.store.getBot(botId)?.security?.rules?.['shell.dangerous'], 'allow');

  // Repeat without popup
  const send4 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'run #4 ASK_PERMISSION_BASH',
  });
  assert.equal(send4.status, 200);
  const thread4 = await waitForTurnReply(cid, 'run #4 ASK_PERMISSION_BASH');
  const reply4 = thread4.entries.find(
    (e: any) => e.role === 'assistant' && String(e.text).includes('run #4 ASK_PERMISSION_BASH'),
  );
  assert.ok(reply4?.text.includes('perm=allow-1'));

  const remainingPending = await apiJson('GET', '/api/approvals?status=pending');
  assert.equal(remainingPending.data.some((item: any) => item.conversationId === cid), false);
});

test('ACP 全局 open 下单 Bot 收紧、ask 强制弹窗、secrets/ 硬拦截与 abort 释放挂起审批', async () => {
  await setupAgent('acp-perm-modes', 'follow_policy');
  const botRes = await apiJson('POST', '/api/bots', {
    name: 'ACP Mode Matrix Bot',
    acpAgentId: 'acp-perm-modes',
  });
  assert.equal(botRes.status, 200);
  const botId: string = botRes.data.id;

  // 1. Global open + tightened strict bot -> fetch asks for network approval
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  const tightenRes = await apiJson('PATCH', `/api/bots/${encodeURIComponent(botId)}`, {
    security: { preset: 'strict' },
  });
  assert.equal(tightenRes.status, 200);

  const sendStrict = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'strict #1 ASK_PERMISSION_FETCH',
  });
  assert.equal(sendStrict.status, 200);
  const cid: string = sendStrict.data.conversationId;

  const pendingStrict = await waitForPendingApproval(cid);
  assert.equal(pendingStrict.capability, 'network');
  await apiJson('POST', `/api/approvals/${encodeURIComponent(pendingStrict.id)}/decide`, { decision: 'allow' });
  const threadStrict = await waitForTurnReply(cid, 'strict #1 ASK_PERMISSION_FETCH');
  assert.ok(
    threadStrict.entries.some(
      (e: any) => e.role === 'assistant' && String(e.text).includes('strict #1 ASK_PERMISSION_FETCH') && String(e.text).includes('perm=allow-1'),
    ),
  );

  // 2. Hard secrets/ guard rejects immediately even under global open + unconfigured bot
  const clearBotSec = await apiJson('PATCH', `/api/bots/${encodeURIComponent(botId)}`, { security: null });
  assert.equal(clearBotSec.status, 200);

  const secretPath = path.join(PATHS.secrets, 'vault.json');
  const sendSecret = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: `secret ASK_PERMISSION_SECRETS:${secretPath}`,
  });
  assert.equal(sendSecret.status, 200);
  const threadSecret = await waitForTurnReply(cid, 'secret ASK_PERMISSION_SECRETS:');
  const secretReply = threadSecret.entries.find(
    (e: any) => e.role === 'assistant' && String(e.text).includes('secret ASK_PERMISSION_SECRETS:'),
  );
  assert.ok(secretReply?.text.includes('perm=reject-1'), `expected perm=reject-1, got: ${secretReply?.text}`);

  // 3. permissionMode: 'ask' under global open still prompts, and abort releases pending approval
  await setupAgent('acp-perm-modes', 'ask');

  const sendAsk = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'ask-mode #1 ASK_PERMISSION_WRITE',
  });
  assert.equal(sendAsk.status, 200);
  const pendingAsk = await waitForPendingApproval(cid);
  assert.equal(pendingAsk.tool, 'edit');
  await apiJson('POST', `/api/approvals/${encodeURIComponent(pendingAsk.id)}/decide`, { decision: 'allow' });
  const threadAsk = await waitForTurnReply(cid, 'ask-mode #1 ASK_PERMISSION_WRITE');
  assert.ok(
    threadAsk.entries.some(
      (e: any) => e.role === 'assistant' && String(e.text).includes('ask-mode #1 ASK_PERMISSION_WRITE') && String(e.text).includes('perm=allow-1'),
    ),
  );

  // 4. Aborting while approval popup is pending releases the approval card cleanly
  const sendAbort = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'abort-pending ASK_PERMISSION_WRITE',
  });
  assert.equal(sendAbort.status, 200);
  await waitForPendingApproval(cid);
  const abortRes = await apiJson('POST', `/api/threads/${encodeURIComponent(cid)}/abort`, {});
  assert.equal(abortRes.status, 200);

  await waitFor(async () => {
    const threadRes = await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`);
    if (threadRes.data?.live?.running) return false;
    const approvalsRes = await apiJson('GET', '/api/approvals?status=pending');
    return !approvalsRes.data?.some((a: any) => a.conversationId === cid);
  }, 'turn stop and pending approval release after abort');
});

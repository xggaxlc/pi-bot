import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { h, importWeb, renderUi } from './helpers/web.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-load-timeout-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { AcpClientError, AcpClientManager } = await import('../src/runtime/acp-manager.js');
const { DEFAULT_IDLE_TTL_MS, DEFAULT_MAX_WARM_SESSIONS } = await import(
  '../src/runtime/acp/process-pool.js'
);
const { AcpStreamProjector } = await import('../src/runtime/acp/stream-projector.js');
const {
  SESSION_CREATE_TIMEOUT_MS,
  SESSION_LOAD_SLOW_HINT_MS,
  SESSION_LOAD_SLOW_MESSAGE,
  SESSION_LOAD_TIMEOUT_MS,
} = await import('../src/runtime/acp/manager/shared.js');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

const SLOW_HINT_TEXT = '正在恢复会话，记录较大时可能需要一两分钟';

after(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

async function waitForFile(filePath: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8').trim();
      if (content) return content;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

async function waitForPidExit(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 25));
    } catch {
      return true;
    }
  }
  return false;
}

test('default warm pool constants and separate session timeout constants', () => {
  assert.equal(DEFAULT_IDLE_TTL_MS, 60 * 60_000);
  assert.equal(DEFAULT_MAX_WARM_SESSIONS, 12);
  assert.equal(SESSION_CREATE_TIMEOUT_MS, 45_000);
  assert.equal(SESSION_LOAD_TIMEOUT_MS, 180_000);
  assert.equal(SESSION_LOAD_SLOW_HINT_MS, 8_000);
  assert.equal(SESSION_LOAD_SLOW_MESSAGE, SLOW_HINT_TEXT);
});

test('session/load slower than sessionCreateTimeoutMs succeeds within sessionLoadTimeoutMs', async () => {
  const cfgPath = path.join(testDir, 'acp-load-succeeds.json');
  const manager = new AcpClientManager({
    probeTimeoutMs: 5000,
    sessionCreateTimeoutMs: 150,
    sessionLoadTimeoutMs: 1500,
  });
  manager.upsertAgent(
    'slow-load',
    {
      name: 'SlowLoad',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
      env: { FAKE_ACP_SLOW_SESSION_LOAD_MS: '400' },
    },
    cfgPath,
  );
  try {
    const first = await manager.runPrompt({
      agentId: 'slow-load',
      prompt: 'first',
      cwd: workspaceDir,
      customPath: cfgPath,
    });
    await manager.evictSession('slow-load', first.sessionId);

    const reloaded = await manager.runPrompt({
      agentId: 'slow-load',
      prompt: 'after reload',
      cwd: workspaceDir,
      sessionId: first.sessionId,
      customPath: cfgPath,
    });
    assert.equal(reloaded.sessionId, first.sessionId);
    assert.ok(reloaded.text.includes('turn=1'), reloaded.text);
  } finally {
    await manager.closeAll();
  }
});

test('session/new keeps its own timeout and copy; session/load timeout uses factual copy without reauth', async () => {
  const cfgPath = path.join(testDir, 'acp-timeout-copy.json');
  const manager = new AcpClientManager({
    probeTimeoutMs: 5000,
    sessionCreateTimeoutMs: 150,
    sessionLoadTimeoutMs: 600,
  });
  manager.upsertAgent(
    'slow-new',
    {
      name: 'SlowNew',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
      env: { FAKE_ACP_SLOW_SESSION_NEW_MS: '800' },
    },
    cfgPath,
  );
  manager.upsertAgent(
    'too-slow-load',
    {
      name: 'TooSlowLoad',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
      env: { FAKE_ACP_SLOW_SESSION_LOAD_MS: '1500' },
    },
    cfgPath,
  );
  try {
    await assert.rejects(
      () =>
        manager.runPrompt({
          agentId: 'slow-new',
          prompt: 'new',
          cwd: workspaceDir,
          customPath: cfgPath,
        }),
      (error: unknown) =>
        error instanceof AcpClientError &&
        error.code === 'timeout' &&
        error.message ===
          'ACP 智能体 "slow-new" 创建会话超时（0 秒）：CLI 可能卡在登录、网络或首次下载；可稍后重试或重新授权',
    );

    await assert.rejects(
      () =>
        manager.runPrompt({
          agentId: 'too-slow-load',
          prompt: 'load',
          cwd: workspaceDir,
          sessionId: 'sess-existing-slow',
          customPath: cfgPath,
        }),
      (error: unknown) => {
        if (!(error instanceof AcpClientError) || error.code !== 'timeout') return false;
        assert.equal(
          error.message,
          'ACP 智能体 "too-slow-load" 恢复会话超时（1 秒）：会话记录可能太大或网络较慢，历史没有丢失，可稍后重试',
        );
        assert.equal(error.message.includes('重新授权'), false);
        return true;
      },
    );
  } finally {
    await manager.closeAll();
  }
});

test('cancelling during session/load returns cancelled promptly and terminates child process', async () => {
  const cfgPath = path.join(testDir, 'acp-load-cancel.json');
  const pidFile = path.join(testDir, 'load-child.pid');
  const manager = new AcpClientManager({
    probeTimeoutMs: 5000,
    sessionLoadTimeoutMs: 10_000,
  });
  manager.upsertAgent(
    'cancel-load',
    {
      name: 'CancelLoad',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
      env: {
        FAKE_ACP_SLOW_SESSION_LOAD_MS: '8000',
        FAKE_ACP_LOAD_PID_FILE: pidFile,
      },
    },
    cfgPath,
  );
  const controller = new AbortController();
  try {
    const runPromise = manager.runPrompt({
      agentId: 'cancel-load',
      prompt: 'cancel me',
      cwd: workspaceDir,
      sessionId: 'sess-cancel-me',
      signal: controller.signal,
      customPath: cfgPath,
    });
    const pid = Number(await waitForFile(pidFile));
    assert.ok(Number.isInteger(pid) && pid > 0);
    const abortedAt = Date.now();
    controller.abort();

    await assert.rejects(
      () => runPromise,
      (error: unknown) => error instanceof AcpClientError && error.code === 'cancelled',
    );
    assert.ok(Date.now() - abortedAt < 3000, 'cancel should not wait for session/load timeout');
    assert.equal(await waitForPidExit(pid), true, `child pid ${pid} must exit after cancel`);
  } finally {
    await manager.closeAll();
  }
});

test('slow session/load hint skips fast loads and clears after success, timeout, and cancel', async () => {
  const cfgPath = path.join(testDir, 'acp-load-hint.json');
  const pidFile = path.join(testDir, 'hint-cancel.pid');
  const manager = new AcpClientManager({
    probeTimeoutMs: 5000,
    sessionLoadTimeoutMs: 450,
    sessionLoadSlowHintMs: 120,
  });
  manager.upsertAgent(
    'fast-load',
    { name: 'FastLoad', command: process.execPath, args: [fixturePath], cwd: workspaceDir },
    cfgPath,
  );
  manager.upsertAgent(
    'slow-ok',
    {
      name: 'SlowOk',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
      env: { FAKE_ACP_SLOW_SESSION_LOAD_MS: '280' },
    },
    cfgPath,
  );
  manager.upsertAgent(
    'slow-timeout',
    {
      name: 'SlowTimeout',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
      env: { FAKE_ACP_SLOW_SESSION_LOAD_MS: '1500', FAKE_ACP_LOAD_PID_FILE: pidFile },
    },
    cfgPath,
  );
  try {
    const fastHints: Array<string | undefined> = [];
    await manager.runPrompt({
      agentId: 'fast-load',
      prompt: 'fast',
      cwd: workspaceDir,
      sessionId: 'sess-fast',
      customPath: cfgPath,
      onStatusHint: (hint) => fastHints.push(hint),
    });
    assert.deepEqual(fastHints, []);

    const okHints: Array<string | undefined> = [];
    await manager.runPrompt({
      agentId: 'slow-ok',
      prompt: 'slow-ok',
      cwd: workspaceDir,
      sessionId: 'sess-slow-ok',
      customPath: cfgPath,
      onStatusHint: (hint) => okHints.push(hint),
    });
    assert.deepEqual(okHints, [SLOW_HINT_TEXT, undefined]);

    const timeoutHints: Array<string | undefined> = [];
    await assert.rejects(
      () =>
        manager.runPrompt({
          agentId: 'slow-timeout',
          prompt: 'slow-timeout',
          cwd: workspaceDir,
          sessionId: 'sess-slow-timeout',
          customPath: cfgPath,
          onStatusHint: (hint) => timeoutHints.push(hint),
        }),
      (error: unknown) => error instanceof AcpClientError && error.code === 'timeout',
    );
    assert.deepEqual(timeoutHints, [SLOW_HINT_TEXT, undefined]);

    const cancelHints: Array<string | undefined> = [];
    const controller = new AbortController();
    let seenHint!: () => void;
    const hintShown = new Promise<void>((resolve) => {
      seenHint = resolve;
    });
    const cancelRun = manager.runPrompt({
      agentId: 'slow-timeout',
      prompt: 'slow-cancel',
      cwd: workspaceDir,
      sessionId: 'sess-slow-cancel',
      signal: controller.signal,
      customPath: cfgPath,
      onStatusHint: (hint) => {
        cancelHints.push(hint);
        if (hint === SLOW_HINT_TEXT) seenHint();
      },
    });
    await hintShown;
    controller.abort();
    await assert.rejects(
      () => cancelRun,
      (error: unknown) => error instanceof AcpClientError && error.code === 'cancelled',
    );
    assert.deepEqual(cancelHints, [SLOW_HINT_TEXT, undefined]);
  } finally {
    await manager.closeAll();
  }
});

test('AcpStreamProjector and LiveBubble display and clear ephemeral statusHint without refreshing lastActivityAt', async () => {
  const updates: Array<Record<string, unknown>> = [];
  const run = {
    botId: 'bot-a',
    queue: [],
    partial: '',
    partialThinking: '',
    statusHint: undefined as string | undefined,
    toolOrder: [],
    toolsById: new Map(),
    lastActivityAt: 12345,
  };
  const projector = new AcpStreamProjector({
    onLiveUpdate: (_cid, _botId, live) => updates.push(live as unknown as Record<string, unknown>),
    isCurrentRun: () => true,
  });
  projector.setStatusHint('conv-1', run, SLOW_HINT_TEXT);
  assert.equal(run.statusHint, SLOW_HINT_TEXT);
  assert.equal(run.lastActivityAt, 12345);
  assert.equal(updates[0]?.statusHint, SLOW_HINT_TEXT);

  const { LiveBubble } = await importWeb<{ LiveBubble: any }>('features/chat/LiveBubble');
  const shownHtml = await renderUi(
    h(LiveBubble, {
      running: true,
      partial: '',
      statusHint: SLOW_HINT_TEXT,
      activeBot: { id: 'bot-a', name: 'TestBot' },
      allBots: [{ id: 'bot-a', name: 'TestBot' }],
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );
  assert.match(shownHtml, new RegExp(SLOW_HINT_TEXT));

  projector.setStatusHint('conv-1', run, undefined);
  assert.equal(run.statusHint, undefined);
  assert.equal('statusHint' in (updates[1] ?? {}), false);

  const clearedHtml = await renderUi(
    h(LiveBubble, {
      running: true,
      partial: '',
      statusHint: undefined,
      activeBot: { id: 'bot-a', name: 'TestBot' },
      allBots: [{ id: 'bot-a', name: 'TestBot' }],
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );
  assert.equal(clearedHtml.includes(SLOW_HINT_TEXT), false);
});

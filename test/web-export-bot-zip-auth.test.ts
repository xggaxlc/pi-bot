import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';

import { importWeb } from './helpers/web.js';
import * as contracts from '../src/contracts/index.js';

const { getAuthState, onAuthRequired, resetAuthState } = await importWeb<
  typeof import('../web/src/lib/auth.js')
>('lib/auth');
const { exportBotZip } = await importWeb<typeof import('../web/src/lib/botData.js')>('lib/botData');
const { t } = await importWeb<typeof import('../web/src/lib/i18n.js')>('lib/i18n');

const realFetch = globalThis.fetch;
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose();
  globalThis.fetch = realFetch;
  resetAuthState();
});

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function recordingSink() {
  const saved: Array<{ filename: string; size: number }> = [];
  return {
    sink: {
      save(blob: Blob, filename: string) {
        saved.push({ filename, size: blob.size });
      },
    },
    saved,
  };
}

function watchAuthCleanups() {
  let calls = 0;
  cleanups.push(onAuthRequired(() => { calls += 1; }));
  return () => calls;
}

test('src/contracts 桶文件补齐导出 5 个模块且与 web/src/types 无导出冲突', () => {
  assert.equal(typeof contracts.inferAcpModelName, 'function');
  assert.equal(typeof contracts.pinnedAcpModelName, 'function');
  assert.equal(contracts.BROWSER_RISK_LABEL.read, '只读');
  assert.equal(typeof contracts.browserRiskTierOf, 'function');
  assert.equal(contracts.VISIBLE_MODELS_SETTING, 'ui.visibleModels');
  assert.equal(typeof contracts.parseVisibleModels, 'function');
  const editorTarget: contracts.EditorOpenTarget = {
    env: { id: 'local', name: '本机', isLocal: true },
    path: '/tmp/project',
    pathSource: 'env-cwd',
    sshTarget: '',
    vscodeUri: 'vscode://file/tmp/project',
  };
  const webhookView: contracts.WebhookEndpointView | null = null;
  assert.equal(editorTarget.pathSource, 'env-cwd');
  assert.equal(webhookView, null);
});

test('exportBotZip 遇到 401 unauthorized：触发锁屏状态与 onAuthRequired 清理回调，并保留服务端 message', async () => {
  resetAuthState();
  const cleanupCalls = watchAuthCleanups();
  globalThis.fetch = async () =>
    jsonResponse({ error: '需要输入访问密码后继续', code: 'unauthorized' }, 401);
  const { sink, saved } = recordingSink();

  await assert.rejects(
    () => exportBotZip('bot-a', sink),
    (error: unknown) => {
      const err = error as Error & { status?: number; code?: string };
      assert.equal(err.message, '需要输入访问密码后继续');
      assert.equal(err.status, 401);
      assert.equal(err.code, 'unauthorized');
      return true;
    },
  );

  assert.deepEqual(getAuthState(), { required: true, enabled: true });
  assert.equal(cleanupCalls(), 1, 'markAuthRequired 必须触发已注册的缓存清理回调');
  assert.equal(saved.length, 0, '401 失败不得触发下载');
});

test('exportBotZip 遇到非未授权语义的 401（code 不是 unauthorized）不误判跳登录', async () => {
  resetAuthState();
  const cleanupCalls = watchAuthCleanups();
  globalThis.fetch = async () => jsonResponse({ error: '上游令牌失效', code: 'upstream_token' }, 401);
  const { sink, saved } = recordingSink();

  await assert.rejects(() => exportBotZip('bot-a', sink), /上游令牌失效/);
  assert.equal(getAuthState().required, false);
  assert.equal(cleanupCalls(), 0);
  assert.equal(saved.length, 0);
});

test('exportBotZip 非 401 失败（500 / 404）：抛后端 message，不触发跳登录', async () => {
  for (const [status, message] of [
    [500, '导出失败：磁盘满了'],
    [404, 'Bot 不存在'],
  ] as const) {
    resetAuthState();
    const cleanupCalls = watchAuthCleanups();
    globalThis.fetch = async () => jsonResponse({ error: message, code: 'export_failed' }, status);
    const { sink, saved } = recordingSink();

    await assert.rejects(() => exportBotZip('bot-a', sink), new RegExp(message));
    assert.equal(getAuthState().required, false);
    assert.equal(cleanupCalls(), 0);
    assert.equal(saved.length, 0);
  }
});

test('exportBotZip 非 JSON 错误体：回退到带状态码的提示且不触发跳登录', async () => {
  resetAuthState();
  const cleanupCalls = watchAuthCleanups();
  globalThis.fetch = async () =>
    new Response('<html>Bad Gateway</html>', {
      status: 502,
      headers: { 'Content-Type': 'text/html' },
    });
  const { sink, saved } = recordingSink();

  const fallback = t('dialogs.botData.exportHttpError', { status: 502 });
  await assert.rejects(() => exportBotZip('bot-a', sink), (error: unknown) => {
    assert.equal((error as Error).message, fallback);
    return true;
  });
  assert.equal(getAuthState().required, false);
  assert.equal(cleanupCalls(), 0);
  assert.equal(saved.length, 0);
});

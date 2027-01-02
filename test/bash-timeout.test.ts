import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Isolated temporary data directory, like every other suite here: `settings.yaml`, `environments.yaml` and the bot
// overrides below are written into it, never into a real data directory (`PI_BOT_TEST=1` also blocks that).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bash-timeout-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { NodeExecutionEnv } = await import('@earendil-works/pi-durable/env/node');
const { getSpec, resolveSettings, writeGlobalSettings } = await import('../src/domain/settings.js');
const { saveEnvironments } = await import('../src/domain/environments.js');
const { createShellBashTool, createShellPlugin } = await import('../src/plugins/shell.js');
const { defaultBashTimeoutSec, parseUpstreamTimeoutExited, timeoutText } = await import('../src/plugins/tool-timeout.js');
const { createRemoteTools } = await import('../src/plugins/remote-tools.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

// ----------------------------------------------------------------------------- helpers

const ctx = { abortSignal: new AbortController().signal } as never;

/**
 * The slice of `ToolExecutionApi` a shell tool touches: the environment it runs in, the running output, and the id of
 * the conversation whose bot decides the default (`undefined` = no bot known, which must fall back to the global layer).
 */
function fakeApi(env: unknown, conversationId?: number) {
  const chunks: string[] = [];
  return {
    api: {
      conversationId,
      env,
      outputWindow: undefined,
      output: (chunk: string) => chunks.push(chunk),
      retainedOutput: () => ({ text: chunks.join(''), truncated: false }),
      diagnostic: () => undefined,
    } as never,
    chunks,
  };
}

/** `pgrep -f` output; an empty string means no process matched. */
function pgrep(pattern: string): string {
  try {
    return execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).trim();
  } catch (error) {
    if ((error as { status?: number }).status === 1) return '';
    throw error;
  }
}

/**
 * A group kill lands in the same tick as the timeout answer, but the kernel may still be tearing the children down;
 * give it a moment instead of asserting on the first `pgrep`.
 */
async function waitUntilGone(pattern: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let pids = pgrep(pattern);
  while (pids !== '' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    pids = pgrep(pattern);
  }
  return pids;
}

// ----------------------------------------------------------------------------- setting

test('tools.bashTimeoutSec is a bot-overridable 600s limit in the limits group', () => {
  const spec = getSpec('tools.bashTimeoutSec');
  assert.ok(spec, 'tools.bashTimeoutSec must be registered');
  assert.equal(spec.group, 'limits');
  assert.equal(spec.type, 'int');
  assert.equal(spec.default, 600);
  assert.equal(spec.min, 1);
  assert.equal(spec.max, 86400);
  assert.equal(spec.overridable, true);
  assert.ok(spec.hint?.includes('超时'), 'the hint must explain timeout behaviour');
  assert.equal(resolveSettings().values['tools.bashTimeoutSec'], 600);
});

test('the default honours the bot layer when the conversation names a bot, and the global layer otherwise', () => {
  writeGlobalSettings({ 'tools.bashTimeoutSec': 120 });
  fs.mkdirSync(path.join(data, 'bots', 'bot-long-build'), { recursive: true });
  fs.writeFileSync(
    path.join(data, 'bots', 'bot-long-build', 'bot.yaml'),
    'name: 长构建 Bot\noverrides:\n  tools:\n    bashTimeoutSec: 3600\n',
    'utf8',
  );

  assert.equal(defaultBashTimeoutSec({ botIdOf: () => 'bot-long-build' }, '7'), 3600, 'bot override wins');
  assert.equal(defaultBashTimeoutSec({ botIdOf: () => undefined }, '7'), 120, 'unknown conversation → global');
  assert.equal(defaultBashTimeoutSec(undefined, undefined), 120, 'no services at all → global');
  assert.equal(resolveSettings('bot-long-build').sources['tools.bashTimeoutSec'], 'bot');

  writeGlobalSettings({ 'tools.bashTimeoutSec': null });
  assert.equal(defaultBashTimeoutSec({ botIdOf: () => undefined }, '7'), 600, 'reset → spec default');
});

test('timeoutText names the limit, the process group, and the way out', () => {
  assert.equal(
    timeoutText(600),
    '超时 600s，已终止进程组（命令及其子进程一起被杀）。需要更长时间请显式传 timeout 参数。',
  );
  assert.ok(timeoutText(600, 'ssh:dev-vps').startsWith('[ssh:dev-vps] 超时 600s，已终止进程组'));
  assert.equal(
    timeoutText(10, 'ssh:dev-vps', { exitCode: 3, afterSeconds: 0.2 }),
    '[ssh:dev-vps] 超时 10s，已终止进程组（命令及其子进程一起被杀）。主 shell 已在 0.2s 时以退出码 3 退出，但后台子进程持续占用输出直至超时。需要更长时间请显式传 timeout 参数。',
  );
  assert.deepEqual(
    parseUpstreamTimeoutExited(
      'Command timed out after 2 seconds. The shell exited with code 3 after 0.2 seconds, but background processes it started kept writing output until the timeout.',
    ),
    { exitCode: 3, afterSeconds: 0.2 },
  );
  assert.deepEqual(
    parseUpstreamTimeoutExited('The shell exited with code -1 after 1 second'),
    { exitCode: -1, afterSeconds: 1 },
  );
  assert.equal(parseUpstreamTimeoutExited('Command timed out after 2 seconds'), undefined);
});

// ----------------------------------------------------------------------------- local bash

test('bash: a call without timeout is killed at the setting, process group included', async () => {
  writeGlobalSettings({ 'tools.bashTimeoutSec': 2 });
  const tool = createShellBashTool(undefined);
  const { api } = fakeApi(new NodeExecutionEnv({ cwd: data }));

  const started = Date.now();
  await assert.rejects(
    () => (tool as { execute: (a: unknown, b: unknown, c: unknown) => Promise<unknown> }).execute({ command: 'sleep 99999' }, api, ctx),
    (error: Error) => {
      assert.match(error.message, /超时 2s，已终止进程组/);
      assert.match(error.message, /需要更长时间请显式传 timeout 参数/);
      return true;
    },
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 1900, `must wait out the configured 2s, waited ${elapsed}ms`);
  assert.ok(elapsed < 30_000, `must not wait forever, waited ${elapsed}ms`);

  assert.equal(await waitUntilGone('sleep 99999'), '', 'the killed command must leave no process behind');
});

test('bash: an explicit timeout wins over the setting', async () => {
  writeGlobalSettings({ 'tools.bashTimeoutSec': 2 });
  const tool = createShellBashTool(undefined);
  const { api } = fakeApi(new NodeExecutionEnv({ cwd: data }));

  const started = Date.now();
  const result = (await (tool as { execute: (a: unknown, b: unknown, c: unknown) => Promise<unknown> }).execute(
    { command: 'sleep 3', timeout: 10 },
    api,
    ctx,
  )) as { isError?: true; structuredOutput?: { exitCode: number } };
  const elapsed = Date.now() - started;

  assert.equal(result.isError, undefined, 'a 3s command under an explicit 10s limit must succeed');
  assert.equal(result.structuredOutput?.exitCode, 0);
  assert.ok(elapsed >= 2900, `the command must actually run its 3s, ran ${elapsed}ms`);
});

test('shell plugin threads the bot resolver through: a bot override beats the global value end to end', async () => {
  writeGlobalSettings({ 'tools.bashTimeoutSec': null }); // 600 from the spec
  fs.mkdirSync(path.join(data, 'bots', 'bot-long-build'), { recursive: true });
  fs.writeFileSync(
    path.join(data, 'bots', 'bot-long-build', 'bot.yaml'),
    'name: 长构建 Bot\noverrides:\n  tools:\n    bashTimeoutSec: 2\n',
    'utf8',
  );

  const plugin = createShellPlugin({ botIdOf: (conversationId) => (conversationId === '42' ? 'bot-long-build' : undefined) });
  const tool = plugin.tools?.[0] as unknown as {
    execute: (a: unknown, b: unknown, c: unknown) => Promise<unknown>;
  };
  const { api } = fakeApi(new NodeExecutionEnv({ cwd: data }), 42);

  const started = Date.now();
  // A regression here would leave the command running for the global 600s; fail in 20s with a message instead of hanging.
  let deadline: NodeJS.Timeout | undefined;
  try {
    await assert.rejects(
      () =>
        Promise.race([
          tool.execute({ command: 'sleep 99998' }, api, ctx),
          new Promise((_resolve, reject) => {
            deadline = setTimeout(
              () => reject(new Error('unbounded after 20s: the 2s bot override never reached the tool')),
              20_000,
            );
          }),
        ]),
      /超时 2s，已终止进程组/,
      'the bot override (2s) must reach the tool, not the global 600s',
    );
  } finally {
    if (deadline) clearTimeout(deadline);
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 30_000, `the bot override must be the live limit, waited ${elapsed}ms`);
  assert.equal(await waitUntilGone('sleep 99998'), '');
});

test('bash: aborting a command kills its whole process group, background children included', async () => {
  writeGlobalSettings({ 'tools.bashTimeoutSec': 2 });
  const tool = createShellBashTool(undefined);
  const { api } = fakeApi(new NodeExecutionEnv({ cwd: data }));

  await assert.rejects(
    () =>
      (tool as { execute: (a: unknown, b: unknown, c: unknown) => Promise<unknown> }).execute(
        { command: `bash -c 'sleep 600 & sleep 600'` },
        api,
        ctx,
      ),
    /超时 2s，已终止进程组/,
  );

  assert.equal(
    await waitUntilGone('sleep 600'),
    '',
    'a cancelled command must take its background children with it (upstream detached spawn + kill(-pid))',
  );
});

test('bash: timeout after shell already exited surfaces exit code and cleans up background child', async () => {
  writeGlobalSettings({ 'tools.bashTimeoutSec': 2 });
  const tool = createShellBashTool(undefined);
  const { api } = fakeApi(new NodeExecutionEnv({ cwd: data }));

  await assert.rejects(
    () =>
      (tool as { execute: (a: unknown, b: unknown, c: unknown) => Promise<unknown> }).execute(
        { command: `bash -c '(while true; do echo tick99997; sleep 0.05; done) & exit 3'`, timeout: 2 },
        api,
        ctx,
      ),
    (error: Error) => {
      assert.match(error.message, /超时 2s，已终止进程组/);
      assert.match(error.message, /退出码 3/);
      assert.match(error.message, /后台子进程/);
      return true;
    },
  );

  assert.equal(await waitUntilGone('tick99997'), '');
});

test('shell plugin still registers exactly one bash tool', () => {
  const plugin = createShellPlugin();
  assert.deepEqual(
    plugin.tools?.map((tool) => tool.name),
    ['bash'],
  );
});

// ----------------------------------------------------------------------------- remote_bash

test('remote_bash: no timeout in the call → the setting, the machine in the error, no real SSH', async () => {
  writeGlobalSettings({ 'tools.bashTimeoutSec': 2 });
  saveEnvironments({
    'mock-box': {
      id: 'mock-box',
      name: 'Mock 机器',
      description: '',
      host: '127.0.0.1',
      port: 22,
      user: 'test',
      cwd: '/home/test/app',
    },
  });

  const seen: Array<number | undefined> = [];
  const mockRemoteEnv = {
    exec: async (_command: string, options: { timeout?: number }) => {
      seen.push(options.timeout);
      // What pi-env's daemon answers for a killed command: the group is already dead by the time this resolves.
      return { ok: false as const, error: { code: 'timeout', message: `timeout:${options.timeout}` } };
    },
  };
  const tools = createRemoteTools({
    environmentsPool: { getRemoteExecutionEnv: () => mockRemoteEnv },
    botIdOf: () => undefined,
  } as never);
  const { api } = fakeApi(undefined);

  const results = tools.remoteBash as unknown as {
    execute: (a: unknown, b: unknown, c: unknown) => Promise<{ isError?: true; output: Array<{ text: string }> }>;
  };

  const implicit = await results.execute({ machine: 'mock-box', command: 'sleep 99999' }, api, ctx);
  assert.equal(implicit.isError, true);
  assert.equal(seen[0], 2, 'the missing timeout is filled from tools.bashTimeoutSec');
  assert.match(implicit.output[0].text, /^\[ssh:mock-box\] 超时 2s，已终止进程组/);

  const explicit = await results.execute({ machine: 'mock-box', command: 'sleep 99999', timeout: 30 }, api, ctx);
  assert.equal(explicit.isError, true);
  assert.equal(seen[1], 30, 'an explicit timeout is passed through untouched');
  assert.match(explicit.output[0].text, /^\[ssh:mock-box\] 超时 30s，已终止进程组/);

  // `num` accepts 0 and negatives; upstream reports those as `code:'timeout'` too, which would read as
  // "a process group was just killed". Refuse them instead.
  const nonsense = await results.execute({ machine: 'mock-box', command: 'true', timeout: 0 }, api, ctx);
  assert.equal(nonsense.isError, true);
  assert.match(nonsense.output[0].text, /timeout 需要是正的秒数/);
  assert.equal(seen.length, 2, 'a refused timeout must not reach the machine');
});

test('remote_bash: timeout with exited metadata includes shell exit code and runtime', async () => {
  saveEnvironments({
    'mock-box': {
      id: 'mock-box',
      name: 'Mock 机器',
      description: '',
      host: '127.0.0.1',
      port: 22,
      user: 'test',
      cwd: '/home/test/app',
    },
  });

  const mockRemoteEnv = {
    exec: async (_command: string, options: { timeout?: number }) => ({
      ok: false as const,
      error: { code: 'timeout', message: `timeout:${options.timeout}`, exited: { exitCode: 7, afterMs: 240 } },
    }),
  };
  const tools = createRemoteTools({
    environmentsPool: { getRemoteExecutionEnv: () => mockRemoteEnv },
    botIdOf: () => undefined,
  } as never);
  const { api } = fakeApi(undefined);
  const results = tools.remoteBash as unknown as {
    execute: (a: unknown, b: unknown, c: unknown) => Promise<{ isError?: true; output: Array<{ text: string }> }>;
  };

  const res = await results.execute({ machine: 'mock-box', command: 'bg & exit 7', timeout: 2 }, api, ctx);
  assert.equal(res.isError, true);
  assert.match(res.output[0].text, /^\[ssh:mock-box\] 超时 2s，已终止进程组/);
  assert.match(res.output[0].text, /0\.2s 时以退出码 7 退出/);

  // Negative afterMs (e.g. clock skew) must clamp to 0s rather than printing negative seconds.
  const negEnv = {
    exec: async (_command: string, options: { timeout?: number }) => ({
      ok: false as const,
      error: { code: 'timeout', message: `timeout:${options.timeout}`, exited: { exitCode: 0, afterMs: -500 } },
    }),
  };
  const negTools = createRemoteTools({
    environmentsPool: { getRemoteExecutionEnv: () => negEnv },
    botIdOf: () => undefined,
  } as never);
  const negRes = await (negTools.remoteBash as unknown as typeof results).execute(
    { machine: 'mock-box', command: 'bg & exit 0', timeout: 2 },
    api,
    ctx,
  );
  assert.equal(negRes.isError, true);
  assert.match(negRes.output[0].text, /0s 时以退出码 0 退出/);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Isolated temporary data directory, like every other suite here: nothing is written into a real data directory
// (`PI_BOT_TEST=1` also blocks that).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bash-env-guard-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { NodeExecutionEnv } = await import('@earendil-works/pi-durable/env/node');
const { validateToolArguments } = await import('@earendil-works/pi-ai/utils/validation');
const { createShellBashTool } = await import('../src/plugins/shell.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

const ctx = { abortSignal: new AbortController().signal } as never;

/** The slice of `ToolExecutionApi` the shell tool touches, plus the output a direct `execute()` call reports. */
function fakeApi(env: unknown) {
  const chunks: string[] = [];
  return {
    api: {
      env,
      outputWindow: undefined,
      output: (chunk: string) => chunks.push(chunk),
      retainedOutput: () => ({ text: chunks.join(''), truncated: false }),
      diagnostic: () => undefined,
    } as never,
    chunks,
  };
}

type BashResult = {
  isError?: boolean;
  output?: Array<{ type: string; text?: string }>;
  structuredOutput?: { exitCode: number };
};

type BashTool = {
  parameters: unknown;
  execute: (args: Record<string, unknown>, api: unknown, ctx: unknown) => Promise<BashResult>;
};

function bashTool(): BashTool {
  return createShellBashTool(undefined) as unknown as BashTool;
}

function textOf(result: BashResult): string {
  return (result.output ?? []).map((item) => item.text ?? '').join('\n');
}

/** A command whose only visible effect is a marker file: the guard test asserts it was never created. */
function markerCommand(name: string): { command: string; marker: string } {
  const marker = path.join(data, `${name}.ran`);
  return { command: `printf ran > ${JSON.stringify(marker)}`, marker };
}

// ----------------------------------------------------------------------------- refusals

test('bash: machine="dev-vps" is refused, and the command really does not run', async () => {
  const { command, marker } = markerCommand('machine');
  const { api } = fakeApi(new NodeExecutionEnv({ cwd: data }));

  const result = await bashTool().execute({ command, machine: 'dev-vps' }, api, ctx);
  const text = textOf(result);

  assert.equal(result.isError, true, 'a call naming a machine must be an error, not a silent local run');
  assert.equal(fs.existsSync(marker), false, 'the command must not have executed locally');
  assert.match(text, /检测到 machine="dev-vps"/, 'the message must echo the argument it received');
  assert.match(text, /未执行/, 'the message must say nothing ran');
  assert.match(text, /请直接调用 remote_bash\(machine="dev-vps", command=\.\.\.\)/, 'the message must point directly to remote_bash');
  assert.match(text, /remote_bash\(machine="dev-vps"/, 'the message must show the call to make instead');
});

test('bash: env and host are refused the same way', async () => {
  for (const args of [{ env: 'x' }, { host: 'y' }]) {
    const name = Object.keys(args)[0]!;
    const { command, marker } = markerCommand(name);
    const { api } = fakeApi(new NodeExecutionEnv({ cwd: data }));

    const result = await bashTool().execute({ command, ...args }, api, ctx);

    assert.equal(result.isError, true, `${name} must be refused`);
    assert.equal(fs.existsSync(marker), false, `the command must not have executed locally (${name})`);
    assert.match(textOf(result), new RegExp(`检测到 ${name}="${args[name as keyof typeof args]}"`));
  }
});

test('bash: every named field is echoed back, not just the first', async () => {
  const { api } = fakeApi(new NodeExecutionEnv({ cwd: data }));
  const result = await bashTool().execute({ command: 'echo ok', machine: 'dev-vps', env: 'prod' }, api, ctx);
  const text = textOf(result);
  assert.equal(result.isError, true);
  assert.match(text, /machine="dev-vps", env="prod"/);
  assert.match(text, /去掉 machine \/ env 重新调用/);
});

// ----------------------------------------------------------------------------- no false positives

test('bash: machine="" and machine=null are "not given" and keep working', async () => {
  for (const machine of ['', null]) {
    const env = new NodeExecutionEnv({ cwd: data });
    const { api, chunks } = fakeApi(env);
    const result = await bashTool().execute({ command: 'echo ok', machine }, api, ctx);

    assert.equal(result.isError, undefined, `machine=${JSON.stringify(machine)} must not be refused`);
    assert.equal(result.structuredOutput?.exitCode, 0, 'the command must have run locally');
    assert.match(chunks.join(''), /ok/);
  }
});

test('bash: a plain call still runs, and an unrelated extra field is still ignored (codemode passthrough)', async () => {
  const { api, chunks } = fakeApi(new NodeExecutionEnv({ cwd: data }));
  const plain = await bashTool().execute({ command: 'echo ok' }, api, ctx);
  assert.equal(plain.isError, undefined);
  assert.equal(plain.structuredOutput?.exitCode, 0);

  // `open: true` exists so codemode can pass other fields through: only the three environment selectors are refused.
  const { api: api2, chunks: chunks2 } = fakeApi(new NodeExecutionEnv({ cwd: data }));
  const extra = await bashTool().execute({ command: 'echo ok', workdir: '/tmp' }, api2, ctx);
  assert.equal(extra.isError, undefined, 'an unrelated passthrough field must not be treated as an environment selector');
  assert.equal(extra.structuredOutput?.exitCode, 0);
  assert.match(chunks2.join(''), /ok/);
  assert.match(chunks.join(''), /ok/);
});

// ----------------------------------------------------------------------------- the plumbing the guard depends on

test('the harness keeps a stray machine field in the arguments it hands `execute`', () => {
  // Without this the guard above would be dead code: `open: true` has to let the field through validation too.
  const tool = bashTool();
  const validated = validateToolArguments(
    { name: 'bash', parameters: tool.parameters } as never,
    {
      type: 'toolCall',
      id: 'call_1',
      name: 'bash',
      arguments: { command: 'hostname', machine: 'dev-vps' },
    } as never,
  ) as { command: string; machine?: string };
  assert.equal(validated.command, 'hostname');
  assert.equal(validated.machine, 'dev-vps', 'validation must not strip the field the guard reads');
});

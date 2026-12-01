/**
 * `share_workspace`（V-1）：路径校验、环境判定、只在主对话可写、卡片投影。
 *
 * 这一层的价值在于**边界**而不是 happy path：相对路径 / `~` / 本地不存在的目录必须写不出卡片；远程路径
 * **不许**在本机 stat（否则「远程有、本机没有」会被判成失败）；任务会话、分身会话、定时任务的执行会话里调用
 * 必须被拒。每条拒绝都断言「没有写出任何 entry」—— 只看返回值的话，写了一半的实现也能断言通过。
 *
 * 环境 / 设置是真读的（`getEnvironment` 每次从 `<data>/environments.yaml` 读），所以用例里 `saveEnvironments`
 * 就是「用户接了一台远程机器」。不 import `src/server.ts`：那样会拉起整个平台（迁移、定时器、模型目录）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { RemoteEnvironmentConfig } from '../src/contracts/environments.js';
import type { BotConfig } from '../src/contracts/bot.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workspace-share-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_TEST = '1';

const { shareWorkspace, checkLocalWorkspaceDirectory, workspaceShareSessionRefusal } = await import(
  '../src/runtime/workspace-share.js'
);
const { checkSharePath, clipShareNote, isAbsoluteMachinePath, WORKSPACE_NOTE_MAX } = await import(
  '../src/domain/workspace-path.js'
);
const { saveEnvironments } = await import('../src/domain/environments.js');
const { formatThreadEntry } = await import('../src/runtime/live-view-entries.js');
const { createBotCommPlugin } = await import('../src/plugins/bot-comm.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

// -----------------------------------------------------------------------------
// 1. 纯函数：路径与备注
// -----------------------------------------------------------------------------

test('checkSharePath：绝对路径放行（POSIX 与远程 Windows 都算）', () => {
  assert.deepEqual(checkSharePath('/home/deploy/project'), { ok: true, path: '/home/deploy/project' });
  assert.deepEqual(checkSharePath('  /mnt/www/我的 工作区#1  '), { ok: true, path: '/mnt/www/我的 工作区#1' });
  assert.deepEqual(checkSharePath('C:\\Users\\me\\proj'), { ok: true, path: 'C:\\Users\\me\\proj' });
  assert.equal(isAbsoluteMachinePath('C:/Users/me'), true);
});

test('checkSharePath：空 / ~ / 相对路径一律拒，并说清怎么改', () => {
  for (const bad of ['', '   ', undefined, null, 42]) {
    const result = checkSharePath(bad);
    assert.equal(result.ok, false);
    assert.match((result as { message: string }).message, /绝对路径/);
  }
  for (const home of ['~', '~/pi-bot', '~\\proj']) {
    const result = checkSharePath(home) as { ok: false; message: string };
    assert.equal(result.ok, false);
    assert.match(result.message, /不要用 ~/);
  }
  for (const relative of ['pi-bot', './src', '../proj', 'src/features']) {
    const result = checkSharePath(relative) as { ok: false; message: string };
    assert.equal(result.ok, false);
    assert.match(result.message, /必须是绝对路径/);
  }
});

test('clipShareNote：按 Unicode 码点截到 200，空值 / 缺省给空串', () => {
  assert.equal(clipShareNote(undefined), '');
  assert.equal(clipShareNote('   '), '');
  assert.equal(clipShareNote('  改完的分支在这个目录  '), '改完的分支在这个目录');
  assert.equal(clipShareNote('字'.repeat(WORKSPACE_NOTE_MAX)).length, WORKSPACE_NOTE_MAX);
  // emoji 算一个字：150 个 emoji 不该被截断（按 UTF-16 会算成 300）
  const emoji = '🙂'.repeat(150);
  assert.equal(clipShareNote(emoji), emoji);
  assert.equal(Array.from(clipShareNote('🙂'.repeat(260))).length, WORKSPACE_NOTE_MAX);
});

test('checkLocalWorkspaceDirectory：存在 + 目录才通过，文件与不存在的路径各有原话', () => {
  const dir = fs.mkdtempSync(path.join(data, 'dir-'));
  const file = path.join(data, 'plain.txt');
  fs.writeFileSync(file, 'x', 'utf8');

  assert.equal(checkLocalWorkspaceDirectory(dir), undefined);
  assert.match(checkLocalWorkspaceDirectory(file) ?? '', /这不是目录/);
  assert.match(checkLocalWorkspaceDirectory(path.join(data, 'nope')) ?? '', /目录不存在/);
});

test('workspaceShareSessionRefusal：三种子会话各有名字，其余退化成「只能在主对话」', () => {
  assert.match(workspaceShareSessionRefusal({ taskId: 't-1', kind: 'task' }), /任务会话/);
  assert.match(workspaceShareSessionRefusal({ taskId: 'sa1a2b', kind: 'task' }), /分身会话/);
  assert.match(workspaceShareSessionRefusal({ taskId: 'sched:r1', kind: 'task' }), /定时任务的执行会话/);
  assert.match(workspaceShareSessionRefusal({ taskId: '', kind: 'group' }), /只能在 Bot 的主对话里发/);
  assert.match(workspaceShareSessionRefusal(undefined), /只能在 Bot 的主对话里发/);
});

// -----------------------------------------------------------------------------
// 2. 服务层：假 harness（只实现 store / threads / harness 三格）
// -----------------------------------------------------------------------------

const DM_ID = 100;
const TASK_SESSION_ID = 200;

interface Write {
  conversationId: number;
  entry: { kind: string; data: Record<string, unknown> };
}

interface FakeState {
  writes: Write[];
  docs: Map<string, { botId?: string; kind?: string; taskId?: string; env?: string }>;
  conversations: Set<number>;
  botDefaultEnv: string;
}

function freshState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    writes: [],
    docs: new Map(),
    conversations: new Set([DM_ID, TASK_SESSION_ID]),
    botDefaultEnv: '',
    ...overrides,
  };
}

/** 只实现这条链路用到的方法；多一个都不给，路由 / 服务一旦越界就会 TypeError（结构上钉住）。 */
function makeDeps(state: FakeState, bot: Partial<BotConfig> = {}) {
  return {
    store: {
      getBot: (id: string) =>
        id === 'bot-a' ? ({ id: 'bot-a', name: '豆见', defaultEnv: state.botDefaultEnv, ...bot } as unknown as BotConfig) : undefined,
    },
    threads: { ensureDmThread: async () => ({ id: DM_ID }) },
    harness: () => ({
      snapshot: async (_doc: unknown, conversationId: number) => state.docs.get(String(conversationId)),
      conversation: async (conversationId: number) => {
        if (!state.conversations.has(conversationId)) return undefined;
        return {
          submit: async (input: { entry: { kind: string; data: Record<string, unknown> } }) => {
            state.writes.push({ conversationId, entry: input.entry });
            return { id: 1, wait: async () => ({ entry: 'e-42' }) };
          },
        };
      },
    }),
  } as never;
}

function remoteEnv(overrides: Partial<RemoteEnvironmentConfig> = {}): RemoteEnvironmentConfig {
  return {
    id: 'jp-arm',
    name: '甲骨文日本',
    description: '',
    host: '192.168.9.123',
    port: 22,
    user: 'ubuntu',
    cwd: '/home/ubuntu',
    enabled: true,
    ...overrides,
  };
}

function tempDir(prefix = 'proj-'): string {
  return fs.mkdtempSync(path.join(data, prefix));
}

test('主对话 + 本机真实目录 → 写出一条只显示的 app.workspace-share', async () => {
  saveEnvironments({});
  const state = freshState();
  const dir = tempDir();
  const result = await shareWorkspace(makeDeps(state), {
    fromBotId: 'bot-a',
    conversationId: String(DM_ID),
    path: dir,
    note: '  改完的分支在这里  ',
  });

  assert.equal(result.ok, true);
  assert.equal(result.code, 'written');
  assert.equal(result.entryId, 'e-42');
  assert.match(result.message, /已在这条聊天发出工作区卡片/);

  assert.equal(state.writes.length, 1);
  const write = state.writes[0]!;
  assert.equal(write.conversationId, DM_ID, '卡片必须落在 Bot 的主对话里');
  assert.equal(write.entry.kind, 'app.workspace-share');
  assert.deepEqual(write.entry.data, {
    botId: 'bot-a',
    envId: 'local',
    path: dir,
    note: '改完的分支在这里',
    at: write.entry.data.at,
  });
  assert.equal(typeof write.entry.data.at, 'number');
});

test('备注缺省 / 空白时 data 里没有 note 键（不是空串）', async () => {
  saveEnvironments({});
  const state = freshState();
  const dir = tempDir();
  await shareWorkspace(makeDeps(state), { fromBotId: 'bot-a', conversationId: String(DM_ID), path: dir, note: '   ' });
  assert.equal('note' in state.writes[0]!.entry.data, false);
});

test('负对照：本机目录不存在 / 是文件 / 相对路径 / ~ → 一律写不出卡片', async () => {
  saveEnvironments({});
  const dir = tempDir();
  const file = path.join(data, 'not-a-dir.txt');
  fs.writeFileSync(file, 'x', 'utf8');

  const cases: Array<{ path: string; code: string; pattern: RegExp }> = [
    { path: path.join(data, 'no-such-dir'), code: 'no_dir', pattern: /目录不存在/ },
    { path: file, code: 'no_dir', pattern: /这不是目录/ },
    { path: 'src/features', code: 'bad_args', pattern: /必须是绝对路径/ },
    { path: '~/pi-bot', code: 'bad_args', pattern: /不要用 ~/ },
    { path: '   ', code: 'bad_args', pattern: /绝对路径/ },
  ];
  for (const item of cases) {
    const state = freshState();
    const result = await shareWorkspace(makeDeps(state), {
      fromBotId: 'bot-a',
      conversationId: String(DM_ID),
      path: item.path,
    });
    assert.equal(result.ok, false, `${item.path} 不该成功`);
    assert.equal(result.code, item.code, `${item.path} 的错误码`);
    assert.match(result.message, item.pattern);
    assert.deepEqual(state.writes, [], `${item.path} 不该写出任何 entry`);
  }
});

test('负对照：任务会话 / 分身会话 / 定时执行会话里调用一律拒，且不写进任何会话', async () => {
  saveEnvironments({});
  const dir = tempDir();
  const cases: Array<{ taskId: string; pattern: RegExp }> = [
    { taskId: 't-1', pattern: /任务会话里不能发工作区卡片/ },
    { taskId: 'sa9x8y7', pattern: /分身会话里不能发工作区卡片/ },
    { taskId: 'sched:r7', pattern: /定时任务的执行会话里不能发工作区卡片/ },
  ];
  for (const item of cases) {
    const state = freshState();
    state.docs.set(String(TASK_SESSION_ID), { botId: 'bot-a', kind: 'task', taskId: item.taskId });
    const result = await shareWorkspace(makeDeps(state), {
      fromBotId: 'bot-a',
      conversationId: String(TASK_SESSION_ID),
      path: dir,
    });
    assert.equal(result.ok, false, `${item.taskId} 不该成功`);
    assert.equal(result.code, 'bad_session');
    assert.match(result.message, item.pattern);
    assert.match(result.message, /这次没有写出/);
    assert.deepEqual(state.writes, [], `${item.taskId} 不该写出任何 entry（连主对话也不行）`);
  }
});

test('会话属于别的 Bot → 拒（不能让 B 的卡片落进 A 的聊天）', async () => {
  saveEnvironments({});
  const state = freshState();
  state.docs.set(String(DM_ID), { botId: 'bot-b', kind: 'dm' });
  const result = await shareWorkspace(makeDeps(state), {
    fromBotId: 'bot-a',
    conversationId: String(DM_ID),
    path: tempDir(),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'no_bot');
  assert.deepEqual(state.writes, []);
});

test('Bot 不存在 → 拒，不碰 harness', async () => {
  const state = freshState();
  let touched = 0;
  const deps = makeDeps(state) as unknown as { harness: () => unknown };
  const original = deps.harness;
  deps.harness = () => {
    touched += 1;
    return original();
  };
  const result = await shareWorkspace(deps as never, { fromBotId: 'ghost', conversationId: String(DM_ID), path: '/tmp' });
  assert.equal(result.code, 'no_bot');
  assert.equal(touched, 0);
});

test('远程环境：环境不存在 / 停用 → 拒；启用的机器上，本机不存在的路径照样写得出（不在本机 stat）', async () => {
  // 1) 环境不存在
  saveEnvironments({});
  const missing = freshState({ botDefaultEnv: 'no-such-env' });
  const missingResult = await shareWorkspace(makeDeps(missing), {
    fromBotId: 'bot-a',
    conversationId: String(DM_ID),
    path: '/home/deploy/project',
  });
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.code, 'no_env');
  assert.match(missingResult.message, /不存在或已停用/);
  assert.deepEqual(missing.writes, []);

  // 2) 环境停用
  saveEnvironments({ 'jp-arm': remoteEnv({ enabled: false }) });
  const disabled = freshState({ botDefaultEnv: 'jp-arm' });
  const disabledResult = await shareWorkspace(makeDeps(disabled), {
    fromBotId: 'bot-a',
    conversationId: String(DM_ID),
    path: '/home/deploy/project',
  });
  assert.equal(disabledResult.code, 'no_env');
  assert.deepEqual(disabled.writes, []);

  // 3) 环境启用：这条路径在这台机器上不存在（`/home/deploy/project` 不在本机），仍然必须写得出 ——
  //    负对照就是上面「本机 + 同一路径 → 目录不存在」那条：同一个字符串，只有环境不同。
  saveEnvironments({ 'jp-arm': remoteEnv() });
  const remoteState = freshState({ botDefaultEnv: 'jp-arm' });
  const remotePath = '/home/deploy/project';
  assert.equal(fs.existsSync(remotePath), false, '前置：这条路径不能在测试机上存在，否则证明不了「没 stat」');
  const remoteResult = await shareWorkspace(makeDeps(remoteState), {
    fromBotId: 'bot-a',
    conversationId: String(DM_ID),
    path: remotePath,
  });
  assert.equal(remoteResult.ok, true);
  assert.equal(remoteResult.code, 'written');
  assert.match(remoteResult.message, /甲骨文日本/);
  assert.equal(remoteState.writes[0]!.entry.data.envId, 'jp-arm');
  assert.equal(remoteState.writes[0]!.entry.data.path, remotePath);

  // 4) 同一路径、切回本机 → 必须变红（「远程不 stat 本机」的反向证据）
  saveEnvironments({});
  const localState = freshState();
  const localResult = await shareWorkspace(makeDeps(localState), {
    fromBotId: 'bot-a',
    conversationId: String(DM_ID),
    path: remotePath,
  });
  assert.equal(localResult.code, 'no_dir');
  assert.deepEqual(localState.writes, []);
});

test('会话文档里的 env 压过 Bot 的 defaultEnv（卡片记的是会话那台机器）', async () => {
  saveEnvironments({ 'jp-arm': remoteEnv() });
  const state = freshState({ botDefaultEnv: '' });
  state.docs.set(String(DM_ID), { botId: 'bot-a', kind: 'dm', env: 'jp-arm' });
  const result = await shareWorkspace(makeDeps(state), {
    fromBotId: 'bot-a',
    conversationId: String(DM_ID),
    path: '/home/deploy/project',
  });
  assert.equal(result.ok, true);
  assert.equal(state.writes[0]!.entry.data.envId, 'jp-arm');
});

test('备注超长 → 截到 200 并在回执里说明', async () => {
  saveEnvironments({});
  const state = freshState();
  const result = await shareWorkspace(makeDeps(state), {
    fromBotId: 'bot-a',
    conversationId: String(DM_ID),
    path: tempDir(),
    note: '字'.repeat(260),
  });
  assert.equal(result.ok, true);
  assert.equal(Array.from(String(state.writes[0]!.entry.data.note)).length, WORKSPACE_NOTE_MAX);
  assert.match(result.message, /备注超过 200 字/);
});

test('会话取不到（harness 返回 undefined）→ 写失败，不抛', async () => {
  saveEnvironments({});
  const state = freshState({ conversations: new Set() });
  const result = await shareWorkspace(makeDeps(state), {
    fromBotId: 'bot-a',
    conversationId: String(DM_ID),
    path: tempDir(),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'write_failed');
  assert.deepEqual(state.writes, []);
});

// -----------------------------------------------------------------------------
// 3. 投影：entry → ThreadEntry
// -----------------------------------------------------------------------------

test('投影：app.workspace-share → role=workspace-card，路径进 text，备注可选', () => {
  const deps = {
    attachmentsFor: () => undefined,
    markAttachmentHidden: () => undefined,
    decisionOf: () => undefined,
    dispatchToolName: 'assign_task',
  } as never;

  const projected = formatThreadEntry(
    {
      id: 7,
      conversationId: DM_ID,
      kind: 'app.workspace-share',
      data: { botId: 'bot-a', envId: 'jp-arm', path: '/home/deploy/project', note: '改完的分支在这里', at: 1700000000000 },
    } as never,
    deps,
  );
  assert.equal(projected?.role, 'workspace-card');
  assert.equal(projected?.text, '/home/deploy/project');
  assert.deepEqual(projected?.workspace, {
    botId: 'bot-a',
    envId: 'jp-arm',
    path: '/home/deploy/project',
    note: '改完的分支在这里',
  });
  assert.equal(projected?.ts, 1700000000000);

  const bare = formatThreadEntry(
    { id: 8, conversationId: DM_ID, kind: 'app.workspace-share', data: { botId: 'bot-a', envId: 'local', path: '/srv/app' } } as never,
    deps,
  );
  assert.equal('note' in (bare?.workspace ?? {}), false);

  // 没有路径的条目画不出卡片：整条不显示（不留空白框）
  assert.equal(
    formatThreadEntry({ id: 9, conversationId: DM_ID, kind: 'app.workspace-share', data: { botId: 'bot-a' } } as never, deps),
    undefined,
  );
});

// -----------------------------------------------------------------------------
// 4. 插件层：工具注册与参数透传
// -----------------------------------------------------------------------------

test('bot-comm 注册常驻工具 share_workspace，参数原样交给服务，失败映射成 isError', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const ext = createBotCommPlugin({
    shareWorkspace: async (input: Record<string, unknown>) => {
      calls.push(input);
      return { ok: calls.length === 1, code: calls.length === 1 ? 'written' : 'bad_args', message: calls.length === 1 ? '已写出' : '必须是绝对路径' };
    },
  } as never);
  const tool = ext.tools?.find((item) => item.name === 'share_workspace');
  assert.ok(tool, 'bot-comm 必须注册 share_workspace');
  assert.notEqual((tool as { deferred?: boolean }).deferred, true, 'share_workspace 是常驻工具（能力清单里点名了）');

  const api = {
    conversationId: DM_ID,
    snapshot: async () => ({ botId: 'bot-a', kind: 'dm', taskId: '' }),
  };
  const ok = await tool.execute({ path: '/srv/app', note: '备注' }, api as never, { abortSignal: new AbortController().signal } as never);
  assert.equal(ok.isError, false);
  assert.deepEqual(calls[0], { fromBotId: 'bot-a', conversationId: String(DM_ID), path: '/srv/app', note: '备注' });

  const bad = await tool.execute({ path: 'src/app' }, api as never, { abortSignal: new AbortController().signal } as never);
  assert.equal(bad.isError, true);
  assert.deepEqual(calls[1], { fromBotId: 'bot-a', conversationId: String(DM_ID), path: 'src/app', note: undefined });
});

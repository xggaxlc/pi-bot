import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';

const tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sw-wt-data-'));
process.env.PI_BOT_DATA = tempData;

const { PATHS } = await import('../src/config.js');
const { upsertEnvironment } = await import('../src/domain/environments.js');
const { remoteApprovalScope } = await import('../src/runtime/approval-helpers.js');
const { buildConversationEnv } = await import('../src/runtime/conversation-env.js');
const {
  assertWritableWorkspaceTarget,
  createOrReuseMemberWorktree,
  inspectMemberWorktree,
  parseWorktreeListPorcelain,
  removeMemberWorktree,
} = await import('../src/runtime/swarm/worktree.js');

const reposToClean: string[] = [];

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sw-repo-'));
  reposToClean.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'initial\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

after(() => {
  for (const dir of reposToClean) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  fs.rmSync(tempData, { recursive: true, force: true });
});

test('assertWritableWorkspaceTarget blocks secrets, data, root, readOnly remote, and protectedPaths', () => {
  assert.equal(assertWritableWorkspaceTarget('local', '/').ok, false);
  assert.equal(assertWritableWorkspaceTarget('local', PATHS.data).ok, false);
  assert.equal(assertWritableWorkspaceTarget('local', path.join(PATHS.secrets, 'nested')).ok, false);

  upsertEnvironment({
    id: 'prod-ro',
    name: 'Prod RO',
    description: '',
    host: '127.0.0.1',
    port: 22,
    user: 'devuser',
    cwd: '/home/user',
    enabled: true,
    readOnly: true,
  });
  const roRes = assertWritableWorkspaceTarget('prod-ro', '/srv/example-repo');
  assert.equal(roRes.ok, false);
  assert.match(roRes.ok ? '' : roRes.message, /只读/);

  upsertEnvironment({
    id: 'dev-prot',
    name: 'Dev Prot',
    description: '',
    host: '127.0.0.1',
    port: 22,
    user: 'devuser',
    cwd: '/srv/example-dev',
    enabled: true,
    protectedPaths: ['/srv/example-prod'],
  });
  assert.equal(assertWritableWorkspaceTarget('dev-prot', '/srv/example-prod').ok, false);
  assert.equal(assertWritableWorkspaceTarget('dev-prot', '/srv/example-prod/sub').ok, false);
  assert.equal(assertWritableWorkspaceTarget('dev-prot', '/srv/example-dev').ok, true);
});

test('parseWorktreeListPorcelain parses entries and strips refs/heads prefix', () => {
  const parsed = parseWorktreeListPorcelain(
    [
      'worktree /repo',
      'HEAD abc123',
      'branch refs/heads/main',
      '',
      'worktree /repo/.worktrees/swarm-1-a',
      'HEAD def456',
      'branch refs/heads/swarm/1/a',
      '',
    ].join('\n'),
  );
  assert.deepEqual(parsed, [
    { path: '/repo', head: 'abc123', branch: 'main' },
    { path: '/repo/.worktrees/swarm-1-a', head: 'def456', branch: 'swarm/1/a' },
  ]);
});

test('createOrReuseMemberWorktree isolates parallel workers and removeMemberWorktree guards dirty/ahead worktrees', async () => {
  const repo = initTempGitRepo();
  const env = new NodeExecutionEnv({ cwd: repo });

  const wtA1 = await createOrReuseMemberWorktree({ env, envId: 'local', repoPath: repo, swarmId: 'sw_t1', memberName: 'alpha' });
  assert.equal(wtA1.ok, true);
  if (!wtA1.ok) return;
  assert.equal(wtA1.worktree.reused, false);
  assert.equal(wtA1.worktree.workspaceBranch, 'swarm/sw_t1/alpha');

  // Idempotent second call reuses existing worktree.
  const wtA2 = await createOrReuseMemberWorktree({ env, envId: 'local', repoPath: repo, swarmId: 'sw_t1', memberName: 'alpha' });
  assert.equal(wtA2.ok, true);
  if (!wtA2.ok) return;
  assert.equal(wtA2.worktree.reused, true);
  assert.equal(wtA2.worktree.workspacePath, wtA1.worktree.workspacePath);

  const wtB = await createOrReuseMemberWorktree({ env, envId: 'local', repoPath: repo, swarmId: 'sw_t1', memberName: 'beta' });
  assert.equal(wtB.ok, true);
  if (!wtB.ok) return;

  // Parallel edits to same file do not overwrite each other.
  fs.writeFileSync(path.join(wtA1.worktree.workspacePath, 'shared.txt'), 'from alpha\n', 'utf8');
  fs.writeFileSync(path.join(wtB.worktree.workspacePath, 'shared.txt'), 'from beta\n', 'utf8');
  assert.equal(fs.readFileSync(path.join(wtA1.worktree.workspacePath, 'shared.txt'), 'utf8'), 'from alpha\n');
  assert.equal(fs.readFileSync(path.join(wtB.worktree.workspacePath, 'shared.txt'), 'utf8'), 'from beta\n');
  assert.equal(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'initial\n');

  const memberA = {
    name: 'alpha',
    workspacePath: wtA1.worktree.workspacePath,
    workspaceBranch: wtA1.worktree.workspaceBranch,
    baseCommit: wtA1.worktree.baseCommit,
  };

  // Dirty check blocks non-forced removal.
  const dirtyBlocked = await removeMemberWorktree({ env, envId: 'local', repoPath: repo, member: memberA, force: false });
  assert.equal(dirtyBlocked.ok, false);
  if (!dirtyBlocked.ok) {
    assert.equal(dirtyBlocked.blockedByChanges, true);
    assert.equal(dirtyBlocked.status.dirty, true);
    assert.match(dirtyBlocked.message, /shared\.txt/);
  }

  // Commit in worktree -> ahead > 0 blocks non-forced removal.
  execFileSync('git', ['add', '.'], { cwd: memberA.workspacePath });
  execFileSync('git', ['commit', '-m', 'alpha change'], { cwd: memberA.workspacePath });
  const inspected = await inspectMemberWorktree({ env, member: memberA });
  assert.equal(inspected.dirty, false);
  assert.equal(inspected.ahead, 1);

  const aheadBlocked = await removeMemberWorktree({ env, envId: 'local', repoPath: repo, member: memberA, force: false });
  assert.equal(aheadBlocked.ok, false);
  if (!aheadBlocked.ok) {
    assert.equal(aheadBlocked.blockedByChanges, true);
    assert.match(aheadBlocked.message, /领先基准 1 个未合并提交/);
  }

  // Forced removal deletes directory but preserves branch with ahead commit.
  const forced = await removeMemberWorktree({ env, envId: 'local', repoPath: repo, member: memberA, force: true });
  assert.equal(forced.ok, true);
  if (forced.ok) {
    assert.equal(forced.removed, true);
    assert.equal(forced.branchPreserved, true);
  }
  assert.equal(fs.existsSync(memberA.workspacePath), false);
  const branches = execFileSync('git', ['branch', '--list', memberA.workspaceBranch], { cwd: repo, encoding: 'utf8' });
  assert.match(branches, /swarm\/sw_t1\/alpha/);
});

test('remoteApprovalScope and buildConversationEnv respect optional remoteCwd without clobbering default cwd', () => {
  const seenOverrides: Array<string | undefined> = [];
  const fakePool = {
    getRemoteExecutionEnv: (cfg: { cwd: string }, cwdOverride?: string) => {
      seenOverrides.push(cwdOverride);
      return new NodeExecutionEnv({ cwd: cwdOverride || cfg.cwd });
    },
  };

  buildConversationEnv('dev-prot', '/local/bot/home', { pool: fakePool });
  buildConversationEnv('dev-prot', '/srv/example-dev/.worktrees/wt-a', {
    pool: fakePool,
    remoteCwd: '/srv/example-dev/.worktrees/wt-a',
  });
  assert.deepEqual(seenOverrides, [undefined, '/srv/example-dev/.worktrees/wt-a']);

  const defaultScope = remoteApprovalScope('dev-prot', undefined);
  assert.equal(defaultScope?.cwd, '/srv/example-dev');
  const overrideScope = remoteApprovalScope('dev-prot', undefined, '/srv/example-dev/.worktrees/wt-a');
  assert.equal(overrideScope?.cwd, '/srv/example-dev/.worktrees/wt-a');
});

test('F10/F12: symlink ancestor blocked, .worktrees symlink blocked, force outside boundary rejected, clean branch deleted', async () => {
  // Symlinked ancestor pointing into PATHS.data for a non-existent child path must be blocked.
  const linkDir = path.join(os.tmpdir(), `pi-bot-sym-${Date.now()}`);
  fs.symlinkSync(PATHS.data, linkDir);
  try {
    const blocked = assertWritableWorkspaceTarget('local', path.join(linkDir, 'nonexistent-repo'));
    assert.equal(blocked.ok, false);
  } finally {
    fs.rmSync(linkDir, { recursive: true, force: true });
  }

  const repo = initTempGitRepo();
  const env = new NodeExecutionEnv({ cwd: repo });

  // Invalid swarmId / memberName / leading-dash baseCommit rejected.
  assert.equal((await createOrReuseMemberWorktree({ env, envId: 'local', repoPath: repo, swarmId: '../evil', memberName: 'a' })).ok, false);
  assert.equal((await createOrReuseMemberWorktree({ env, envId: 'local', repoPath: repo, swarmId: 'sw_ok', memberName: '-bad' })).ok, false);
  assert.equal((await createOrReuseMemberWorktree({ env, envId: 'local', repoPath: repo, swarmId: 'sw_ok', memberName: 'ok', baseCommit: '--exec=x' })).ok, false);

  // Clean worktree with ahead === 0 removes both directory and branch on non-forced removal.
  const cleanWt = await createOrReuseMemberWorktree({ env, envId: 'local', repoPath: repo, swarmId: 'sw_clean', memberName: 'tidy' });
  assert.equal(cleanWt.ok, true);
  if (!cleanWt.ok) return;
  const cleanMember = {
    name: 'tidy',
    workspacePath: cleanWt.worktree.workspacePath,
    workspaceBranch: cleanWt.worktree.workspaceBranch,
    baseCommit: cleanWt.worktree.baseCommit,
  };
  const removedClean = await removeMemberWorktree({ env, envId: 'local', repoPath: repo, member: cleanMember, force: false });
  assert.equal(removedClean.ok, true);
  if (removedClean.ok) {
    assert.equal(removedClean.removed, true);
    assert.equal(removedClean.branchPreserved, false);
  }
  const branchCheck = execFileSync('git', ['branch', '--list', cleanMember.workspaceBranch], { cwd: repo, encoding: 'utf8' });
  assert.equal(branchCheck.trim(), '');

  // Force remove refuses a path outside <repo>/.worktrees/swarm-*.
  const outsideDir = initTempGitRepo();
  const refusedOutside = await removeMemberWorktree({
    env,
    envId: 'local',
    repoPath: repo,
    member: { name: 'evil', workspacePath: outsideDir, workspaceBranch: 'swarm/sw_x/evil', baseCommit: '' },
    force: true,
  });
  assert.equal(refusedOutside.ok, false);
  assert.equal(fs.existsSync(outsideDir), true);

  // .worktrees symlink rejected.
  const symRepo = initTempGitRepo();
  const symEnv = new NodeExecutionEnv({ cwd: symRepo });
  const symTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-wt-sym-'));
  reposToClean.push(symTarget);
  fs.symlinkSync(symTarget, path.join(symRepo, '.worktrees'));
  const refusedSym = await createOrReuseMemberWorktree({ env: symEnv, envId: 'local', repoPath: symRepo, swarmId: 'sw_sym', memberName: 'alpha' });
  assert.equal(refusedSym.ok, false);
});

test('G7: remote worktree create and remove re-check .worktrees and target path symlinks', async () => {
  upsertEnvironment({
    id: 'remote-wt-g7',
    name: 'RemoteWT',
    description: '',
    host: '127.0.0.1',
    port: 22,
    user: 'ubuntu',
    cwd: '/srv/wt-repo',
    enabled: true,
    readOnly: false,
  });

  const makeRemoteEnv = (opts: {
    symlinkPaths?: string[];
    symlinkErrorPaths?: string[];
  }) => {
    const symlinkPaths = new Set(opts.symlinkPaths ?? []);
    const symlinkErrorPaths = new Set(opts.symlinkErrorPaths ?? []);
    const commands: string[][] = [];
    const env = {
      async exec(args: string[], opts?: { onOutput?: (text: string, ctx: unknown, info: { stream: string }) => void }) {
        commands.push(args);
        const emit = (text: string) => opts?.onOutput?.(text, undefined, { stream: 'stdout' });
        if (args[0] === 'test' && args[1] === '-L') {
          const target = args[2] ?? '';
          if (symlinkErrorPaths.has(target)) {
            return { ok: false, error: new Error('ssh probe failed') };
          }
          return {
            ok: true,
            value: { exitCode: symlinkPaths.has(target) ? 0 : 1 },
          };
        }
        if (args[0] === 'git') {
          if (args.includes('rev-parse') && args.includes('--show-toplevel')) {
            emit('/srv/wt-repo\n');
            return { ok: true, value: { exitCode: 0 } };
          }
          if (args.includes('rev-parse') && args.includes('HEAD')) {
            emit('abc1234\n');
            return { ok: true, value: { exitCode: 0 } };
          }
          if (args.includes('rev-list')) {
            emit('0\n');
            return { ok: true, value: { exitCode: 0 } };
          }
        }
        return { ok: true, value: { exitCode: 0 } };
      },
    };
    return { env: env as any, commands };
  };

  const wtDir = '/srv/wt-repo/.worktrees';
  const wtPath = '/srv/wt-repo/.worktrees/swarm-sw_g7-alpha';
  const member = { name: 'alpha', workspacePath: wtPath, workspaceBranch: 'swarm/sw_g7/alpha', baseCommit: 'abc1234' };

  const dirSym = makeRemoteEnv({ symlinkPaths: [wtDir] });
  const r1 = await removeMemberWorktree({ env: dirSym.env, envId: 'remote-wt-g7', repoPath: '/srv/wt-repo', member, force: true });
  assert.equal(r1.ok, false);
  assert.equal(dirSym.commands.some((c) => c.includes('worktree') && c.includes('remove')), false);

  const targetSym = makeRemoteEnv({ symlinkPaths: [wtPath] });
  const r2 = await removeMemberWorktree({ env: targetSym.env, envId: 'remote-wt-g7', repoPath: '/srv/wt-repo', member, force: true });
  assert.equal(r2.ok, false);
  assert.equal(targetSym.commands.some((c) => c.includes('worktree') && c.includes('remove')), false);

  const probeErr = makeRemoteEnv({ symlinkErrorPaths: [wtPath] });
  const r3 = await removeMemberWorktree({ env: probeErr.env, envId: 'remote-wt-g7', repoPath: '/srv/wt-repo', member, force: true });
  assert.equal(r3.ok, false);
  assert.equal(probeErr.commands.some((c) => c.includes('worktree') && c.includes('remove')), false);

  const createTargetSym = makeRemoteEnv({ symlinkPaths: [wtPath] });
  const c1 = await createOrReuseMemberWorktree({ env: createTargetSym.env, envId: 'remote-wt-g7', repoPath: '/srv/wt-repo', swarmId: 'sw_g7', memberName: 'alpha' });
  assert.equal(c1.ok, false);

  const clean = makeRemoteEnv({});
  const r4 = await removeMemberWorktree({ env: clean.env, envId: 'remote-wt-g7', repoPath: '/srv/wt-repo', member, force: true });
  assert.equal(r4.ok, true);
  assert.equal(clean.commands.some((c) => c.includes('worktree') && c.includes('remove')), true);
});

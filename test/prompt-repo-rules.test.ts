import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Extension } from '@earendil-works/pi-durable';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-repo-rules-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-repo-rules-data-'));
const emptyRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-repo-rules-cwd-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_BOT_TEST = '1';

const { agentsPromptCache } = await import('../src/domain/agents-md.js');
const { renderPrompt } = await import('../src/prompts/render.js');
const { buildAcpPlatformSystemPrompt } = await import('../src/runtime/acp-platform-prompt.js');
const { buildThreadInstructions } = await import('../src/runtime/thread-instructions.js');
import type { AcpBridgeSessionKind } from '../src/runtime/acp-platform-bridge/types.js';
import type { DomainStore } from '../src/domain/store.js';
import type { BotConfig } from '../src/domain/types.js';
import type { ThreadInstructionContext } from '../src/runtime/thread-instructions.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOTS = path.join(REPO_ROOT, 'test/__snapshots__/prompts');

const EXPECTED_RULE =
  '在某个仓库里改代码或做 review 前，先读该仓库根目录和相关子目录的 `AGENTS.md` / `CLAUDE.md`；换仓库时重新读。';

const ALL_ACP_SESSION_KINDS: readonly AcpBridgeSessionKind[] = [
  'dm',
  'assignment',
  'subagent',
  'routine',
  'swarm',
  'swarm_coordinator',
];

const ALL_NATIVE_THREADS: ReadonlyArray<{ label: string; thread: ThreadInstructionContext }> = [
  { label: 'dm', thread: { kind: 'dm', title: 'Main', depth: 0 } },
  { label: 'assignment', thread: { kind: 'task', title: 'Task', depth: 1, taskId: 't_1' } },
  { label: 'subagent', thread: { kind: 'task', title: 'Subagent', depth: 1, taskId: 'sa_1' } },
  { label: 'routine', thread: { kind: 'task', title: 'Routine', depth: 1, taskId: 'sched:r_1' } },
  {
    label: 'swarm',
    thread: { kind: 'task', title: 'dev', depth: 1, taskId: 'sw:sw_1:dev', parentName: '' },
  },
  {
    label: 'swarm_coordinator',
    thread: { kind: 'task', title: 'Swarm 协调者：T', depth: 0, taskId: 'swc:sw_1' },
  },
];

function countOccurrences(text: string, needle: string): number {
  return needle ? text.split(needle).length - 1 : 0;
}

function extractTagBlock(text: string, tag: string): string {
  const match = new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`).exec(text);
  assert.ok(match, `missing <${tag}> block`);
  return match[1]!;
}

after(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(emptyRepo, { recursive: true, force: true });
});

test('kernel/repo-rules matches the approved rule text verbatim', () => {
  assert.equal(renderPrompt('kernel/repo-rules'), EXPECTED_RULE);
});

test('native instructions include the repo rules line exactly once across all session kinds, even without workspace rules or tools', () => {
  assert.equal(agentsPromptCache.promptFor(emptyRepo), undefined, 'fixture cwd must have no AGENTS.md / CLAUDE.md');

  const bot = { id: 'bot-native-1', name: 'NativeBot' } as BotConfig;
  const facts = { peers: '', remote: '' };
  const withTools = [
    {
      name: 'fs',
      tools: [
        { name: 'read', description: 'read file' },
        { name: 'report_to_user', description: 'report' },
      ],
    },
  ] as unknown as Extension[];

  for (const { label, thread } of ALL_NATIVE_THREADS) {
    for (const [variant, extensions] of [
      ['no-tools', [] as Extension[]],
      ['with-tools', withTools],
    ] as const) {
      const instructions = buildThreadInstructions({
        bot,
        thread,
        extensions,
        cwd: emptyRepo,
        facts,
      });
      assert.equal(
        countOccurrences(instructions, EXPECTED_RULE),
        1,
        `native ${label} (${variant}) must contain repo rule exactly once`,
      );
      const guidelines = extractTagBlock(instructions, 'guidelines');
      assert.equal(
        countOccurrences(guidelines, EXPECTED_RULE),
        1,
        `native ${label} (${variant}) must place repo rule inside <guidelines>`,
      );
      const ruleAt = guidelines.indexOf(EXPECTED_RULE);
      const convAt = guidelines.indexOf('## 对话对象');
      assert.ok(convAt > ruleAt, `native ${label} (${variant}) must place repo rule before ## 对话对象`);
    }
  }
});

test('ACP system prompts include the repo rules line exactly once across all session kinds', () => {
  const bot = { id: 'bot-acp-1', name: 'AcpBot', acpAgentId: 'codex' } as BotConfig;
  const store = {
    readSoul: () => '',
    listBots: () => [bot],
    getBot: () => bot,
  } as unknown as DomainStore;

  for (const sessionKind of ALL_ACP_SESSION_KINDS) {
    const prompt = buildAcpPlatformSystemPrompt({
      bot,
      store,
      sessionKind,
      ...(sessionKind === 'assignment' ? { taskId: 't_1', fromBotId: 'bot-owner' } : {}),
      ...(sessionKind === 'subagent' ? { taskId: 'sa_1' } : {}),
      ...(sessionKind === 'routine' ? { taskId: 'sched:r_1' } : {}),
      ...(sessionKind === 'swarm' ? { taskId: 'sw:sw_1:dev', parentName: '' } : {}),
      ...(sessionKind === 'swarm_coordinator' ? { taskId: 'swc:sw_1', threadTitle: 'Swarm 协调者：T' } : {}),
    });
    assert.equal(
      countOccurrences(prompt, EXPECTED_RULE),
      1,
      `ACP ${sessionKind} must contain repo rule exactly once`,
    );
    const rules = extractTagBlock(prompt, 'platform-rules');
    assert.equal(
      countOccurrences(rules, `- ${EXPECTED_RULE}`),
      1,
      `ACP ${sessionKind} must list repo rule as a bullet inside <platform-rules>`,
    );
  }
});

test('all prompt snapshots include the repo rules line exactly once', () => {
  for (const scenario of ['assistant-dm', 'dev-dm', 'subagent', 'work-order', 'routine']) {
    const snapshot = fs.readFileSync(path.join(SNAPSHOTS, `${scenario}.txt`), 'utf8');
    assert.equal(
      countOccurrences(snapshot, EXPECTED_RULE),
      1,
      `snapshot ${scenario} must contain repo rule exactly once`,
    );
  }
});

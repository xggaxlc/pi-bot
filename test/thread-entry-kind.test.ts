import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { EntryRecord } from '@earendil-works/pi-durable';
import {
  THREAD_ENTRY_KIND_FLAGS,
  THREAD_ENTRY_KINDS,
  isThreadEntryKind,
  type ThreadEntryKind,
} from '../src/contracts/thread.js';
import { formatThreadEntry, isHiddenInternalEntry } from '../src/runtime/live-view-entries.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA_MODEL = path.join(ROOT, 'docs/architecture/data-model.md');

/** Document / harness kinds that are not ThreadEntry.kind. */
const NOT_THREAD_ENTRY_KINDS = new Set([
  'app.thread',
  'app.memory.snapshot',
  'app.memory.distill',
  'app.memory.distill-dm',
  'app.skills.snapshot',
  'app.thread-index',
  'app.todos',
  'app.assignment',
  'app.routine',
  'app.followup',
  'app.work',
  'pi.live',
  'pi.agent',
  'pi.generation',
  'pi.inbox',
  'pi.codemode.',
  'pi.codemode.models.',
]);

function namesFromKindTable(markdown: string): string[] {
  const start = markdown.indexOf('## Entry kinds');
  assert.ok(start >= 0);
  const rest = markdown.slice(start);
  const end = rest.search(/\n## /);
  const section = end === -1 ? rest : rest.slice(0, end);
  const names: string[] = [];
  for (const line of section.split('\n')) {
    const match = line.match(/^\| `([a-z0-9.-]+)` \|/);
    if (match) names.push(match[1]!);
  }
  return names;
}

function collectSrcKindLiterals(): string[] {
  const found = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts')) continue;
      const text = fs.readFileSync(full, 'utf8');
      for (const match of text.matchAll(/['"]((?:app|pi)\.[a-z0-9.-]+)['"]/g)) {
        found.add(match[1]!);
      }
    }
  };
  walk(path.join(ROOT, 'src'));
  return [...found].sort();
}

const deps = {
  attachmentsFor: () => undefined,
  markAttachmentHidden: () => undefined,
  decisionOf: () => undefined,
  secretRequestOf: () => undefined,
  extCardOf: () => undefined,
  dispatchToolName: 'assign_task',
};

function record(kind: string, extra: Partial<EntryRecord> = {}): EntryRecord {
  return {
    id: '1',
    conversationId: 1,
    kind,
    ...extra,
  } as EntryRecord;
}

test('THREAD_ENTRY_KINDS is derived from the ThreadEntryKind union', () => {
  const keys = Object.keys(THREAD_ENTRY_KIND_FLAGS) as ThreadEntryKind[];
  assert.deepEqual([...keys].sort(), [...THREAD_ENTRY_KINDS].sort());
  for (const key of keys) assert.equal(isThreadEntryKind(key), true);
  assert.equal(isThreadEntryKind('app.not-a-real-kind'), false);
  assert.equal(isThreadEntryKind('app.thread'), false);
});

test('data-model entry kind table locks ThreadEntryKind', () => {
  const markdown = fs.readFileSync(DATA_MODEL, 'utf8');
  const documented = namesFromKindTable(markdown);
  assert.deepEqual([...documented].sort(), [...THREAD_ENTRY_KINDS].sort());
});

test('src write/format kind literals are in the union or explicitly not ThreadEntry kinds', () => {
  const missing: string[] = [];
  for (const kind of collectSrcKindLiterals()) {
    if (NOT_THREAD_ENTRY_KINDS.has(kind)) continue;
    // Ignore prompt/event XML names and similar non-entry tokens if any slip through
    if (!kind.startsWith('app.') && !kind.startsWith('pi.')) continue;
    if (!isThreadEntryKind(kind)) missing.push(kind);
  }
  assert.deepEqual(missing, [], `add these to ThreadEntryKind (or the denylist if they are not entries): ${missing.join(', ')}`);
});

test('hidden kinds stay in the union even though formatThreadEntry does not project them', () => {
  for (const kind of ['app.work-answer', 'app.secret-answer', 'app.approval-resume', 'app.ext-action-reply'] as const) {
    assert.equal(isThreadEntryKind(kind), true);
    assert.equal(isHiddenInternalEntry({ kind }), true);
    assert.equal(formatThreadEntry(record(kind, { data: { at: 1 } }), deps), undefined);
  }
  assert.equal(isHiddenInternalEntry({ kind: 'app.scheduled-report', data: { wake: true } }), true);
  assert.equal(formatThreadEntry(record('app.scheduled-report', { data: { wake: true } }), deps), undefined);
  assert.equal(formatThreadEntry(record('app.bot-file-removed', { data: { targetEntryId: '9', index: 0 } }), deps), undefined);
});

test('unknown kinds degrade without throwing (same as before: no model → omitted; with model → role path)', () => {
  assert.doesNotThrow(() => {
    assert.equal(formatThreadEntry(record('app.future-unknown-kind'), deps), undefined);
  });
  const projected = formatThreadEntry(
    record('app.future-unknown-kind', {
      model: [
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'hello' }],
          stopReason: 'stop',
        },
      ] as never,
    }),
    deps,
  );
  assert.ok(projected);
  assert.equal(projected!.role, 'assistant');
  assert.equal(projected!.text, 'hello');
  assert.equal((projected!.kind as string), 'app.future-unknown-kind');
});

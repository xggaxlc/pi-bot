import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  PLATFORM_EVENT_TYPE_FLAGS,
  PLATFORM_EVENT_TYPES,
  SESSION_STREAM_EVENT_TYPE_FLAGS,
  SESSION_STREAM_EVENT_TYPES,
  type PlatformEventType,
  type SessionStreamEventType,
} from '../src/contracts/platform-events.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const DOC = path.join(ROOT, 'docs/architecture/backend-structure.md');

function namesFromTable(section: string): string[] {
  const names: string[] = [];
  for (const line of section.split(/\n/)) {
    const match = line.match(/^\| `([a-z_]+)` \|/);
    if (match) names.push(match[1]!);
  }
  return names;
}

function sectionAfter(markdown: string, heading: string): string {
  const start = markdown.indexOf(heading);
  assert.ok(start >= 0, `missing heading: ${heading}`);
  const after = markdown.slice(start + heading.length);
  const next = after.search(/\n##[\s#]/);
  return next === -1 ? after : after.slice(0, next);
}

test('PLATFORM_EVENT_TYPES is derived from PlatformEvent (flags satisfy the union)', () => {
  const keys = Object.keys(PLATFORM_EVENT_TYPE_FLAGS) as PlatformEventType[];
  assert.deepEqual([...keys].sort(), [...PLATFORM_EVENT_TYPES].sort());
  for (const key of keys) assert.equal(PLATFORM_EVENT_TYPE_FLAGS[key], true);
});

test('docs SSE tables lock PlatformEvent types and keep session stream names separate', () => {
  const markdown = fs.readFileSync(DOC, 'utf8');
  const session = namesFromTable(sectionAfter(markdown, '### 会话流 typenames'));
  const global = namesFromTable(sectionAfter(markdown, '### 全局事件'));
  assert.deepEqual([...session].sort(), [...SESSION_STREAM_EVENT_TYPES].sort());
  assert.deepEqual([...global].sort(), [...PLATFORM_EVENT_TYPES].sort());
  const overlap = session.filter((name) => (PLATFORM_EVENT_TYPE_FLAGS as Record<string, true>)[name]);
  assert.deepEqual(overlap, [], 'session stream typenames must not appear in PlatformEvent');
  for (const name of SESSION_STREAM_EVENT_TYPES) {
    assert.equal(SESSION_STREAM_EVENT_TYPE_FLAGS[name as SessionStreamEventType], true);
  }
});

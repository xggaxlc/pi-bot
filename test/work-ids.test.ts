import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  ASSIGN_PREFIX,
  REPORT_COPY_PREFIX,
  REPORT_PREFIX,
  assignRequestId,
  isHandoffRequest,
  reportCopyRequestId,
  reportRequestId,
} from '../src/runtime/work-ids.js';

const ROOT = path.resolve(import.meta.dirname, '..');

/** Comments talk about `assign:`; only code counts for the single-definition rule. */
const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

test('the three request ids are the literals the base already stores', () => {
  // These strings are idempotency keys in the base: a second submit with the same id returns the first (dead)
  // submission, so changing one character silently breaks task hand-offs and reports.
  assert.equal(assignRequestId('tabc'), 'assign:tabc');
  assert.equal(reportRequestId('tabc'), 'report:tabc');
  assert.equal(reportCopyRequestId('tabc'), 'report-copy:tabc');
  assert.equal(ASSIGN_PREFIX, 'assign:');
  assert.equal(REPORT_PREFIX, 'report:');
  assert.equal(REPORT_COPY_PREFIX, 'report-copy:');
});

test('nothing else in src/ builds them by hand', () => {
  const offenders: string[] = [];
  for (const file of sourceFiles(path.join(ROOT, 'src'))) {
    if (file.endsWith(path.join('runtime', 'work-ids.ts'))) continue; // the one definition
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    // A hand-built id is either a template (`assign:${id}`) or a quoted prefix; the helpers are neither.
    if (/[`'"]assign:|[`'"]report:|[`'"]report-copy:/.test(code)) {
      offenders.push(path.relative(ROOT, file));
    }
  }
  assert.deepEqual(offenders, [], 'request ids are built only in work-ids.ts');
});

test('only a hand-off is a hand-off: report: and report-copy: must never match', () => {
  // D42's core invariant: `report:` / `report-copy:` are replies that must be replayed, not work to close.
  assert.equal(isHandoffRequest(assignRequestId('tabc')), true);
  assert.equal(isHandoffRequest(reportRequestId('tabc')), false);
  assert.equal(isHandoffRequest(reportCopyRequestId('tabc')), false);
  assert.equal(isHandoffRequest(undefined), false, 'a submission without a request id is not a hand-off');
  assert.equal(isHandoffRequest('report-copy:tabc'), false, 'a copy is not a hand-off either');
  assert.equal(isHandoffRequest('assign'), false, 'a bare prefix without the colon is not an id');
});

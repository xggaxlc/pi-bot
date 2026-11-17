import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';

// `~/.agents/skills` goes through `os.homedir()`, which follows `$HOME` at call time, so both roots live in
// a scratch directory and this test never touches the machine's real skills (same pattern as skills.test.ts).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-skills-cache-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-skills-cache-home-'));
process.env.PI_BOT_DATA = data;
process.env.HOME = home;
process.env.PI_BOT_BUILTIN_SKILLS_DIR = path.join(home, 'empty-builtin-skills');
process.env.PI_BOT_NO_SERVE = '1';

const { SkillIndexCache } = await import('../src/domain/skills-cache.js');
const { botSkillsDir } = await import('../src/config.js');

const botId = 'cache-bot';
const privateRoot = botSkillsDir(botId);
const sharedRoot = path.join(home, '.agents', 'skills');

const cache = new SkillIndexCache();
const skillFile = (root: string, dirName: string) => path.join(root, dirName, 'SKILL.md');

function writeSkill(root: string, dirName: string, description: string) {
  const dir = path.join(root, dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    ['---', `name: ${dirName}`, `description: ${description}`, '---', '', `# ${dirName}`, '正文'].join('\n'),
    'utf-8',
  );
}

/**
 * Rewrite one SKILL.md and make sure its mtime really moved: mtime granularity is the filesystem's (1s on
 * network shares), so a fast rewrite could otherwise look unchanged to the cache key.
 */
function rewriteSkill(root: string, dirName: string, description: string) {
  const file = skillFile(root, dirName);
  const before = fs.statSync(file).mtimeMs;
  writeSkill(root, dirName, description);
  if (fs.statSync(file).mtimeMs === before) {
    const next = new Date(Date.now() + 2000);
    fs.utimesSync(file, next, next);
  }
}

const names = () =>
  cache
    .indexFor(botId)
    .map((skill) => skill.name)
    .sort();

/** Count SKILL.md reads: a cache hit must not read any file, only stat it. */
function countSkillReads() {
  const original = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = ((file: fs.PathOrFileDescriptor, ...rest: never[]) => {
    if (String(file).endsWith(`${path.sep}SKILL.md`)) reads += 1;
    return (original as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.readFileSync;
  return { reads: () => reads, stop: () => (fs.readFileSync = original) };
}

beforeEach(() => {
  // Each test builds its own skill tree; the cache is process-wide, so both are reset together.
  fs.rmSync(privateRoot, { recursive: true, force: true });
  fs.rmSync(sharedRoot, { recursive: true, force: true });
  cache.clear();
});

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('an unchanged disk is scanned once: the second indexFor reads no SKILL.md', () => {
  writeSkill(privateRoot, 'alpha', '私有的 alpha。');
  writeSkill(privateRoot, 'beta', '私有的 beta。');
  writeSkill(sharedRoot, 'gamma', '共享的 gamma。');

  const counter = countSkillReads();
  try {
    assert.deepEqual(names(), ['alpha', 'beta', 'gamma']);
    assert.equal(counter.reads(), 3, 'the cold scan reads each SKILL.md exactly once');
    const scans = cache.scanCount();

    assert.deepEqual(names(), ['alpha', 'beta', 'gamma'], 'same answer from the cache');
    assert.equal(counter.reads(), 3, 'no readFile on the second call');
    assert.equal(cache.scanCount(), scans, 'and no rescan either');

    // Still no readFile when only the shared root is asked for again through the catalog.
    assert.equal(cache.catalogFor(botId).counts.indexVisible, 3);
    assert.equal(counter.reads(), 3, 'the catalog path is cached too');
  } finally {
    counter.stop();
  }
});

test('editing a SKILL.md description shows up on the next indexFor', () => {
  writeSkill(privateRoot, 'alpha', '旧描述。');
  assert.equal(
    cache.indexFor(botId).find((skill) => skill.name === 'alpha')?.description,
    '旧描述。',
  );

  rewriteSkill(privateRoot, 'alpha', '新描述，比旧的长一点。');
  assert.equal(
    cache.indexFor(botId).find((skill) => skill.name === 'alpha')?.description,
    '新描述，比旧的长一点。',
    'the mtime check invalidates that root',
  );
});

test('adding and removing skill directories changes the index', () => {
  writeSkill(privateRoot, 'alpha', '私有的 alpha。');
  assert.deepEqual(names(), ['alpha']);

  writeSkill(privateRoot, 'beta', '新加的 beta。');
  assert.deepEqual(names(), ['alpha', 'beta'], 'a new directory appears');

  fs.rmSync(path.join(privateRoot, 'alpha'), { recursive: true, force: true });
  assert.deepEqual(names(), ['beta'], 'a removed directory disappears');

  // A directory that gains a SKILL.md later: the root's own mtime does not change, the entry stamp does.
  fs.mkdirSync(path.join(privateRoot, 'late'), { recursive: true });
  assert.deepEqual(names(), ['beta'], 'a directory without SKILL.md is not a skill');
  fs.writeFileSync(skillFile(privateRoot, 'late'), ['---', 'name: late', 'description: 迟到的技能。', '---', ''].join('\n'), 'utf-8');
  assert.deepEqual(names(), ['beta', 'late'], 'creating SKILL.md inside an existing directory is picked up');

  // The whole root going away must not leave its skills behind.
  writeSkill(sharedRoot, 'gamma', '共享的 gamma。');
  fs.rmSync(privateRoot, { recursive: true, force: true });
  assert.deepEqual(names(), ['gamma'], 'a missing root contributes nothing');
});

test('a private skill still wins over the shared skill of the same name', () => {
  writeSkill(privateRoot, 'dup', '私有的 dup。');
  writeSkill(sharedRoot, 'dup', '共享的 dup。');
  writeSkill(sharedRoot, 'only-shared', '只共享的技能。');

  const index = cache.indexFor(botId);
  const dup = index.filter((skill) => skill.name === 'dup');
  assert.equal(dup.length, 1, 'the name is resolved once');
  assert.equal(dup[0].source, 'bot');
  assert.equal(dup[0].description, '私有的 dup。');
  assert.equal(dup[0].dir, path.join(privateRoot, 'dup'));

  const catalog = cache.catalogFor(botId);
  assert.deepEqual(
    catalog.private.map((entry) => ({ name: entry.name, overridesShared: entry.overridesShared })),
    [{ name: 'dup', overridesShared: true }],
  );
  assert.deepEqual(
    catalog.shared.map((entry) => ({ name: entry.name, overriddenBy: entry.overriddenBy })),
    [
      { name: 'dup', overriddenBy: 'dup' },
      { name: 'only-shared', overriddenBy: undefined },
    ],
  );
  assert.deepEqual(catalog.counts, { private: 1, shared: 2, indexVisible: 2 });
});

test('a same-size rewrite that keeps mtime is not noticed (the cache key is mtimeMs:size by contract)', () => {
  const file = skillFile(privateRoot, 'alpha');
  const descriptionOf = () => cache.indexFor(botId).find((skill) => skill.name === 'alpha')?.description;
  writeSkill(privateRoot, 'alpha', 'old-desc-aaaa');
  // Pin mtime to a whole millisecond so a Date round-trip restores it exactly (Date has no sub-ms part).
  const pinnedAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
  fs.utimesSync(file, pinnedAt, pinnedAt);
  assert.equal(descriptionOf(), 'old-desc-aaaa');
  const before = fs.statSync(file);

  // Same byte length, then restore the original timestamps: mtimeMs and size match the cached key exactly.
  writeSkill(privateRoot, 'alpha', 'new-desc-bbbb');
  fs.utimesSync(file, before.atime, before.mtime);
  const after = fs.statSync(file);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);

  const counter = countSkillReads();
  try {
    const scans = cache.scanCount();
    assert.equal(descriptionOf(), 'old-desc-aaaa', 'cache hit: the stale description is the documented limit');
    assert.equal(counter.reads(), 0, 'no SKILL.md read');
    assert.equal(cache.scanCount(), scans, 'no rescan');

    // Moving mtime forward invalidates the key.
    const next = new Date(before.mtimeMs + 5000);
    fs.utimesSync(file, next, next);
    assert.equal(descriptionOf(), 'new-desc-bbbb', 'mtime moved: rescanned');
    assert.equal(cache.scanCount(), scans + 1);

    // Changing the byte length invalidates it too, even with mtime pinned back.
    const pinned = fs.statSync(file);
    writeSkill(privateRoot, 'alpha', 'new-desc-longer');
    fs.utimesSync(file, pinned.atime, pinned.mtime);
    assert.equal(descriptionOf(), 'new-desc-longer', 'size changed: rescanned');
  } finally {
    counter.stop();
  }
});

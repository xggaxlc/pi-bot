import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Every config file the platform reads on the request path lives in this throwaway data dir.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-config-cache-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_TEST = '1';
process.env.PI_BOT_NO_SERVE = '1';

const { PATHS, botDir } = await import('../src/config.js');
const { DomainStore } = await import('../src/domain/store.js');
const { resolveSettings, writeGlobalSettings, readGlobalSettings } = await import('../src/domain/settings.js');
const { loadSecurityPolicy, saveSecurityPolicy } = await import('../src/domain/security.js');
const { loadAcpConfig, saveAcpConfig } = await import('../src/domain/acp-config.js');
const { FileStampCache, fileStamp } = await import('../src/domain/file-cache.js');
const loadSettingsModule = () => import('../src/domain/settings.js');
const loadCompactionModule = () => import('../src/domain/compaction.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

const botYamlPath = (botId: string) => path.join(botDir(botId), 'bot.yaml');

/**
 * Replace one exact substring in a file, keeping the byte length (so `size` alone cannot tell the edit apart).
 *
 * `mtime`/`ctime` resolution is the filesystem's and the kernel clock's tick is coarser than this test, so a rewrite
 * that lands on the same tick would leave the stamp identical — the same documented limit `skills-cache.test.ts`
 * works around. If that happens the helper pushes `mtime` forward, which keeps the assertion ("the edit is seen")
 * deterministic without pretending the cache key is finer than the clock.
 */
function editInPlace(file: string, from: string, to: string): void {
  assert.equal(from.length, to.length, 'this helper only does same-length edits');
  const before = fs.readFileSync(file, 'utf-8');
  assert.ok(before.includes(from), `expected ${from} in ${file}`);
  const stampBefore = fileStamp(file);
  fs.writeFileSync(file, before.replace(from, to));
  // Coarse filesystems (HFS+ and anything with 1s stamps) can rewrite in place without moving the stamp.
  // Pushing mtime forward hides that limit so this test stays about "a stamp change is seen". It is not what
  // production writers do, and it is not a claim that a same-second in-place edit is always visible.
  if (fileStamp(file) === stampBefore) {
    const next = new Date(Date.now() + 2000);
    fs.utimesSync(file, next, next);
  }
}

// ------------------------------------------------------------------ bot.yaml

test('a hand edit of bot.yaml is visible to the next getBot() — no restart', () => {
  const store = new DomainStore();
  const bot = store.createBot({ name: 'HandEdit' });
  const file = botYamlPath(bot.id);

  // Prime the cache with the value that is about to be replaced.
  assert.equal(store.getBot(bot.id)?.name, 'HandEdit');
  const parses = store.botYamlParseCount();

  // Same byte length, straight to disk: nothing invalidates the cache but the file's own stamp.
  editInPlace(file, 'name: HandEdit', 'name: HandEdix');

  assert.equal(store.getBot(bot.id)?.name, 'HandEdix', 'the contract: a hand edit needs no restart');
  assert.ok(store.botYamlParseCount() > parses, 'the stale parse must have been dropped, not reused');
  assert.equal(store.listBots().find((entry) => entry.id === bot.id)?.name, 'HandEdix');
});

test('the stamp carries the inode: a rewrite with identical mtime and size is still seen', () => {
  const store = new DomainStore();
  const bot = store.createBot({ name: 'KeepStamp' });
  const file = botYamlPath(bot.id);

  // Park the file on a whole second first, so both sides of the comparison have an exact, reproducible mtime.
  const fixed = new Date(Math.floor(Date.now() / 1000) * 1000 + 5000);
  fs.utimesSync(file, fixed, fixed);
  assert.equal(store.getBot(bot.id)?.name, 'KeepStamp', 'prime the cache with the parked file');
  const stampBefore = fileStamp(file);
  // `mtimeMs:size` is exactly the key `skills-cache.ts` uses; this is what it would compare.
  const weakKey = () => `${fs.statSync(file).mtimeMs}:${fs.statSync(file).size}`;
  const weakBefore = weakKey();

  // What `writeYaml` does (temp file + rename), with the mtime carried over on purpose.
  const replacement = fs.readFileSync(file, 'utf-8').replace('name: KeepStamp', 'name: KeepStamq');
  assert.equal(replacement.length, fs.readFileSync(file).length, 'same byte length on purpose');
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, replacement);
  fs.utimesSync(tmp, fixed, fixed);
  assert.equal(`${fs.statSync(tmp).mtimeMs}:${fs.statSync(tmp).size}`, weakBefore, 'the weak key cannot tell them apart');
  fs.renameSync(tmp, file);
  assert.equal(weakKey(), weakBefore, 'after the rename the weak key still matches');
  assert.notEqual(fileStamp(file), stampBefore, 'the strong key sees the new inode/ctime');

  assert.equal(store.getBot(bot.id)?.name, 'KeepStamq');
});

test('listBots caches the bots/ listing but still sees a directory that appeared by hand', () => {
  const store = new DomainStore();
  const idBefore = store.readBotIds();
  assert.equal(store.getBot('hand-added'), undefined);
  const scans = store.botIdScanCount();

  fs.mkdirSync(botDir('hand-added'), { recursive: true });
  fs.writeFileSync(botYamlPath('hand-added'), 'name: Hand Added\ncreatedAt: 1\nupdatedAt: 1\n');

  assert.deepEqual(store.readBotIds().sort(), [...idBefore, 'hand-added'].sort());
  assert.equal(store.getBot('hand-added')?.name, 'Hand Added');
  assert.ok(store.botIdScanCount() > scans, 'the directory listing must be re-read after it changed');
});

test('a save through the store wins over the cached parse in the same millisecond', () => {
  // `writeYaml` is temp + rename, so the inode moves and this stays green even if `invalidate()` is deleted.
  // The call itself is locked by the writer table at the bottom of this file.
  const store = new DomainStore();
  const bot = store.createBot({ name: 'FastSaveA' });
  assert.equal(store.getBot(bot.id)?.name, 'FastSaveA');

  store.saveBot({ ...store.requireBot(bot.id), name: 'FastSaveB' });
  assert.equal(store.getBot(bot.id)?.name, 'FastSaveB');
  store.saveBot({ ...store.requireBot(bot.id), name: 'FastSaveC' });
  assert.equal(store.getBot(bot.id)?.name, 'FastSaveC');
});

test('deleteBot drops the cached entry: the bot is gone on the next read', () => {
  const store = new DomainStore();
  const bot = store.createBot({ name: 'GoingAway' });
  assert.ok(store.getBot(bot.id));
  store.deleteBot(bot.id);
  assert.equal(store.getBot(bot.id), undefined);
  assert.ok(!store.readBotIds().includes(bot.id));
});

test('each DomainStore keeps its own cache: a second instance never inherits the first one\'s parse', () => {
  const writer = new DomainStore();
  const bot = writer.createBot({ name: 'Shared' });
  assert.equal(writer.getBot(bot.id)?.name, 'Shared');

  const reader = new DomainStore();
  assert.equal(reader.getBot(bot.id)?.name, 'Shared');
  assert.equal(reader.botYamlParseCount(), 1, 'the reader parsed bot.yaml itself');

  writer.saveBot({ ...writer.requireBot(bot.id), name: 'SharedNext' });
  assert.equal(reader.getBot(bot.id)?.name, 'SharedNext', 'a fresh stat sees the write from the other instance');
});

test('getBot hands out a private copy: mutating the result does not poison the next read', () => {
  const store = new DomainStore();
  const bot = store.createBot({ name: 'CopySafe', plugins: { add: ['shell'] } });
  const first = store.getBot(bot.id)!;
  first.name = 'Mutated';
  first.plugins!.add!.push('web');

  const second = store.getBot(bot.id)!;
  assert.equal(second.name, 'CopySafe');
  assert.deepEqual(second.plugins, { add: ['shell'] });
});

// ------------------------------------------------------------------ settings.yaml

test('a hand edit of settings.yaml is visible to the next resolveSettings()', () => {
  const store = new DomainStore();
  const bot = store.createBot({ name: 'SettingsBot' });
  writeGlobalSettings({ 'runtime.maxTurns': 111 });
  assert.equal(resolveSettings(bot.id).values['runtime.maxTurns'], 111);

  editInPlace(PATHS.settings, 'runtime.maxTurns: 111', 'runtime.maxTurns: 222');
  assert.equal(resolveSettings(bot.id).values['runtime.maxTurns'], 222);
  assert.equal(readGlobalSettings()['runtime.maxTurns'], 222);
});

test('a saved global setting is visible immediately, even back-to-back in one millisecond', () => {
  // Same limit as the bot.yaml save above: rename changes the stamp, so this does not lock `invalidate()`.
  writeGlobalSettings({ 'runtime.concurrency': 3 });
  assert.equal(readGlobalSettings()['runtime.concurrency'], 3);
  writeGlobalSettings({ 'runtime.concurrency': 4 });
  assert.equal(readGlobalSettings()['runtime.concurrency'], 4);
});

test('a hand edit of bot.yaml overrides is visible to the next resolveSettings()', () => {
  const store = new DomainStore();
  const bot = store.createBot({ name: 'OverrideBot' });
  writeGlobalSettings({ 'runtime.maxTurns': 150 });
  assert.equal(resolveSettings(bot.id).values['runtime.maxTurns'], 150);

  const file = botYamlPath(bot.id);
  fs.writeFileSync(file, `${fs.readFileSync(file, 'utf-8')}overrides:\n  runtime:\n    maxTurns: 90\n`);
  assert.equal(resolveSettings(bot.id).values['runtime.maxTurns'], 90, 'a hand-written override applies');
});

// ------------------------------------------------------------------ security.yaml

test('a hand edit of security.yaml is visible to the next loadSecurityPolicy()', () => {
  saveSecurityPolicy({ preset: 'strict' });
  assert.equal(loadSecurityPolicy().preset, 'strict');

  // Same byte length as `preset: strict`, written in place: only the stamp can tell the two apart.
  editInPlace(PATHS.security, 'preset: strict', 'preset: open  ');
  assert.equal(loadSecurityPolicy().preset, 'open');

  saveSecurityPolicy({ preset: 'standard' });
  assert.equal(loadSecurityPolicy().preset, 'standard', 'a save is visible to the next read');
});

// ------------------------------------------------------------------ acp.json

test('a hand edit of acp.json is visible to the next loadAcpConfig()', () => {
  const file = path.join(data, 'hand-acp.json');
  saveAcpConfig({ acpAgents: { alpha: { command: 'alpha-cli', permissionMode: 'auto_allow', timeoutSec: 600, enabled: true } } }, file);
  assert.equal(loadAcpConfig(file).acpAgents?.alpha?.command, 'alpha-cli');

  fs.writeFileSync(file, JSON.stringify({ acpAgents: { alpha: { command: 'beta-cli' } } }, null, 2));
  assert.equal(loadAcpConfig(file).acpAgents?.alpha?.command, 'beta-cli');

  saveAcpConfig({ acpAgents: { gamma: { command: 'gamma-cli', permissionMode: 'auto_allow', timeoutSec: 600, enabled: true } } }, file);
  assert.equal(loadAcpConfig(file).acpAgents?.gamma?.command, 'gamma-cli');
  assert.equal(loadAcpConfig(file).acpAgents?.alpha, undefined, 'a save replaces what the previous read saw');
});

test('loadAcpConfig hands out a private copy (callers spread it and swap acpAgents)', () => {
  const file = path.join(data, 'copy-acp.json');
  saveAcpConfig({ acpAgents: { one: { command: 'one' } } }, file);
  const first = loadAcpConfig(file);
  first.acpAgents.one.command = 'tampered';
  delete first.acpAgents.one;
  assert.equal(loadAcpConfig(file).acpAgents?.one?.command, 'one');
});

// ------------------------------------------------------------------ the cache itself

test('FileStampCache: a hit skips the parser, a stamp change re-parses, invalidate forces one', () => {
  const file = path.join(data, 'stamp-probe.txt');
  let parses = 0;
  const cache = new FileStampCache<string>((target) => {
    parses += 1;
    return fs.readFileSync(target, 'utf-8');
  });

  assert.equal(cache.get(file), undefined, 'a missing file does not call the parser');
  assert.equal(parses, 0);
  assert.equal(cache.size(), 0, 'a miss is not cached');
  for (let i = 0; i < 200; i += 1) cache.get(path.join(data, `no-such-${i}.txt`));
  assert.equal(cache.size(), 0, 'random missing paths must not grow the map');

  fs.writeFileSync(file, 'one');
  assert.equal(cache.get(file), 'one');
  assert.equal(parses, 1);
  assert.equal(cache.get(file), 'one');
  assert.equal(parses, 1, 'the second read is a hit');
  assert.equal(cache.parseCount(), 1);

  fs.writeFileSync(file, 'two');
  assert.equal(cache.get(file), 'two');
  assert.equal(parses, 2);

  cache.invalidate(file);
  assert.equal(cache.get(file), 'two');
  assert.equal(parses, 3, 'invalidate drops the entry even when nothing on disk moved');

  fs.rmSync(file);
  assert.equal(cache.get(file), undefined);
  assert.equal(cache.size(), 0, 'a deleted file drops its entry instead of being stored as absent');
});

// ------------------------------------------------------------------ cross-module writers

/**
 * Every writer of a stamp-cached file has to invalidate in **that function**. A file-level regex is not enough:
 * `settings.ts` has three writers, and deleting one `invalidate` still left the pattern somewhere in the file.
 * The behavioural "same millisecond" tests above stay green without the call, because `writeYaml` is temp + rename
 * and the inode moves — deleting `invalidateSettingsCache()` and watching those assertions stay green is what
 * showed the hole. The rule is pinned on the call site. Stripping the call (the negative control below) turns
 * this red; the behavioural tests above it still pass.
 */
test('every writer of a stamp-cached file invalidates the cache it bypasses', async () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const stripComments = (source: string) =>
    source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  /** One function, one invalidation. The anchor is the function's opening, not the file. */
  const WRITERS: Array<{ file: string; anchor: string; write: string; invalidate: RegExp }> = [
    {
      file: 'src/domain/settings.ts',
      anchor: 'export function writeGlobalSettings',
      write: 'writeYaml(PATHS.settings',
      invalidate: /settingsYaml\.invalidate\(PATHS\.settings\)/,
    },
    {
      file: 'src/domain/settings.ts',
      anchor: 'export function writeModelCompaction',
      write: 'writeYaml(PATHS.settings',
      invalidate: /settingsYaml\.invalidate\(PATHS\.settings\)/,
    },
    {
      file: 'src/domain/settings.ts',
      anchor: 'export function writeBotOverrides',
      write: 'writeYaml(target',
      invalidate: /botYamlFile\.invalidate\(target\)/,
    },
    {
      file: 'src/domain/compaction.ts',
      anchor: 'export function saveCompactionSettings',
      write: 'writeYaml(PATHS.settings',
      invalidate: /invalidateSettingsCache\(\)/,
    },
    {
      file: 'src/domain/store/domain-store.ts',
      anchor: 'private writeBotConfig(',
      write: 'writeYaml(file',
      invalidate: /this\.botYaml\.invalidate\(file\)/,
    },
    {
      file: 'src/domain/security.ts',
      anchor: 'export function saveSecurityPolicy',
      write: 'writeYaml(PATHS.security',
      invalidate: /securityYaml\.invalidate\(PATHS\.security\)/,
    },
    {
      file: 'src/domain/acp-config.ts',
      anchor: 'export function saveAcpConfig',
      write: 'fs.renameSync(tmpPath, filePath)',
      invalidate: /acpConfigCache\.invalidate\(filePath\)/,
    },
  ];

  const functionBody = (source: string, anchor: string): string => {
    const start = source.indexOf(anchor);
    assert.ok(start >= 0, `writer ${anchor} is gone — point this guard at the function that replaced it`);
    const open = source.indexOf('{', start);
    assert.ok(open >= 0, `${anchor} has no body`);
    let depth = 0;
    for (let i = open; i < source.length; i += 1) {
      const ch = source[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(start, i + 1);
      }
    }
    throw new Error(`${anchor} body is not closed`);
  };

  for (const writer of WRITERS) {
    const code = stripComments(fs.readFileSync(path.join(repoRoot, writer.file), 'utf-8'));
    const body = functionBody(code, writer.anchor);
    assert.ok(body.includes(writer.write), `${writer.file} ${writer.anchor} no longer writes where this guard expects`);
    assert.match(body, writer.invalidate, `${writer.file} ${writer.anchor} writes a cached file without invalidating it`);
    // Negative control for the scanner itself: that same body with the call stripped must not match.
    const call = body.match(writer.invalidate);
    assert.ok(call, `${writer.anchor} invalidate call not found`);
    assert.doesNotMatch(body.replace(call[0], ''), writer.invalidate);
  }

  // The invalidation is also wired into the behaviour: a saved compaction policy is visible to the very next read
  // through `settings.ts` (it reads the same block through the cache).
  const settings = await loadSettingsModule();
  const compaction = await loadCompactionModule();
  settings.readGlobalSettings(); // warm the cache the foreign write has to bypass
  compaction.saveCompactionSettings({ ...compaction.DEFAULT_COMPACTION, reserveTokens: 31_000 });
  assert.equal(settings.readGlobalSettings()['compaction.triggerTokens'], 400_000, 'trigger is derived, not stored');
  assert.equal(settings.readGlobalSettings()['compaction.keepRecentTokens'], 20_000);
  compaction.saveCompactionSettings({ ...compaction.DEFAULT_COMPACTION, keepRecentTokens: 12_345 });
  assert.equal(settings.readGlobalSettings()['compaction.keepRecentTokens'], 12_345, 'the next read sees the save');
});

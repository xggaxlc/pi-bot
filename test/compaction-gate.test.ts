import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// In-process server + throwaway data dir; no listener, no network, no model call.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-compaction-gate-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { writeGlobalSettings } = await import('../src/domain/settings.js');
const { saveCompactionSettings } = await import('../src/domain/compaction.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');

const ctx = BACKGROUND_CONTEXT;
const bot = platform.store.createBot({ name: 'Gate', model: { provider: 'nope', modelId: 'nope' } });
const dm = await platform.ensureDmThread(bot.id);
const dmKey = String(dm.id);
const conversation = Number(dm.id);

/**
 * The window comes from the model catalog, which is the machine's `~/.pi/agent/models.json` — a test must not depend
 * on it, and the gate is about the *usage* comparison anyway, so the window is pinned here.
 */
const models = (platform as unknown as { models: { contextWindow(ref: unknown): number | undefined } }).models;
const realContextWindow = models.contextWindow.bind(models);
const pinWindow = (size: number | undefined) => {
  models.contextWindow = () => size;
};

/** One assistant response with provider-reported `usage`, exactly as the harness stores it. */
async function appendAssistant(tokens: number): Promise<void> {
  await platform.harnessInstance.commit(
    async (tx) =>
      tx.appendEntry(conversation, {
        kind: 'app.chat',
        data: { author: 'bot' },
        model: [{ role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input: tokens } }],
      } as never),
    ctx,
  );
}

/**
 * `allowThresholdCompaction` for the dm.
 *
 * Two knobs live in two places, and this mirrors what the app itself reads: the trigger comes from the settings
 * registry (`compaction.triggerTokens`, per-model overridable), the background head start from the older top-level
 * `compaction:` section of `settings.yaml` (`loadCompactionSettings()`), which `writeGlobalSettings` does not touch.
 */
async function gate(options: { trigger?: number; background?: number } = {}): Promise<boolean> {
  writeGlobalSettings({ 'compaction.triggerTokens': options.trigger ?? 400_000 });
  saveCompactionSettings({
    enabled: true,
    reserveTokens: 16384,
    keepRecentTokens: 20000,
    backgroundTokens: options.background ?? 0,
  });
  return platform.allowThresholdCompaction(dmKey);
}

after(async () => {
  models.contextWindow = realContextWindow;
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 验收 1
test('the gate reads the provider-reported usage the ring shows, not a message-body estimate', async () => {
  pinWindow(1_000_000);
  await appendAssistant(450_000);

  // Trigger 400k: nothing of the message body comes close, but the real prompt tokens are past the line.
  assert.equal(await gate(), true, '450k reported tokens are over a 400k trigger');

  // ...and the same conversation stays below when the trigger is raised above it, which is what makes the reading a
  // reading rather than a constant `true`.
  assert.equal(await gate({ trigger: 500_000 }), false, '450k is below a 500k trigger');
});

// ---------------------------------------------------------------- 验收 2
test('the background head start compares against the same number', async () => {
  pinWindow(1_000_000);

  // 300k < 400k - 32768 = 367232: no background compaction yet.
  await appendAssistant(300_000);
  assert.equal(await gate({ background: 32_768 }), false, 'still more than the head start below the line');

  // 380k > 367232: inside the head start, so a background compaction may begin.
  await appendAssistant(380_000);
  assert.equal(await gate({ background: 32_768 }), true, 'within backgroundTokens of the trigger');
});

// ---------------------------------------------------------------- 验收 3
test('a conversation without any assistant usage fails open', async () => {
  pinWindow(1_000_000);
  const fresh = await platform.ensureDmThread(
    platform.store.createBot({ name: 'Fresh', model: { provider: 'nope', modelId: 'nope' } }).id,
  );
  // The lowest trigger the registry accepts, and no background head start: were "no usage" read as zero tokens, this
  // would answer `false`.
  writeGlobalSettings({ 'compaction.triggerTokens': 8192 });
  saveCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000, backgroundTokens: 0 });
  assert.equal(await platform.allowThresholdCompaction(String(fresh.id)), true, 'nothing to compare means "allow"');
});

// ---------------------------------------------------------------- 验收 4
test('the 90% window cap still applies to the real usage', async () => {
  pinWindow(400_000);
  // Trigger 400k capped to 360k; 370k is under the trigger but over the cap.
  await appendAssistant(370_000);
  assert.equal(await gate(), true, '370k > 90% of a 400k window');
  assert.equal(await gate({ trigger: 300_000 }), true, 'and a lower trigger only lowers the line');
});

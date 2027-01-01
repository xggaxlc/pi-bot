import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

const { decideSubmitClear, decideRestore } = await importWeb('features/chat/lib/composerSubmit');

// ------------------------------------------------------------------ decideSubmitClear

test('decideSubmitClear: clears draft and input when still on the same bot', () => {
  const decision = decideSubmitClear({
    currentKey: 'bot-a',
    submittedKey: 'bot-a',
    currentText: 'hello world',
  });

  assert.equal(decision.shouldClearDraft, true, 'Draft for the submitted bot must be cleared');
  assert.equal(decision.shouldClearInput, true, 'Input text for the active bot must be cleared immediately');
});

test('decideSubmitClear: clears draft for submitted bot but leaves current input intact when switched away', () => {
  const decision = decideSubmitClear({
    currentKey: 'bot-b',
    submittedKey: 'bot-a',
    currentText: 'draft in bot-b',
  });

  assert.equal(decision.shouldClearDraft, true, 'Draft for the submitted bot must still be cleared');
  assert.equal(decision.shouldClearInput, false, 'Input text for a different bot must NEVER be touched');
});

// ------------------------------------------------------------------ decideRestore

test('decideRestore: restores text when on the same bot and current input is empty', () => {
  const decision = decideRestore({
    currentKey: 'bot-a',
    submittedKey: 'bot-a',
    currentText: '',
    submittedText: 'failed message',
  });

  assert.equal(decision.shouldRestore, true, 'Text should be restored on send failure when input is untouched');
  assert.equal(decision.textToRestore, 'failed message');
});

test('decideRestore: treats whitespace-only input as empty and allows restore', () => {
  const decision = decideRestore({
    currentKey: 'bot-a',
    submittedKey: 'bot-a',
    currentText: '   \n  ',
    submittedText: 'failed message',
  });

  assert.equal(decision.shouldRestore, true, 'Whitespace-only input is considered empty');
  assert.equal(decision.textToRestore, 'failed message');
});

test('decideRestore: does NOT restore text if user has already typed new content', () => {
  const decision = decideRestore({
    currentKey: 'bot-a',
    submittedKey: 'bot-a',
    currentText: 'user typing new thoughts...',
    submittedText: 'failed message',
  });

  assert.equal(decision.shouldRestore, false, 'Must not overwrite new content typed while sending');
  assert.equal(decision.textToRestore, undefined);
});

test('decideRestore: does NOT restore text if user has switched to another bot', () => {
  const decision = decideRestore({
    currentKey: 'bot-b',
    submittedKey: 'bot-a',
    currentText: '',
    submittedText: 'failed message',
  });

  assert.equal(decision.shouldRestore, false, 'Must not inject failed message into another bot input');
  assert.equal(decision.textToRestore, undefined);
});

test('decideRestore: does NOT restore if submitted text was empty or whitespace', () => {
  const decision = decideRestore({
    currentKey: 'bot-a',
    submittedKey: 'bot-a',
    currentText: '',
    submittedText: '   ',
  });

  assert.equal(decision.shouldRestore, false, 'No meaningful text to restore');
  assert.equal(decision.textToRestore, undefined);
});

// ------------------------------------------------------------------ Composer.tsx integration guards

test('Composer.tsx integrates optimistic clear and catch restore with guard checks', async () => {
  const { readWebSource } = await import('./helpers/web.js');
  const source = readWebSource('features/chat/Composer.tsx');

  assert.ok(source.includes('decideSubmitClear'), 'Composer must invoke decideSubmitClear');
  assert.ok(source.includes('decideRestore'), 'Composer must invoke decideRestore in catch');
  assert.ok(source.includes('writeDraft(submittedKey, restoreDecision.textToRestore)'), 'Composer must restore draft on failure');
  assert.ok(source.includes('setText(restoreDecision.textToRestore)'), 'Composer must restore text on failure');
  assert.ok(source.includes('adjustHeight()'), 'Composer must adjustHeight after restoring text');
});

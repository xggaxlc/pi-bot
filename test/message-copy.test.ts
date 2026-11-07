import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.PI_BOT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-test-copy-'));

const { cleanMessageText } = await import('../web/src/lib/messageText.js');
const { cleanDisplayMessage } = await import('../web/src/components/ChatMessageList.js');
const { displayMessage: serverDisplayMessage } = await import('../src/attachments.js');
const { displayMessage: webDisplayMessage } = await import('../web/src/lib/attachments.js');

test('cleanMessageText preserves raw text for user messages', () => {
  const userText = 'Hello, can you help me? <think>user typed this</think>';
  assert.equal(cleanMessageText(userText, false), userText);
});

test('cleanMessageText strips leading <think>...</think> blocks from bot messages', () => {
  const botText = '<think>\nAnalyzing request...\nAll good.\n</think>\nHere is the answer to your question.';
  assert.equal(cleanMessageText(botText, true), 'Here is the answer to your question.');
});

test('cleanMessageText preserves <think> tags mentioned in message body', () => {
  const botText = '这里我们修改了 `<think>...</think>` 解析逻辑。';
  assert.equal(cleanMessageText(botText, true), botText);
});

test('cleanMessageText strips leading <think> while preserving in-body tags', () => {
  const botText = '<think>my thoughts</think>Here is the fix for `<think>tag</think>`.';
  assert.equal(cleanMessageText(botText, true), 'Here is the fix for `<think>tag</think>`.');
});

test('cleanMessageText handles bot message without any think tags', () => {
  const botText = 'Simple answer without reasoning';
  assert.equal(cleanMessageText(botText, true), 'Simple answer without reasoning');
});

test('cleanMessageText handles empty or whitespace text', () => {
  assert.equal(cleanMessageText('', true), '');
  assert.equal(cleanMessageText('', false), '');
});

test('cleanMessageText falls back gracefully when bot message has only think tag', () => {
  const botOnlyThink = '<think>Only reasoning</think>';
  // Fallback to original text if stripping leaves nothing
  assert.equal(cleanMessageText(botOnlyThink, true), '<think>Only reasoning</think>');
});

test('displayMessage only returns clean user text without appending attachment filenames', () => {
  const files = [
    { name: 'photo1.png', kind: 'image' as const },
    { name: 'doc.pdf', kind: 'file' as const },
  ];
  assert.equal(serverDisplayMessage(' 用户输入的消息  ', files), '用户输入的消息');
  assert.equal(serverDisplayMessage('', files), '');
  assert.equal(webDisplayMessage(' 用户输入的消息  ', files), '用户输入的消息');
  assert.equal(webDisplayMessage('', files), '');
});

test('cleanDisplayMessage strips legacy appended attachment file lines from bubble text', () => {
  // Legacy single image
  assert.equal(cleanDisplayMessage('请看图\n\n图片：screenshot.png'), '请看图');
  // Legacy multiple mixed attachments
  assert.equal(cleanDisplayMessage('分析文件\n\n图片：chart.png\n文件：data.xlsx'), '分析文件');
  // Legacy image-only message
  assert.equal(cleanDisplayMessage('图片：photo.jpg'), '');
  assert.equal(cleanDisplayMessage('图片：p1.png\n图片：p2.png\n\n'), '');
  // Mention in body is preserved
  assert.equal(
    cleanDisplayMessage('我说的不是图片：不是行首\n\n图片：actual.png'),
    '我说的不是图片：不是行首',
  );
  // Normal message untouched
  assert.equal(cleanDisplayMessage('普通纯文本消息'), '普通纯文本消息');
  assert.equal(cleanDisplayMessage(''), '');
});

/** 全是空格的密码也是合法密码：能保存、原样注入，但不能把输出里的缩进全打码。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-blank-secret-'));
process.env.PI_BOT_DATA = data;
after(() => fs.rmSync(data, { recursive: true, force: true }));

const { buildRedactionNeedles, createStreamRedactor, redactSecrets, resolveBotSecretsForExecution, setBotSecretWithUndo, validateSecretValue } =
  await import('../src/domain/secrets.js');
const { BlankSecretNotice } = await importWeb<{ BlankSecretNotice: any }>('components/BlankSecretNotice');

const BLANK = '    ';

test('全空格凭据可保存并原样注入；空值与过短仍拒绝', () => {
  setBotSecretWithUndo({ botId: 'blank-bot', name: 'SUDO_PASSWORD', value: BLANK });
  assert.equal(resolveBotSecretsForExecution('blank-bot').env.SUDO_PASSWORD, BLANK);
  assert.throws(() => validateSecretValue(''), /不能为空/);
  assert.throws(() => validateSecretValue('   '), /至少需要 4 个字符/);
});

test('全空格凭据不打码普通缩进，其编码形式与其他凭据照常打码', () => {
  const output = 'if ok:\n        run()\n';
  assert.equal(redactSecrets(output, [BLANK]), output);
  const base64 = Buffer.from(BLANK).toString('base64');
  assert.ok(!redactSecrets(`x=${base64}`, [BLANK]).includes(base64));
  assert.ok(!redactSecrets('    token-abc123', [BLANK, 'token-abc123']).includes('token-abc123'));
  assert.ok(!redactSecrets('[ pad pad ]', [' pad pad ']).includes(' pad pad '), '首尾带空格的凭据仍整体打码');

  let streamed = '';
  const redactor = createStreamRedactor(buildRedactionNeedles([BLANK]), (chunk) => (streamed += chunk));
  for (const char of output) redactor.push(char);
  redactor.flush();
  assert.equal(streamed, output);
});

test('两处凭据输入都不再拦全空格，并提示不会打码', async () => {
  assert.match(await renderUi(h(BlankSecretNotice, { value: BLANK })), /不会打码/);
  assert.equal(await renderUi(h(BlankSecretNotice, { value: '' })), '');
  assert.equal(await renderUi(h(BlankSecretNotice, { value: ' a ' })), '');
  for (const [file, draft] of [
    ['features/chat/SecretRequestCard', 'value'],
    ['components/BotSecretsSection', 'valueDraft'],
  ] as const) {
    const source = readWebSource(file);
    assert.ok(!source.includes(`!${draft}.trim()`), file);
    assert.ok(source.includes(`<BlankSecretNotice value={${draft}} />`), file);
  }
});

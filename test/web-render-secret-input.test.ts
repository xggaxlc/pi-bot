import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { SecretInput } = await importWeb<{ SecretInput: any }>('components/SecretInput');
const { resetTextSecurityDetection } = await importWeb<{ resetTextSecurityDetection: () => void }>(
  'lib/secretInput',
);

/** 取出页面里凭据输入框的开标签（SecretInput 打的 `data-secret-input` 标记）。 */
function secretInputTag(html: string): string {
  const tag = html.match(/<(?:input|textarea)\b[^>]*data-secret-input[^>]*>/)?.[0] ?? '';
  assert.ok(tag, '未渲染 SecretInput');
  return tag;
}

/** 三家密码管理器的私有忽略属性 —— 少一个就会弹内联填充。 */
function assertIgnoreAttrs(tag: string): void {
  assert.match(tag, /data-1p-ignore="true"/);
  assert.match(tag, /data-lpignore="true"/);
  assert.match(tag, /data-bwignore="true"/);
}

/** 显隐按钮：真按钮、带 aria-pressed、键盘可达（tabIndex=-1 会让键盘用户看不见自己输入的内容）。 */
function revealButtonTag(html: string, label: string): string {
  const tag = html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0] ?? '';
  assert.ok(tag, `未渲染显隐按钮「${label}」`);
  return tag;
}

test('SecretInput 默认打码（text + -webkit-text-security）并带齐反自动填充属性', async () => {
  const html = await renderUi(
    h(SecretInput, { value: 'sk-live', onChange: () => {}, name: 'api-key', ariaLabel: 'API Key' }),
  );
  const tag = secretInputTag(html);
  assert.match(tag, /type="text"/);
  assert.doesNotMatch(tag, /type="password"/);
  assert.match(tag, /-webkit-text-security:\s*disc/i);
  assert.match(tag, /name="api-key"/);
  assert.match(tag, /aria-label="API Key"/);
  assert.match(tag, /autocomplete="off"/i);
  assert.match(tag, /autocorrect="off"/i);
  assert.match(tag, /autocapitalize="off"/i);
  assert.match(tag, /spellcheck="false"/i);
  assert.match(tag, /value="sk-live"/);
  assertIgnoreAttrs(tag);

  const reveal = revealButtonTag(html, '显示凭据');
  assert.match(reveal, /type="button"/);
  assert.match(reveal, /aria-pressed="false"/);
  assert.doesNotMatch(reveal, /tabindex="-1"/i);
});

test('SecretInput 显隐受控（revealed / onRevealedChange）、toggleLabel 与 hideToggle', async () => {
  const shown = await renderUi(
    h(SecretInput, {
      value: 'sk-live',
      onChange: () => {},
      revealed: true,
      onRevealedChange: () => {},
      toggleLabel: ' API Key',
    }),
  );
  const shownTag = secretInputTag(shown);
  assert.match(shownTag, /type="text"/);
  assert.doesNotMatch(shownTag, /-webkit-text-security/i, '显示明文时不能再打码');
  assert.match(shownTag, /value="sk-live"/);
  assert.match(revealButtonTag(shown, '隐藏 API Key'), /aria-pressed="true"/);

  // 受控模式下点按钮只回调、不改自己的状态：revealed=false 时按钮始终是「显示」
  const hidden = await renderUi(
    h(SecretInput, {
      value: 'sk-live',
      onChange: () => {},
      revealed: false,
      onRevealedChange: () => {},
      toggleLabel: ' API Key',
    }),
  );
  assert.match(revealButtonTag(hidden, '显示 API Key'), /aria-pressed="false"/);

  const noToggle = await renderUi(h(SecretInput, { value: '', onChange: () => {}, hideToggle: true }));
  assert.doesNotMatch(noToggle, /<button/);
});

test('SecretInput 在浏览器不支持 -webkit-text-security 时退回 type="password"（Firefox 不得明文）', async () => {
  const scope = globalThis as { CSS?: unknown };
  const saved = scope.CSS;
  scope.CSS = { supports: () => false };
  resetTextSecurityDetection();
  try {
    const html = await renderUi(h(SecretInput, { value: 'sk-live', onChange: () => {}, name: 'api-key' }));
    const tag = secretInputTag(html);
    assert.match(tag, /type="password"/);
    assert.doesNotMatch(tag, /-webkit-text-security/i);
    // 覆盖不了打码就只能靠忽略属性兜底，它们不能跟着回退一起丢
    assertIgnoreAttrs(tag);
    assert.match(tag, /autocomplete="off"/i);
  } finally {
    scope.CSS = saved;
    resetTextSecurityDetection();
  }
});

test('SecretInput 的 ${VAR} 引用保持明文，非法变量名与真实值一律打码', async () => {
  const varRef = await renderUi(
    h(SecretInput, { value: '${OPENAI_API_KEY}', onChange: () => {}, revealVarRefs: true }),
  );
  const varRefTag = secretInputTag(varRef);
  assert.match(varRefTag, /type="text"/);
  assert.doesNotMatch(varRefTag, /-webkit-text-security/i, '变量引用不是机密，应明文显示');
  assert.match(varRefTag, /value="\$\{OPENAI_API_KEY\}"/);

  const digitVar = await renderUi(
    h(SecretInput, { value: '${1}', onChange: () => {}, revealVarRefs: true }),
  );
  assert.match(secretInputTag(digitVar), /-webkit-text-security:\s*disc/i, '非法变量名仍要打码');

  // 不开 revealVarRefs 的调用方（如凭据卡）连 `${VAR}` 也照常打码
  const plainCaller = await renderUi(h(SecretInput, { value: '${OPENAI_API_KEY}', onChange: () => {} }));
  assert.match(secretInputTag(plainCaller), /-webkit-text-security:\s*disc/i);
});

test('SecretInput multiline 渲染 textarea 并保持同样的加固属性', async () => {
  const html = await renderUi(
    h(SecretInput, { value: 'PEM', onChange: () => {}, multiline: true, rows: 4, name: 'pem' }),
  );
  const tag = secretInputTag(html);
  assert.match(tag, /^<textarea/);
  assert.doesNotMatch(tag, /type="/);
  assert.match(tag, /rows="4"/);
  assert.match(tag, /-webkit-text-security:\s*disc/i);
  assertIgnoreAttrs(tag);
  assert.match(html, />PEM</);
});

import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * The line decoder that ships in the patched `dist` of `@earendil-works/pi-durable` is what reads every `bash` stream on
 * Windows, so it gets its own regression tests here (review T3: the earlier round had no in-repo test touching it, only a
 * prototype). The package `exports` map does not expose `dist/env/decode.js`, hence the deep import by URL.
 */
type Decoder = { decode(bytes?: Uint8Array): string };
const decodeModule = (await import(
  new URL('../node_modules/@earendil-works/pi-durable/dist/env/decode.js', import.meta.url).href
)) as {
  LegacyAwareStreamDecoder: new (fallback?: string, options?: { maxPendingBytes?: number }) => Decoder;
  decodeLine: (bytes: Uint8Array, fallback: TextDecoder) => string;
};

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Feed `bytes` in 64 KB `'data'` chunks, the way `NodeExecutionEnv` does, and collect the text. */
function feedInChunks(decoder: Decoder, bytes: Uint8Array, chunkSize = 64 * 1024): string {
  let out = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    out += decoder.decode(bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize)));
  }
  return out + decoder.decode();
}

test('decoder: a >64 KB line of overlong 3-byte sequences throws nothing (review §2-2 crash)', () => {
  // `E0 80 80` is an overlong form: the old prefix scan counted it as one valid character and `STRICT_UTF8.decode` then
  // threw a TypeError from the stdout `'data'` handler, which reaches `uncaughtException` and stops the host.
  const bytes = new Uint8Array(210_000);
  for (let index = 0; index < bytes.length; index += 3) bytes.set([0xe0, 0x80, 0x80], index);
  const decoder = new decodeModule.LegacyAwareStreamDecoder('gb18030');
  const text = feedInChunks(decoder, bytes);
  assert.equal(typeof text, 'string');
  assert.ok(text.length > 0, 'the bytes are still reported, as the code page reads them');

  // The same three shapes the scan used to accept: a surrogate, and a code point beyond U+10FFFF.
  for (const sequence of [[0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xf0, 0x80, 0x80, 0x80]]) {
    const tail = new Uint8Array(Math.floor(70_000 / sequence.length) * sequence.length);
    for (let index = 0; index < tail.length; index += sequence.length) tail.set(sequence, index);
    assert.equal(typeof feedInChunks(new decodeModule.LegacyAwareStreamDecoder('gb18030'), tail), 'string');
  }
});

test('decoder: a 64 KB boundary that splits a character keeps every character (review B3)', () => {
  const text = '中'.repeat(40_000); // 120 000 bytes, so a 64 KB chunk ends mid-character
  const decoded = feedInChunks(new decodeModule.LegacyAwareStreamDecoder('gb18030'), utf8(text));
  assert.equal(decoded, text);
});

test('decoder: repeated tiny flushes never mangle or drop a character', () => {
  const text = '中文ab😀中'.repeat(20);
  const decoded = feedInChunks(new decodeModule.LegacyAwareStreamDecoder('gb18030', { maxPendingBytes: 4 }), utf8(text));
  assert.equal(decoded, text);
});

test('decoder: UTF-8 and legacy lines in one stream each decode correctly, and the leading BOM is stripped', () => {
  const decoder = new decodeModule.LegacyAwareStreamDecoder('gb18030');
  const gbkLine = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]); // "中文\n" in GBK
  const stream = Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8('第一行\n'), ...gbkLine]);
  assert.equal(decoder.decode(stream), '第一行\n中文\n');
  assert.equal(decoder.decode(), '');
});

test('decoder: decodeLine prefers UTF-8 and falls back on the code page for a whole line', () => {
  const fallback = new TextDecoder('gb18030');
  assert.equal(decodeModule.decodeLine(utf8('中文'), fallback), '中文');
  assert.equal(decodeModule.decodeLine(Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4]), fallback), '中文');
});

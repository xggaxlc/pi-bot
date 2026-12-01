import assert from 'node:assert/strict';
import test from 'node:test';

const { decodeTextBytes, decodeTextLine, encodeText, encodeTextVerified, isProbablyBinary } = await import(
  '../src/domain/text-encoding.js'
);

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);
/** "中文" in GBK. */
const GBK_ZHONGWEN = [0xd6, 0xd0, 0xce, 0xc4];

test('decode: a GBK file decodes per line with the legacy code page', () => {
  const decoded = decodeTextBytes(bytes(...GBK_ZHONGWEN, 0x0a, 0x61, 0x62, 0x63, 0x0a), { legacy: 'gb18030' });
  assert.ok(decoded);
  assert.equal(decoded.text, '中文\nabc\n');
  assert.equal(decoded.pureUtf8, false);
  assert.equal(decoded.mixed, false, 'ASCII lines do not make a GBK file "mixed"');
  assert.equal(decoded.encoding, 'gb18030');
});

test('decode: a UTF-8 file is returned untouched and marked pure (zero regression)', () => {
  const text = '第一行\n第二行\n';
  const decoded = decodeTextBytes(new TextEncoder().encode(text), { legacy: 'gb18030' });
  assert.ok(decoded);
  assert.equal(decoded.text, text);
  assert.equal(decoded.pureUtf8, true);
});

test('decode: a mixed file keeps its UTF-8 lines and fixes its GBK line (review M1)', () => {
  const utf8 = new TextEncoder().encode('第一行 UTF-8 中文\n第二行 UTF-8 中文\n');
  const gbk = bytes(0xb5, 0xda, 0xc8, 0xfd, 0xd0, 0xd0, 0x0a); // "第三行\n" in GBK
  const decoded = decodeTextBytes(Uint8Array.from([...utf8, ...gbk]), { legacy: 'gb18030' });
  assert.ok(decoded);
  assert.equal(decoded.text, '第一行 UTF-8 中文\n第二行 UTF-8 中文\n第三行\n');
  assert.equal(decoded.mixed, true);
});

test('decode: a binary file is refused instead of decoded into plausible text (review M3)', () => {
  const png = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52);
  assert.equal(isProbablyBinary(png), true);
  assert.equal(decodeTextBytes(png, { legacy: 'gb18030' }), undefined);
  const zip = bytes(0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00);
  assert.equal(decodeTextBytes(zip, { legacy: 'gb18030' }), undefined);
});

test('decode: BOMs win over the code page (UTF-8 BOM stripped, UTF-16LE decoded)', () => {
  const utf8Bom = Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('中文\n')]);
  const decoded = decodeTextBytes(utf8Bom, { legacy: 'gb18030' });
  assert.ok(decoded);
  assert.equal(decoded.text, '中文\n');
  assert.equal(decoded.pureUtf8, true);
  const utf16 = Uint8Array.from([0xff, 0xfe, 0x2d, 0x4e, 0x87, 0x65, 0x0a, 0x00]); // 中文\n in UTF-16LE
  const utf16Decoded = decodeTextBytes(utf16, { legacy: 'gb18030' });
  assert.ok(utf16Decoded);
  assert.equal(utf16Decoded.text, '中文\n');
  assert.equal(utf16Decoded.encoding, 'utf-16le');
});

test('decode: no legacy encoding keeps today’s lossy UTF-8 behaviour instead of guessing', () => {
  const decoded = decodeTextBytes(bytes(...GBK_ZHONGWEN, 0x0a), { legacy: null });
  assert.ok(decoded);
  assert.equal(decoded.lossy, true);
  assert.equal(decoded.text, '\ufffd\ufffd\ufffd\ufffd\n');
});

test('decode: a line that cannot be UTF-8 falls back on its own', () => {
  assert.equal(decodeTextLine(Uint8Array.from(GBK_ZHONGWEN), 'gb18030').text, '中文');
  assert.equal(decodeTextLine(new TextEncoder().encode('中文'), 'gb18030').text, '中文');
  assert.equal(decodeTextLine(Uint8Array.from([0x61, 0x62]), 'gb18030').encoding, 'utf-8');
});

test('encode: GBK round-trips, and an unrepresentable character is refused instead of written', () => {
  const encoded = encodeText('中文 abc', 'gb18030');
  assert.ok(encoded);
  assert.deepEqual([...encoded], [...GBK_ZHONGWEN, 0x20, 0x61, 0x62, 0x63]);
  assert.ok(encodeTextVerified('中文 abc', 'gb18030'));
  assert.equal(encodeTextVerified('中文 😀', 'gb18030'), undefined, 'emoji has no GBK sequence');
  assert.equal(encodeTextVerified('中文', 'utf-8')?.length, 6);
  assert.equal(decodeTextBytes(encodeTextVerified('中文', 'gb18030')!, { legacy: 'gb18030' })?.text, '中文');
});

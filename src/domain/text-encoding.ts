import { spawnSync } from 'node:child_process';

/**
 * Text encoding decisions for every text tool (`read`, `edit`, and the `grep` fallback) — the single module that knows
 * about legacy Windows code pages.
 *
 * Order: BOM → strict UTF-8 → the console code page (gb18030 on CP936, big5 on CP950, …). Decisions are **per line**
 * for files, so a file whose UTF-8 lines were later appended to by an old GBK tool keeps both kinds of lines readable
 * instead of turning the whole file into mojibake (the pre-fix `read` sniff showed every line as U+FFFD).
 *
 * Library choice: Node's own `TextDecoder` (full-icu) supports the whole WHATWG legacy set — gb18030, big5, shift_jis,
 * euc-kr, windows-1252 — which was verified on this machine (`new TextDecoder('gb18030').decode(<d6 d0 ce c4>)` →
 * `中文`, ICU 78, `icu_small: false`). Decoding therefore needs no dependency, and `iconv-lite` / `jschardet` are not
 * added. Encoding (needed when `edit` writes a GBK file back) has no built-in equivalent, so the reverse table is
 * built lazily from the decoder itself (see `encodeText`); a round-trip check refuses the write rather than guessing.
 */

/** CP → WHATWG encoding name. A code page not listed here is deliberately *not* guessed: behaviour stays as today. */
const CODE_PAGE_ENCODINGS: Readonly<Record<number, string>> = {
  936: 'gb18030',
  950: 'big5',
  932: 'shift_jis',
  949: 'euc-kr',
  1252: 'windows-1252',
};

/** Probe result: an encoding name, `null` (probed, nothing usable) or `undefined` (not probed yet). */
let legacyProbe: string | null | undefined;

/**
 * The console code page's encoding, or `undefined` when there is none to fall back to (not Windows, `chcp` failed —
 * a service with no console, for one — or a code page this module does not map).
 *
 * Probed once per process. `spawnSync` with a short timeout because the first `bash` call runs it on the server's
 * main thread; 800 ms is more than `chcp.com` needs and keeps a broken probe from blocking a turn.
 */
export function legacyEncoding(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  if (legacyProbe !== undefined) return legacyProbe ?? undefined;
  legacyProbe = null;
  try {
    const probe = spawnSync('chcp.com', [], { encoding: 'latin1', timeout: 800, windowsHide: true });
    const codePage = /\b(\d{3,5})\b/.exec(probe.stdout ?? '')?.[1];
    if (codePage) legacyProbe = CODE_PAGE_ENCODINGS[Number(codePage)] ?? null;
  } catch {
    legacyProbe = null;
  }
  return legacyProbe ?? undefined;
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const lossyUtf8 = new TextDecoder('utf-8', { ignoreBOM: true });
const decoders = new Map<string, TextDecoder>();

function decoderFor(encoding: string): TextDecoder {
  let decoder = decoders.get(encoding);
  if (!decoder) {
    // `ignoreBOM`: a U+FEFF that survives from the file must decode as a character, not vanish as a mark (the BOM is
    // stripped explicitly by `decodeTextBytes`, and the encode round-trip check compares texts verbatim).
    decoder = new TextDecoder(encoding, { ignoreBOM: true });
    decoders.set(encoding, decoder);
  }
  return decoder;
}

/**
 * Whether the bytes are not text at all. `.zip` / `.db` / images have no BOM and are not valid UTF-8, so without this
 * gate they would be "decoded" by the legacy fallback into a screen of plausible-looking characters (measured: a PNG
 * header decodes to `塒NG…IHDR`), which a model then mistakes for content. A NUL byte in the first 4 KB, or a control
 * character ratio over 10 %, means "not text"; the caller hands the file back to the UTF-8 path, which shows the
 * U+FFFD it always showed.
 */
export function isProbablyBinary(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, 4096);
  if (sample.length === 0) return false;
  let controls = 0;
  for (const byte of sample) {
    if (byte === 0) return true;
    // Tab, LF, VT, FF, CR, backspace and ESC are ordinary text/file content; every other C0 byte is not.
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0b && byte !== 0x0c && byte !== 0x0d && byte !== 0x08 && byte !== 0x1b) {
      controls += 1;
    }
  }
  return controls / sample.length > 0.1;
}

/**
 * A byte-order mark, which decides the encoding by itself. Exported because `read`/`edit` probe it from four bytes
 * before they are willing to read a whole file: the BOM is the only thing that can make a non-Windows machine care
 * about an encoding at all (see `coding/legacy-text.ts`).
 */
export function bomEncoding(bytes: Uint8Array): { encoding: string; skip: number } | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { encoding: 'utf-8', skip: 3 };
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { encoding: 'utf-16le', skip: 2 };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { encoding: 'utf-16be', skip: 2 };
  return undefined;
}

export interface DecodedText {
  /** The whole text, newlines and all, with a leading BOM removed. */
  text: string;
  /** `'utf-8'` unless a legacy code page was needed; then the encoding that decoded the non-UTF-8 lines. */
  encoding: string;
  /** Every line was valid UTF-8 — the caller can hand the file back to the UTF-8-only path (zero regression). */
  pureUtf8: boolean;
  /** At least one line needed the legacy encoding *and* at least one line was UTF-8. */
  mixed: boolean;
  /** The BOM bytes the file started with — `edit` writes them back, so a UTF-16 file stays a UTF-16 file. */
  bom?: Uint8Array;
  /** No legacy encoding was available: the file was decoded lossily as UTF-8 (exactly today's behaviour). */
  lossy: boolean;
}

/** One line's bytes: strict UTF-8 when they are valid UTF-8, the legacy encoding otherwise. Newlines are not special. */
export function decodeTextLine(bytes: Uint8Array, legacy: string | undefined): { text: string; encoding: string } {
  try {
    return { text: strictUtf8.decode(bytes), encoding: 'utf-8' };
  } catch {
    return legacy === undefined
      ? { text: lossyUtf8.decode(bytes), encoding: 'utf-8' }
      : { text: decoderFor(legacy).decode(bytes), encoding: legacy };
  }
}

/** Whether the text has any character above ASCII — the signal that a "mixed" file really mixes two encodings. */
export function hasNonAscii(text: string): boolean {
  for (const char of text) if (char.codePointAt(0)! > 0x7f) return true;
  return false;
}

/**
 * Decode a whole file: BOM → strict UTF-8 → per-line legacy fallback.
 `undefined` means "not text"
 * (`isProbablyBinary`) and the caller keeps the UTF-8-only behaviour.
 *
 * The per-line pass is what keeps a mixed file from getting worse: each line is decoded with the encoding that can
 * actually read it, so UTF-8 lines stay correct and GBK lines become readable, instead of the whole file turning into
 * mojibake (whole-file gb18030 decoded `绗竴琛? …` for text whose first two lines were valid UTF-8).
 */
export function decodeTextBytes(bytes: Uint8Array, options: { legacy?: string | null } = {}): DecodedText | undefined {
  // `legacy: null` means "there is no fallback" — distinct from `undefined`, which means "not given, probe it".
  const legacy = options.legacy === undefined ? legacyEncoding() : (options.legacy ?? undefined);
  const bom = bomEncoding(bytes);
  if (bom) {
    const text = decoderFor(bom.encoding).decode(bytes.subarray(bom.skip));
    return {
      text,
      encoding: bom.encoding,
      pureUtf8: bom.encoding === 'utf-8',
      mixed: false,
      lossy: false,
      bom: bytes.subarray(0, bom.skip),
    };
  }
  if (isProbablyBinary(bytes)) return undefined;
  try {
    return { text: strictUtf8.decode(bytes), encoding: 'utf-8', pureUtf8: true, mixed: false, lossy: false };
  } catch {
    // Not valid UTF-8: fall through to the per-line pass.
  }
  if (legacy === undefined) {
    return { text: lossyUtf8.decode(bytes), encoding: 'utf-8', pureUtf8: false, mixed: false, lossy: true };
  }
  const pieces: string[] = [];
  let sawUtf8Text = false;
  let sawLegacy = false;
  const take = (slice: Uint8Array): void => {
    const line = decodeTextLine(slice, legacy);
    if (line.encoding === 'utf-8') sawUtf8Text ||= hasNonAscii(line.text);
    else sawLegacy = true;
    pieces.push(line.text);
  };
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== 0x0a) continue;
    take(bytes.subarray(start, index + 1));
    start = index + 1;
  }
  if (start < bytes.length) take(bytes.subarray(start));
  return {
    text: pieces.join(''),
    encoding: legacy,
    pureUtf8: false,
    mixed: sawUtf8Text && sawLegacy,
    lossy: false,
  };
}

const encoderTables = new Map<string, Map<string, Uint8Array>>();

/**
 * Character → bytes for one legacy encoding, built from the decoder itself: every one- and two-byte sequence the
 * encoding accepts is decoded once, so the reverse mapping cannot drift from what `read` produced. Built lazily and
 * cached per encoding.
 */
function encoderTable(encoding: string): Map<string, Uint8Array> {
  let table = encoderTables.get(encoding);
  if (table) return table;
  table = new Map<string, Uint8Array>();
  const decoder = decoderFor(encoding);
  // Single-byte sequences: ASCII everywhere, `windows-1252`'s upper half, `shift_jis`'s half-width katakana.
  for (let byte = 0; byte < 0x100; byte += 1) {
    const char = decoder.decode(Uint8Array.of(byte));
    if (char.length === 1 && char !== '\ufffd' && !table.has(char)) table.set(char, Uint8Array.of(byte));
  }
  // Two-byte sequences: lead 0x81-0xFE, trail 0x40-0xFE without 0x7F — the shape gb18030 / big5 / shift_jis share.
  for (let lead = 0x81; lead <= 0xfe; lead += 1) {
    for (let trail = 0x40; trail <= 0xfe; trail += 1) {
      if (trail === 0x7f) continue;
      const char = decoder.decode(Uint8Array.of(lead, trail));
      if (char.length !== 1 || char === '\ufffd' || table.has(char)) continue;
      table.set(char, Uint8Array.of(lead, trail));
    }
  }
  encoderTables.set(encoding, table);
  return table;
}

/** Encode `text` in `encoding`, or `undefined` when a character has no byte sequence in it. */
export function encodeText(text: string, encoding: string): Uint8Array | undefined {
  if (encoding === 'utf-8') return new TextEncoder().encode(text);
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    const out = new Uint8Array(text.length * 2);
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      const little = encoding === 'utf-16le';
      out[index * 2 + (little ? 0 : 1)] = code & 0xff;
      out[index * 2 + (little ? 1 : 0)] = code >> 8;
    }
    return out;
  }
  const table = encoderTable(encoding);
  const out: number[] = [];
  for (const char of text) {
    const bytes = table.get(char);
    if (bytes === undefined) return undefined;
    for (const byte of bytes) out.push(byte);
  }
  return Uint8Array.from(out);
}

/**
 * The bytes to write for `text`, but only when re-decoding them yields exactly `text`. This is the gate `edit` uses:
 * a character the encoding cannot represent (or a byte sequence that would decode differently) refuses the write with
 * an explicit error instead of silently damaging the file — the pre-fix behaviour turned every Chinese character of a
 * GBK file into U+FFFD as soon as a replacement matched.
 */
export function encodeTextVerified(text: string, encoding: string): Uint8Array | undefined {
  const bytes = encodeText(text, encoding);
  if (bytes === undefined) return undefined;
  return decoderFor(encoding).decode(bytes) === text ? bytes : undefined;
}

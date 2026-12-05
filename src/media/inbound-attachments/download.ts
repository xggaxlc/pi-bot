import path from 'node:path';

export type ParsedByteRange =
  | { kind: 'full' }
  | { kind: 'partial'; start: number; end: number }
  | { kind: 'unsatisfiable' };

/**
 * Parse a single HTTP `Range: bytes=...` header against a file of `totalSize` bytes.
 * Multi-range headers fall back to `full` (RFC 9110 §14.1.2 allows serving 200), while malformed or
 * out-of-bounds single ranges return `unsatisfiable` (416).
 */
export function parseByteRange(rangeHeader: string | undefined, totalSize: number): ParsedByteRange {
  if (!rangeHeader) return { kind: 'full' };
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return { kind: 'full' };
  const spec = trimmed.slice('bytes='.length).trim();
  if (!spec || spec.includes(',')) return { kind: 'full' };
  if (totalSize <= 0) return { kind: 'unsatisfiable' };

  const dash = spec.indexOf('-');
  if (dash < 0) return { kind: 'unsatisfiable' };
  const startRaw = spec.slice(0, dash).trim();
  const endRaw = spec.slice(dash + 1).trim();

  if (startRaw === '') {
    // Suffix range: `bytes=-500` → last 500 bytes.
    if (!/^\d+$/.test(endRaw)) return { kind: 'unsatisfiable' };
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' };
    const start = Math.max(0, totalSize - suffix);
    return { kind: 'partial', start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(startRaw)) return { kind: 'unsatisfiable' };
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start >= totalSize) return { kind: 'unsatisfiable' };

  if (endRaw === '') {
    return { kind: 'partial', start, end: totalSize - 1 };
  }
  if (!/^\d+$/.test(endRaw)) return { kind: 'unsatisfiable' };
  const parsedEnd = Number(endRaw);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) return { kind: 'unsatisfiable' };
  return { kind: 'partial', start, end: Math.min(parsedEnd, totalSize - 1) };
}

/**
 * Pick the download filename for `GET /api/bots/:id/uploads/:name`.
 *
 * Stored names on disk are random hashes (D113), while the UI knows the original display name and
 * passes it via `?filename=`. Because HTTP `Content-Disposition`'s `filename` parameter overrides
 * `<a download="...">` in browsers, the server must emit the validated display name here.
 */
function hasDisallowedFilenameChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x2f /* / */ || code === 0x5c /* \ */) {
      return true;
    }
  }
  return false;
}

export function resolveDownloadFilename(storedName: string, requested?: string): string {
  if (!requested) return storedName;
  const trimmed = requested.trim();
  if (!trimmed || trimmed.length > 200 || trimmed === '.' || trimmed === '..') return storedName;
  // Refuse path separators and control characters (prevents path tricks and header injection).
  if (hasDisallowedFilenameChar(trimmed)) return storedName;
  const storedExt = path.extname(storedName).toLowerCase();
  const requestedExt = path.extname(trimmed).toLowerCase();
  if (requestedExt !== storedExt) {
    // Refuse extension spoofing (e.g. `.txt` -> `.exe` or extensionless -> `.exe`).
    // An extensionless display name for a stored file with an extension (e.g. `README` stored as `README.txt`) is safe.
    if (!storedExt || requestedExt !== '') return storedName;
  }
  return trimmed;
}

function encodeRFC5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function asciiFallbackFilename(downloadName: string, storedName: string): string {
  const ascii = downloadName.replace(/[^\x20-\x7e]|["\\;]/g, '_').trim();
  const ext = path.extname(ascii);
  const stem = ext ? ascii.slice(0, -ext.length) : ascii;
  if (!/[a-zA-Z0-9]/.test(stem)) {
    return storedName.replace(/[^\x20-\x7e]|["\\;]/g, '_') || 'download';
  }
  return ascii;
}

/**
 * Build `Content-Disposition` with an ASCII fallback `filename` and an RFC 5987 `filename*`
 * so non-ASCII names (e.g. Chinese `.docx`) download with their original filename in all browsers.
 */
export function buildUploadContentDisposition(
  storedName: string,
  options: { inline: boolean; requestedFilename?: string },
): string {
  const downloadName = resolveDownloadFilename(storedName, options.requestedFilename);
  const fallback = asciiFallbackFilename(downloadName, storedName);
  const encoded = encodeRFC5987(downloadName);
  const disposition = options.inline ? 'inline' : 'attachment';
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

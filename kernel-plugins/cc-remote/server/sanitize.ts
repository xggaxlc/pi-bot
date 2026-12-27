import { CC_REMOTE_MAX_OUTPUT_CHARS } from '../shared/constants.js';

const REDACTED = '[已脱敏]';

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, REDACTED],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [/\b((?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*)[^\r\n]+/gi, `$1${REDACTED}`],
  [/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, REDACTED],
  [/([a-z][a-z0-9+.-]*:\/\/[^:\s/]+:)([^@\s/]+)(@)/gi, `$1${REDACTED}$3`],
  [/([?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|password|sig|signature)=)([^&#\s]+)/gi, `$1${REDACTED}`],
  [/\b((?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|password|passwd|secret|token)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, `$1${REDACTED}`],
  [/\b[A-Za-z0-9+/]{80,}={0,2}\b/g, REDACTED],
];

/**
 * Redacts common credentials, headers, URL secrets, private keys, and long base64 blobs
 * from `cc-remote doctor` output, then caps output length without slicing a redaction marker.
 */
export function redactOutput(raw: string, maxChars = CC_REMOTE_MAX_OUTPUT_CHARS): string {
  let out = raw;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  const limit = Math.max(64, Math.floor(maxChars));
  if (out.length <= limit) return out;
  let end = limit;
  const markStart = out.lastIndexOf(REDACTED, end - 1);
  if (markStart !== -1 && markStart + REDACTED.length > end) {
    end = Math.min(end, markStart);
  }
  return `${out.slice(0, end)}\n…（输出过长，已截断）`;
}

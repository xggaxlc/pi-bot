import path from 'node:path';
import { createHostSecretsPathMatcher, matchRemoteFileSecretPath } from '../domain/sensitive-path.js';

const PATH_ERROR_REASON_SOURCE =
  '(?:Permission denied|No such file|Is a directory|Not a directory|Too many levels|Invalid argument|File name too long|Input\\/output error|Operation not permitted|Access is denied|.*\\(os error\\s+\\d+\\))';
const PATH_ERROR_REASON_RE = new RegExp(`^${PATH_ERROR_REASON_SOURCE}`, 'i');
const INVALID_PATH_REASON_RE = new RegExp(`^(?:denied\\b|${PATH_ERROR_REASON_SOURCE})`, 'i');
const NON_PATH_CANDIDATE_RE = /^(?:warning:|error:|error\s+parsing\s+)/i;
const RG_REGEX_ERROR_START_RE = /^(?:rg:\s+)?regex parse error:/i;
const RG_GLOB_ERROR_START_RE = /^rg:\s+error parsing glob\s+'/i;
const RG_GLOB_ERROR_SINGLE_RE = new RegExp(
  `^rg:\\s+error parsing glob\\s+'.+':\\s+(?!${PATH_ERROR_REASON_SOURCE}).+$`,
  'i',
);
const RG_GLOB_ERROR_CLOSE_RE = new RegExp(`':\\s+(?!${PATH_ERROR_REASON_SOURCE}).+$`, 'i');
const RG_GLOB_ERROR_OS_ERROR_RE = new RegExp(`^rg:\\s+error parsing glob\\s+'.+':\\s+${PATH_ERROR_REASON_SOURCE}`, 'i');
const RG_CALLER_DIAGNOSTIC_RE =
  /^rg:\s+(?:unrecognized flag|error parsing flag|invalid value|unexpected argument|found argument|the argument|a value is required for|missing value for)\b/i;
const RG_IO_ERROR_PREFIX_RE = /^rg:\s+IO error for operation on\s+/i;
const RG_INVALID_PATH_PREFIX_RE = /^rg:\s+invalid path\s+/i;
const RG_PREFIX_RE = /^rg:\s+/i;
const QUOTED_SEGMENT_RE = /'([^']+)'|"([^"]+)"|`([^`]+)`/g;

type SensitiveMatcher = (raw: string) => boolean;

function createSensitivePathCandidateChecker(searchRoot?: string): SensitiveMatcher {
  const matchHostSecrets = createHostSecretsPathMatcher();
  const normalizedRoot = searchRoot ? searchRoot.replace(/\\/g, '/') : undefined;
  return (raw: string): boolean => {
    const cleaned = raw.trim().replace(/^['"`(]+|['"`),.;:]+$/g, '');
    if (!cleaned) return false;
    const posix = cleaned.replace(/\\/g, '/');
    if (matchRemoteFileSecretPath(posix, matchHostSecrets) !== undefined) {
      return true;
    }
    if (normalizedRoot && !posix.startsWith('/') && !/^~(?:\/|$)/.test(posix)) {
      return matchRemoteFileSecretPath(path.posix.resolve(normalizedRoot, posix), matchHostSecrets) !== undefined;
    }
    return false;
  };
}

function hasPathErrorReasonAfterLastColon(line: string): boolean {
  const idx = line.lastIndexOf(':');
  if (idx === -1) return false;
  const afterColon = line.slice(idx + 1);
  if (!/^\s/.test(afterColon)) return false;
  return PATH_ERROR_REASON_RE.test(afterColon.trimStart());
}

function isCallerDiagnosticLine(line: string): boolean {
  if (RG_GLOB_ERROR_SINGLE_RE.test(line)) return true;
  if (!RG_CALLER_DIAGNOSTIC_RE.test(line)) return false;
  return !hasPathErrorReasonAfterLastColon(line);
}

function matchesPrefixedSensitivePathError(
  body: string,
  reasonRe: RegExp,
  isSensitivePathCandidate: SensitiveMatcher,
): boolean {
  let idx = body.indexOf(':');
  while (idx !== -1) {
    const afterColon = body.slice(idx + 1);
    if (/^\s/.test(afterColon)) {
      const candidate = body.slice(0, idx);
      const reason = afterColon.trimStart();
      if (!NON_PATH_CANDIDATE_RE.test(candidate.trim()) && reasonRe.test(reason) && isSensitivePathCandidate(candidate)) {
        return true;
      }
    }
    idx = body.indexOf(':', idx + 1);
  }
  return false;
}

function isConfirmedSensitivePathError(line: string, isSensitivePathCandidate: SensitiveMatcher): boolean {
  const ioMatch = RG_IO_ERROR_PREFIX_RE.exec(line);
  if (ioMatch && matchesPrefixedSensitivePathError(line.slice(ioMatch[0].length), PATH_ERROR_REASON_RE, isSensitivePathCandidate)) {
    return true;
  }
  const invalidPathMatch = RG_INVALID_PATH_PREFIX_RE.exec(line);
  if (invalidPathMatch && matchesPrefixedSensitivePathError(line.slice(invalidPathMatch[0].length), INVALID_PATH_REASON_RE, isSensitivePathCandidate)) {
    return true;
  }
  const rgMatch = RG_PREFIX_RE.exec(line);
  if (rgMatch) {
    return matchesPrefixedSensitivePathError(line.slice(rgMatch[0].length), PATH_ERROR_REASON_RE, isSensitivePathCandidate);
  }
  return matchesPrefixedSensitivePathError(line, PATH_ERROR_REASON_RE, isSensitivePathCandidate);
}

function lineMightReferenceSensitivePath(line: string, isSensitivePathCandidate: SensitiveMatcher): boolean {
  for (const match of line.matchAll(QUOTED_SEGMENT_RE)) {
    const quoted = match[1] ?? match[2] ?? match[3];
    if (quoted && isSensitivePathCandidate(quoted)) return true;
  }
  const body = line.replace(RG_PREFIX_RE, '');
  let sawPathReasonSplit = false;
  let idx = body.indexOf(':');
  while (idx !== -1) {
    if (/^\s/.test(body.slice(idx + 1))) {
      const candidate = body.slice(0, idx);
      if (!NON_PATH_CANDIDATE_RE.test(candidate.trim())) {
        sawPathReasonSplit = true;
        if (isSensitivePathCandidate(candidate)) return true;
      }
    }
    idx = body.indexOf(':', idx + 1);
  }
  // Avoid testing a whole `path: reason` line as one segment (otherwise `id_rsa.pub: Permission denied`
  // fails the trailing `.pub` exemption because of the appended error text).
  if (!sawPathReasonSplit && isSensitivePathCandidate(line)) return true;
  for (const token of line.split(/\s+/)) {
    if (isSensitivePathCandidate(token)) return true;
  }
  return false;
}

/**
 * Strips confirmed sensitive-path access error lines from remote `rg` stderr while preserving
 * caller diagnostics (glob/regex/flag parse errors) and non-sensitive errors.
 * Returns `undefined` ONLY when every non-empty stderr line was a confirmed sensitive-path
 * access error; returns `''` when uncertain sensitive-looking lines were redacted or stderr
 * had no remaining content so callers still fail closed with `isError: true`.
 */
export function sanitizeRemoteGrepStderr(stderr: string, searchRoot?: string): string | undefined {
  const isSensitivePathCandidate = createSensitivePathCandidateChecker(searchRoot);
  const lines = stderr.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const kept: string[] = [];
  let droppedSensitivePathError = false;
  let droppedUncertain = false;
  let inRegexErrorBlock = false;
  let inRegexFence = false;
  let inGlobErrorBlock = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (inGlobErrorBlock) {
      if (isConfirmedSensitivePathError(trimmed, isSensitivePathCandidate)) {
        droppedSensitivePathError = true;
        inGlobErrorBlock = false;
        continue;
      }
      kept.push(line);
      if (RG_GLOB_ERROR_CLOSE_RE.test(trimmed)) inGlobErrorBlock = false;
      continue;
    }
    if (!trimmed) {
      if (kept.length > 0 && inRegexErrorBlock) kept.push(line);
      continue;
    }
    if (RG_REGEX_ERROR_START_RE.test(trimmed)) {
      inRegexErrorBlock = true;
      inRegexFence = false;
      kept.push(line);
      continue;
    }
    if (inRegexErrorBlock) {
      if (/^~+$/.test(trimmed)) {
        inRegexFence = !inRegexFence;
        kept.push(line);
        continue;
      }
      if (inRegexFence) {
        if (RG_PREFIX_RE.test(trimmed) && isConfirmedSensitivePathError(trimmed, isSensitivePathCandidate)) {
          inRegexFence = false;
          inRegexErrorBlock = false;
          droppedSensitivePathError = true;
          continue;
        }
        if (RG_PREFIX_RE.test(line)) {
          inRegexFence = false;
          inRegexErrorBlock = false;
        } else {
          kept.push(line);
          continue;
        }
      } else {
        if (isConfirmedSensitivePathError(trimmed, isSensitivePathCandidate)) {
          droppedSensitivePathError = true;
          inRegexErrorBlock = false;
          continue;
        }
        if (/^\s/.test(line) || /^\d+:/.test(trimmed) || /^\^+$/.test(trimmed) || /^error:/i.test(trimmed)) {
          kept.push(line);
          continue;
        }
        inRegexErrorBlock = false;
      }
    }
    if (isCallerDiagnosticLine(trimmed)) {
      kept.push(line);
      continue;
    }
    if (RG_GLOB_ERROR_START_RE.test(trimmed) && !RG_GLOB_ERROR_OS_ERROR_RE.test(trimmed)) {
      inGlobErrorBlock = true;
      kept.push(line);
      continue;
    }
    if (isConfirmedSensitivePathError(trimmed, isSensitivePathCandidate)) {
      droppedSensitivePathError = true;
      continue;
    }
    if (lineMightReferenceSensitivePath(trimmed, isSensitivePathCandidate)) {
      droppedUncertain = true;
      continue;
    }
    kept.push(line);
  }

  while (kept.length > 0 && !kept.at(-1)!.trim()) kept.pop();
  const result = kept.join('\n').trim();
  if (!result) {
    return droppedSensitivePathError && !droppedUncertain ? undefined : '';
  }
  return result;
}

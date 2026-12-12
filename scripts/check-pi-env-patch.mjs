/**
 * The patch in `patches/@earendil-works+pi-env+1.10.0.patch` keeps every `ssh` / `ssh-keygen` child process hidden on
 * Windows (P1, 2026-12-04): `spawn()` without `windowsHide: true` allocates a new console window for each console
 * program, so every remote command, every probe of a remote environment and every long-lived daemon connection popped
 * up a black `C:\WINDOWS\System32\OpenSSH\ssh.exe` window. Closing such a window killed the daemon connection, and the
 * next remote command reconnected — one more window.
 *
 * `patch-package` matches a patch by package version: on a newer version it does not fail, it simply does not apply —
 * the platform would ship without `windowsHide` and the windows would silently come back. This script is the
 * build-time assertion that the patch was applied to the version it was written for. `postinstall` runs it right
 * after `patch-package`, so `npm ci` (or a plain `npm install`) fails loudly instead of degrading silently.
 *
 * It also catches `npm ci --ignore-scripts`, which never runs `postinstall`: the check is cheap, so `npm run check`
 * (and CI) can run it again as an independent guard.
 */
import fs from 'node:fs';
import path from 'node:path';

const EXPECTED_VERSION = '1.10.0';
const root = process.argv[2] ?? process.cwd();
const failures = [];

function readText(relative) {
  try {
    return fs.readFileSync(path.join(root, relative), 'utf8');
  } catch {
    return undefined;
  }
}

const installed = readText('node_modules/@earendil-works/pi-env/package.json');
if (installed === undefined) {
  failures.push('node_modules/@earendil-works/pi-env is not installed');
} else {
  const version = JSON.parse(installed).version;
  if (version !== EXPECTED_VERSION) {
    failures.push(
      `@earendil-works/pi-env is ${version}, but the Windows console-window patch is written for ${EXPECTED_VERSION} ` +
        `(patches/@earendil-works+pi-env+${EXPECTED_VERSION}.patch). Pin the dependency to ${EXPECTED_VERSION}, or ` +
        'regenerate the patch for the new version — do not ship without it.',
    );
  }
}

// Every `spawn()` of a console program in the package: `ssh` twice in ssh.js (one-shot commands, `ssh-keygen`) and the
// daemon transport in connection.js. A missing `windowsHide` on any of them brings the black windows back.
for (const [file, expected] of [
  ['node_modules/@earendil-works/pi-env/dist/ssh.js', 2],
  ['node_modules/@earendil-works/pi-env/dist/connection.js', 1],
]) {
  const text = readText(file);
  if (text === undefined) {
    failures.push(`${file} is missing`);
    continue;
  }
  const found = text.split('windowsHide: true').length - 1;
  if (found < expected) {
    failures.push(
      `${file} has ${found} \`windowsHide: true\` of ${expected}: the patch did not apply (npm ci --ignore-scripts?)`,
    );
  }
}

if (readText(`patches/@earendil-works+pi-env+${EXPECTED_VERSION}.patch`) === undefined) {
  failures.push(`patches/@earendil-works+pi-env+${EXPECTED_VERSION}.patch is missing`);
}


// M1 (2026-12-05): abort cancel grace enlarged from 1s to 5s so a slow daemon can still return its
// spillPath after CANCEL. A silent revert to 1000 (ignore-scripts / wrong version) would shrink the
// window again and drop late spill redaction. Assert the constant itself, not just windowsHide.
{
  const file = 'node_modules/@earendil-works/pi-env/dist/connection.js';
  const text = readText(file);
  if (text === undefined) {
    failures.push(`${file} is missing`);
  } else if (!/\bABORT_GRACE_MS\s*=\s*5000\b/.test(text)) {
    failures.push(
      `${file} must set ABORT_GRACE_MS = 5000 (M1); found otherwise — patch missing or wrong version?`,
    );
  }
}

if (failures.length > 0) {
  console.error('[pi-env patch] FAILED');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}

console.log(`[pi-env patch] ok: ${EXPECTED_VERSION} with windowsHide + ABORT_GRACE_MS=5000`);

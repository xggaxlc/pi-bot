/**
 * The patch in `patches/@earendil-works+pi-durable+1.10.0.patch` is what keeps Windows console output decodable (P1).
 *
 * `patch-package` matches a patch by package version: on a newer version it does not fail, it simply does not apply — the
 * platform would ship without the decoder and Windows output would silently fall back to U+FFFD. This script is the
 * build-time assertion that the patch was applied to the version it was written for. `postinstall` runs it right
 * after `patch-package`, so `npm ci` (or a plain `npm install`) fails loudly instead of degrading silently.
 *
 * `patch-package` therefore lives in `dependencies`, not `devDependencies`: `postinstall` calls it, and a production
 * install (`npm ci --omit=dev`) exits non-zero without it. Do not move it back — that silently breaks every deploy that
 * installs without dev dependencies.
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

const installed = readText('node_modules/@earendil-works/pi-durable/package.json');
if (installed === undefined) {
  failures.push('node_modules/@earendil-works/pi-durable is not installed');
} else {
  const version = JSON.parse(installed).version;
  if (version !== EXPECTED_VERSION) {
    failures.push(
      `@earendil-works/pi-durable is ${version}, but the Windows decoding patch is written for ${EXPECTED_VERSION} ` +
        `(patches/@earendil-works+pi-durable+${EXPECTED_VERSION}.patch). Pin the dependency to ${EXPECTED_VERSION}, or ` +
        'regenerate the patch for the new version — do not ship without it.',
    );
  }
}

for (const [file, marker] of [
  ['node_modules/@earendil-works/pi-durable/dist/env/decode.js', 'LegacyAwareStreamDecoder'],
  ['node_modules/@earendil-works/pi-durable/dist/env/node.js', 'createStreamDecoder'],
]) {
  const text = readText(file);
  if (text === undefined || !text.includes(marker)) {
    failures.push(`${file} does not contain ${marker}: the patch did not apply (npm ci --ignore-scripts?)`);
  }
}

if (readText(`patches/@earendil-works+pi-durable+${EXPECTED_VERSION}.patch`) === undefined) {
  failures.push(`patches/@earendil-works+pi-durable+${EXPECTED_VERSION}.patch is missing`);
}

if (failures.length > 0) {
  console.error('[pi-durable patch] FAILED');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`[pi-durable patch] ok: ${EXPECTED_VERSION} with LegacyAwareStreamDecoder in place`);

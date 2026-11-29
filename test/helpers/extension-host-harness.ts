import fs from 'node:fs';
import path from 'node:path';

export function writeExtensionFixture(
  rootDir: string,
  extId: string,
  manifest: Record<string, unknown>,
  entryCode?: string,
): string {
  const dir = path.join(rootDir, extId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  if (entryCode !== undefined) {
    fs.writeFileSync(path.join(dir, 'index.mjs'), entryCode, 'utf8');
  }
  return dir;
}

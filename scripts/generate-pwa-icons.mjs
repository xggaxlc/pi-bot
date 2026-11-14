#!/usr/bin/env node
/**
 * Generate PWA PNG icons from `web/public/logo.svg` using `sharp`.
 *
 * Outputs into `web/public/icons/`:
 * - `icon-192.png` (192x192, any)
 * - `icon-512.png` (512x512, any)
 * - `icon-maskable-192.png` (192x192, maskable — full-bleed background + safe-zone scaled glyph)
 * - `icon-maskable-512.png` (512x512, maskable)
 * - `apple-touch-icon.png` (180x180, opaque background for iOS Home Screen)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const logoSvgPath = path.join(repoRoot, 'web', 'public', 'logo.svg');
const outDir = path.join(repoRoot, 'web', 'public', 'icons');

/** Build a full-bleed opaque SVG variant with the robot glyph scaled inside the safe zone. */
function buildFullBleedSvg(rawSvg, scale) {
  const withoutOuterRects = rawSvg
    .replace(/<rect\s+width="100"\s+height="100"[^>]*\/>\s*/i, '')
    .replace(/<rect\s+x="1"\s+y="1"[^>]*\/>\s*/i, '');

  const defsEndIdx = withoutOuterRects.indexOf('</defs>');
  const svgCloseIdx = withoutOuterRects.lastIndexOf('</svg>');
  if (defsEndIdx === -1 || svgCloseIdx === -1) {
    throw new Error('Unexpected logo.svg structure');
  }

  const head = withoutOuterRects.slice(0, defsEndIdx + '</defs>'.length);
  const body = withoutOuterRects.slice(defsEndIdx + '</defs>'.length, svgCloseIdx).trim();

  return [
    head,
    '  <rect width="100" height="100" fill="url(#pibot-bg)"/>',
    `  <g transform="translate(50 50) scale(${scale}) translate(-50 -50)">`,
    body,
    '  </g>',
    '</svg>',
    '',
  ].join('\n');
}

async function renderPng(svgBuffer, size, destPath) {
  await sharp(svgBuffer, { density: 600 })
    .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toFile(destPath);
}

async function main() {
  const rawSvg = fs.readFileSync(logoSvgPath, 'utf8');
  const anySvgBuf = Buffer.from(rawSvg, 'utf8');
  const maskableSvgBuf = Buffer.from(buildFullBleedSvg(rawSvg, 0.76), 'utf8');
  const appleSvgBuf = Buffer.from(buildFullBleedSvg(rawSvg, 0.84), 'utf8');

  fs.mkdirSync(outDir, { recursive: true });

  await Promise.all([
    renderPng(anySvgBuf, 192, path.join(outDir, 'icon-192.png')),
    renderPng(anySvgBuf, 512, path.join(outDir, 'icon-512.png')),
    renderPng(maskableSvgBuf, 192, path.join(outDir, 'icon-maskable-192.png')),
    renderPng(maskableSvgBuf, 512, path.join(outDir, 'icon-maskable-512.png')),
    renderPng(appleSvgBuf, 180, path.join(outDir, 'apple-touch-icon.png')),
  ]);

  const files = fs.readdirSync(outDir).sort();
  for (const file of files) {
    const full = path.join(outDir, file);
    const meta = await sharp(full).metadata();
    console.log(`${file}: ${meta.width}x${meta.height} (${meta.format}, ${fs.statSync(full).size} bytes)`);
  }
}

await main();

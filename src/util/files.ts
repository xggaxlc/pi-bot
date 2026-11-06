import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { ensureDir } from '../config.js';

/** Read a YAML file, returning `fallback` when missing or unparsable. */
export function readYaml<T>(file: string, fallback: T): T {
  try {
    if (!fs.existsSync(file)) return fallback;
    const parsed = parseYaml(fs.readFileSync(file, 'utf-8'));
    if (parsed === null || parsed === undefined) return fallback;
    return parsed as T;
  } catch {
    return fallback;
  }
}

export function writeYaml(file: string, value: unknown): void {
  ensureDir(path.dirname(file));
  writeTextAtomic(file, stringifyYaml(value));
}

export function readText(file: string, fallback = ''): string {
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    return fallback;
  }
}

/** Write through a temp file + rename so a crash never leaves a half-written file. */
export function writeTextAtomic(file: string, text: string): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, 'utf-8');
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(file: string, value: unknown): void {
  writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function ensureFile(file: string, content = ''): void {
  if (!fs.existsSync(file)) writeTextAtomic(file, content);
}

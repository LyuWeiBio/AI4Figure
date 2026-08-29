import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const manifestPath = join(projectRoot, 'dist', '.ai4figure-build.json');

const sourceInputs = [
  'app',
  'lib',
  'public',
  '.openai/hosting.json',
  'proxy.ts',
  'next.config.ts',
  'vite.config.ts',
  'postcss.config.mjs',
  'tsconfig.json',
  'package.json',
  'package-lock.json',
  'scripts/build-production.mjs',
  'scripts/build-fingerprint.mjs',
];

function collect(path, excluded = new Set()) {
  if (!existsSync(path) || excluded.has(path)) return [];
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .flatMap((entry) => collect(join(path, entry.name), excluded));
}

function fingerprintPaths(paths, excluded = new Set()) {
  const hash = createHash('sha256');
  const files = paths.flatMap((path) => collect(path, excluded))
    .sort((left, right) => relative(projectRoot, left).localeCompare(relative(projectRoot, right)));
  for (const file of files) {
    hash.update(relative(projectRoot, file));
    hash.update('\0');
    hash.update(readFileSync(file));
    hash.update('\0');
  }
  return { algorithm: 'sha256', digest: hash.digest('hex'), files: files.length };
}

export function fingerprintSource() {
  return fingerprintPaths(sourceInputs.map((input) => join(projectRoot, input)));
}

export function fingerprintDist() {
  return fingerprintPaths([join(projectRoot, 'dist')], new Set([manifestPath]));
}

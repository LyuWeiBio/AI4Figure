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
  'scripts',
];

// OS and editor droppings are never build inputs; hashing them made merely
// opening a file in Vim or a folder in Finder invalidate a fresh build.
const JUNK_FILE_PATTERNS = [/^\.DS_Store$/, /^\._/, /^Thumbs\.db$/i, /^desktop\.ini$/i, /\.sw[a-p]$/, /~$/, /^#.*#$/, /^\.#/];

function isJunkFile(name) {
  return JUNK_FILE_PATTERNS.some((pattern) => pattern.test(name));
}

// Code-unit order: localeCompare follows LANG/LC_ALL, so a build made under one
// locale used to be rejected by a server started under another.
function byCodeUnit(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function collect(path, excluded = new Set()) {
  if (!existsSync(path) || excluded.has(path)) return [];
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || !isJunkFile(entry.name))
    .sort((left, right) => byCodeUnit(left.name, right.name))
    .flatMap((entry) => collect(join(path, entry.name), excluded));
}

function fingerprintPaths(paths, excluded = new Set()) {
  const hash = createHash('sha256');
  const files = paths.flatMap((path) => collect(path, excluded))
    .sort((left, right) => byCodeUnit(relative(projectRoot, left), relative(projectRoot, right)));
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

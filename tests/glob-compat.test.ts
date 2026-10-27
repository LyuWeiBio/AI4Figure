import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import adapter from '../scripts/dynamic-import-glob/index.cjs';

const require = createRequire(import.meta.url);
const consumerRequire = createRequire(require.resolve('vite-plugin-dynamic-import'));
const installed: { sync: (patterns: unknown, options?: unknown) => string[] } = consumerRequire('fast-glob');
const temporaryRoots: string[] = [];
const normalize = (files: string[]) => files.map((file) => file.replace(/^\.\//, '')).sort();

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ai4figure-glob-compat-'));
  temporaryRoots.push(root);
  for (const file of [
    'src/a.js', 'src/b.ts', 'src/types.d.ts', 'src/nested/index.js', 'src/nested/deep/c.js',
    'src/.hidden.js', 'src/.hidden-dir/hidden.js', 'src/a space.js', 'src/中文.js',
    'src/literal{brace}.js', 'src/literal(paren).js', 'src/1.js', 'src/2.js', 'src/3.js',
    'sibling/peer.js',
  ]) {
    const target = resolve(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file);
  }
  symlinkSync('a.js', resolve(root, 'src/link.js'));
  symlinkSync('nested', resolve(root, 'src/linked'));
  symlinkSync('missing.js', resolve(root, 'src/broken.js'));
  return root;
}

it('removes the old implementations from the complete lockfile and installed consumer', () => {
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')) as {
    packages: Record<string, { name?: string; version?: string; link?: boolean; resolved?: string; extraneous?: boolean; dependencies?: Record<string, string> }>;
  };
  for (const [path, metadata] of Object.entries(lock.packages)) {
    expect(path).not.toMatch(/(?:^|\/)node_modules\/(?:braces|micromatch)(?:\/|$)/);
    expect(metadata.extraneous, path).not.toBe(true);
    expect(metadata.resolved ?? '').not.toMatch(/registry\.npmjs\.org\/(?:fast-glob|micromatch|braces)\//);
    if (path.endsWith('node_modules/fast-glob')) {
      expect(metadata.link).toBe(true);
      expect(metadata.resolved).toBe('scripts/dynamic-import-glob');
    }
  }
  expect(lock.packages['scripts/dynamic-import-glob'].name).toBe('@ai4figure/dynamic-import-glob');
  expect(lock.packages['scripts/dynamic-import-glob'].dependencies?.tinyglobby).toBe('0.2.17');
  const metadata = JSON.parse(readFileSync(consumerRequire.resolve('fast-glob/package.json'), 'utf8'));
  expect(metadata.name).toBe('@ai4figure/dynamic-import-glob');
  expect(metadata.version).toBe('1.0.0');
  expect(consumerRequire.resolve('fast-glob')).toBe(resolve('scripts/dynamic-import-glob/index.cjs'));
  expect(installed).toBe(require(resolve('scripts/dynamic-import-glob/index.cjs')));
  for (const name of ['braces', 'micromatch']) {
    // Host tooling can expose unrelated global modules via NODE_PATH. Check
    // every project-local location searched by this consumer, not the host.
    for (const directory of consumerRequire.resolve.paths(name) ?? []) {
      if (directory.startsWith(`${resolve()}${sep}`)) {
        expect(existsSync(join(directory, name)), join(directory, name)).toBe(false);
      }
    }
  }
});

it('preserves files, extensions, negatives, deduplication, escapes, links and hidden-file defaults', () => {
  const root = fixture();
  const cases: [string | string[], string[]][] = [
    ['./src/*.{js,ts}', ['src/1.js', 'src/2.js', 'src/3.js', 'src/a space.js', 'src/a.js', 'src/b.ts', 'src/link.js', 'src/literal(paren).js', 'src/literal{brace}.js', 'src/types.d.ts', 'src/中文.js']],
    ['./src/nested/**/*.js', ['src/nested/deep/c.js', 'src/nested/index.js']],
    [['./src/*.{js,ts}', '!**/*.d.ts'], ['src/1.js', 'src/2.js', 'src/3.js', 'src/a space.js', 'src/a.js', 'src/b.ts', 'src/link.js', 'src/literal(paren).js', 'src/literal{brace}.js', 'src/中文.js']],
    [['!**/*.d.ts', './src/*.{js,ts}'], ['src/1.js', 'src/2.js', 'src/3.js', 'src/a space.js', 'src/a.js', 'src/b.ts', 'src/link.js', 'src/literal(paren).js', 'src/literal{brace}.js', 'src/中文.js']],
    [['./src/a.js', './src/a.js'], ['src/a.js']],
    ['./src/nested', []],
    ['./src/.hidden.js', ['src/.hidden.js']],
    ['./src/.hidden-dir/*.js', ['src/.hidden-dir/hidden.js']],
    ['./src/linked/**/*.js', ['src/linked/deep/c.js', 'src/linked/index.js']],
    ['./src/broken.js', []],
    ['./src/missing*.js', []],
    ['./src/literal\\{brace\\}.js', ['src/literal{brace}.js']],
    ['./src/literal\\(paren\\).js', ['src/literal(paren).js']],
    ['./src/{a,b}.{js,ts}', ['src/a.js', 'src/b.ts']],
    ['./src/[ab].{js,ts}', ['src/a.js', 'src/b.ts']],
    [[], []],
    [['!**/*.js'], []],
  ];
  for (const [patterns, expected] of cases) {
    expect(normalize(adapter.sync(patterns, { cwd: root })), JSON.stringify(patterns)).toEqual(expected.sort());
  }
});

it('preserves absolute and lexical parent prefixes used by generated runtime switch cases', () => {
  const root = fixture();
  expect(adapter.sync('../sibling/*.js', { cwd: resolve(root, 'src') })).toEqual(['../sibling/peer.js']);
  expect(adapter.sync('../src/../sibling/*.js', { cwd: resolve(root, 'src') })).toEqual(['../src/../sibling/peer.js']);
  expect(adapter.sync(`${root}/sibling/*.js`, { cwd: root })).toEqual([`${root}/sibling/peer.js`]);
  expect(adapter.sync('./src/a.js', { cwd: root })).toEqual(['./src/a.js']);
});

it('unescapes supported static directory prefixes without inventing parent segments', () => {
  const root = fixture();
  for (const char of '!()*?[]{}|') {
    const directory = `literal${char}dir`;
    mkdirSync(join(root, directory));
    writeFileSync(join(root, directory, 'a.js'), 'export default 1;');
    expect(adapter.sync(`./literal\\${char}dir/*.js`, { cwd: root })).toEqual([`./${directory}/a.js`]);
  }
});

it('rejects unsupported ranges and regex syntax instead of silently changing module sets', () => {
  for (const pattern of [
    './src/{1..20}.js', './src/{01..03}.js', './src/{1..5..2}.js',
    './src/(a+)+.js', './src/@(a|b).js', './src/*/../*.js', './src/*/./*.js',
    './src/[(a+)+.js', './src/[\\](a+)+.js', './src/{a,aa}+.js',
    './src/{1\\..20}.js', './src/{1.\\.20}.js', './src/{1\\.\\.20}.js',
    './src/{a,b}|a+.js', '!*/../src/*.js', './src/[abc.js',
    './literal\\.dir/*.js', './literal\\-dir/*.js', './literal\\ dir/*.js',
    './literal\\@dir/*.js', './literal\\+dir/*.js', './literal\\adir/*.js',
    './literal\\,dir/*.js', './literal\\\\dir/*.js', './trailing\\',
  ]) assert.throws(() => adapter.sync(pattern), { code: 'ERR_BUILD_GLOB_SYNTAX' });
});

it('rejects unexpected options and invalid pattern inputs before filesystem access', () => {
  for (const options of [null, [], 'cwd', { dot: true }, { onlyFiles: false }, { cwd: 1 }, { cwd: new URL('file:///tmp') }, { [Symbol('option')]: true }]) {
    assert.throws(() => installed.sync('*.js', options), { code: 'ERR_BUILD_GLOB_OPTIONS' });
  }
  for (const patterns of [null, {}, 1, [1], [''], Array.from({ length: 257 }, () => '*.js')]) {
    assert.throws(() => installed.sync(patterns), { code: 'ERR_BUILD_GLOB_PATTERNS' });
  }
});

it('bounds pattern depth and length with controlled errors', () => {
  const cwd = '/nonexistent/ai4figure-glob-fixture';
  for (const pattern of [
    `${'{'.repeat(4000)}a,b${'}'.repeat(4000)}`,
    `${'('.repeat(4000)}a${')'.repeat(4000)}`,
    `${'{('.repeat(33)}a${')}'.repeat(33)}`,
  ]) assert.throws(() => adapter.sync(pattern, { cwd }), { code: 'ERR_BUILD_GLOB_DEPTH' });
  assert.throws(() => adapter.sync('a'.repeat(10_001), { cwd }), { code: 'ERR_BUILD_GLOB_LENGTH' });
});

it('includes adapter changes in the production source fingerprint without touching real source', () => {
  const root = fixture();
  const scripts = join(root, 'scripts');
  mkdirSync(join(scripts, 'dynamic-import-glob'), { recursive: true });
  copyFileSync(resolve('scripts/build-fingerprint.mjs'), join(scripts, 'build-fingerprint.mjs'));
  const target = join(scripts, 'dynamic-import-glob/index.cjs');
  copyFileSync(resolve('scripts/dynamic-import-glob/index.cjs'), target);
  const script = `
    import assert from 'node:assert/strict';
    import { readFileSync, writeFileSync } from 'node:fs';
    const { fingerprintSource } = await import(process.argv[1]);
    const path = process.argv[2];
    const original = readFileSync(path);
    const before = fingerprintSource().digest;
    writeFileSync(path, Buffer.concat([original, Buffer.from('\\n// changed adapter\\n')]));
    assert.notEqual(fingerprintSource().digest, before);
    writeFileSync(path, original);
    assert.equal(fingerprintSource().digest, before);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, pathToFileURL(join(scripts, 'build-fingerprint.mjs')).href, target], {
    encoding: 'utf8', timeout: 5_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});

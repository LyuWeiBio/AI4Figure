import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const entrySource = [
  'export { load as requireLoad, staticValue as requireStatic } from "./require-load.js";',
  'export { load as requireAlias } from "./require-alias.js";',
  'export { load as requireParent } from "./require-parent.js";',
  'export { load as requireRedundantParent } from "./require-redundant-parent.js";',
  'export const importLoad = name => import(`./modules/${name}`);',
  'export const importAlias = name => import("@modules/" + name);',
  'export const importParent = name => import(`../shared/${name}.ts`);',
  'export const importRedundantParent = name => import(`../src/../shared/${name}.ts`);',
  'export const importStatic = () => import("./static.js");',
].join('\n');

function fixture(source = entrySource) {
  // Vite resolves symlinks by default. Use the same physical root for aliases,
  // entry paths and transform observation (macOS /var is /private/var).
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ai4figure-dynamic-import-')));
  temporaryRoots.push(root);
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ private: true, type: 'module' }),
    'src/entry.js': source,
    // Match the reference's separate importers: upstream commonjs 0.10.4
    // repeats imported bindings for overlapping dynamic requires in one file.
    'src/require-load.js': 'export const load = name => require("./modules/" + name); export const staticValue = require("./static.js");',
    'src/require-alias.js': 'export const load = name => require(`@modules/${name}`);',
    'src/require-parent.js': 'export const load = name => require("../shared/" + name + ".ts");',
    'src/require-redundant-parent.js': 'export const load = name => require("../src/../shared/" + name + ".ts");',
    'src/modules/alpha.js': 'export default "alpha-js";',
    // These contain real TypeScript syntax: production Vite must compile them.
    'src/modules/beta.ts': 'const value: string = "beta-ts"; export default value;',
    'src/modules/pkg/index.ts': 'const value: string = "package-index"; export default value;',
    'src/modules/nested/deep.js': 'export default "nested-js";',
    'src/modules/.hidden.js': 'export default "hidden";',
    'src/modules/.hidden-dir/secret.ts': 'const value: string = "hidden-directory"; export default value;',
    'src/static.js': 'export default "static-js";',
    'shared/parent.ts': 'const value: string = "parent-ts"; export default value;',
  };
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${content}\n`);
  }
  return root;
}

function runProbe(source: string, args: string[], timeout: number) {
  // Native subprocess imports bypass Vitest's transforms and module mocks. Its
  // executable is the same Node 22 executable running the repository tests.
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source, ...args], {
    cwd: projectRoot,
    encoding: 'utf8',
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 1024 * 1024,
  });
  const diagnostic = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  expect(result.error, diagnostic).toBeUndefined();
  expect(result.signal, diagnostic).toBeNull();
  expect(result.status, diagnostic).toBe(0);
  return JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '') as unknown;
}

const productionProbe = String.raw`
  import assert from 'node:assert/strict';
  import { existsSync, readFileSync } from 'node:fs';
  import { createRequire } from 'node:module';
  import { dirname, join } from 'node:path';
  import { pathToFileURL } from 'node:url';
  import { build } from 'vite';
  import commonjsEsm from 'vite-plugin-commonjs';
  import dynamicImportEsm from 'vite-plugin-dynamic-import';

  const require = createRequire(import.meta.url);
  const [root, format, matching, outcome] = process.argv.slice(1);
  const loose = matching === 'loose';
  const consumerRequire = createRequire(require.resolve('vite-plugin-dynamic-import'));
  const adapterPath = consumerRequire.resolve('fast-glob');
  const metadata = JSON.parse(readFileSync(join(dirname(adapterPath), 'package.json'), 'utf8'));
  assert.equal(metadata.name, '@ai4figure/dynamic-import-glob');
  assert.equal(metadata.version, '1.0.0');
  assert.strictEqual(consumerRequire('fast-glob'), require(join(process.cwd(), 'scripts/dynamic-import-glob/index.cjs')));
  assert.equal(require('vite-plugin-dynamic-import/package.json').version, '1.6.0');
  assert.equal(require('vite-plugin-commonjs/package.json').version, '0.10.4');
  assert.equal(require('vite/package.json').version, '8.3.5');

  const factories = format === 'ESM'
    ? { commonjs: commonjsEsm, dynamicImport: dynamicImportEsm }
    : { commonjs: require('vite-plugin-commonjs').default, dynamicImport: require('vite-plugin-dynamic-import').default };
  const entry = join(root, 'src/entry.js');
  const transformed = { commonjs: [], dynamicImport: [] };
  const matched = { commonjs: [], dynamicImport: [] };
  function observe(plugin, key) {
    const transform = plugin.transform;
    assert.equal(typeof transform, 'function', 'review changed upstream plugin hook contracts');
    return {
      ...plugin,
      async transform(code, id, ...rest) {
        const result = await transform.call(this, code, id, ...rest);
        if (id.startsWith(root + '/') && result && typeof result === 'object' && result.code) {
          transformed[key].push(result.code);
          assert.ok(result.map, 'the actual plugin transform must retain a sourcemap');
        }
        return result;
      },
    };
  }
  // Omit loose in the loose case so the installed plugins' actual defaults are
  // exercised. onFiles observes real matcher results without changing them.
  const commonjsOptions = {
    dynamic: {
      ...(loose ? {} : { loose: false }),
      onFiles(files) { matched.commonjs.push(...files); return files; },
    },
  };
  const dynamicOptions = {
    ...(loose ? {} : { loose: false }),
    onFiles(files) { matched.dynamicImport.push(...files); return files; },
  };
  const outDir = join(root, 'output');
  const config = {
    configFile: false,
    root,
    logLevel: 'silent',
    resolve: {
      extensions: ['.mjs', '.js', '.ts'],
      alias: [{ find: '@modules', replacement: join(root, 'src/modules') }],
    },
    plugins: [
      observe(factories.commonjs(commonjsOptions), 'commonjs'),
      observe(factories.dynamicImport(dynamicOptions), 'dynamicImport'),
    ],
    build: {
      outDir,
      emptyOutDir: true,
      minify: false,
      sourcemap: true,
      target: 'esnext',
      lib: { entry, formats: ['es'], fileName: () => 'entry.mjs' },
    },
  };

  if (outcome === 'reject') {
    await assert.rejects(build(config), (error) => {
      assert.match(error.message, /brace ranges/);
      assert.doesNotMatch(error.message, /Maximum call stack|RangeError/);
      return true;
    });
    assert.equal(existsSync(join(outDir, 'entry.mjs')), false);
    console.log(JSON.stringify({ rejected: true, format }));
  } else {
    await build(config);
    // These checks distinguish our installed plugins from Vite's own dynamic
    // import transform. Both have already executed their shared glob consumer.
    assert.match(transformed.commonjs.join('\n'), /__matchRequireRuntime\d+__/);
    assert.match(transformed.dynamicImport.join('\n'), /__variableDynamicImportRuntime\d+__/);
    assert.doesNotMatch(transformed.commonjs.join('\n'), /\brequire\s*\(/);
    for (const files of Object.values(matched)) {
      for (const expected of [
        './modules/alpha.js', './modules/beta.ts', './modules/pkg/index.ts',
        '../shared/parent.ts', '../src/../shared/parent.ts',
      ]) assert.ok(files.includes(expected), 'preserve matched lexical path: ' + expected);
      assert.equal(files.some((name) => name.includes('/.hidden')), false);
    }
    const module = await import(pathToFileURL(join(outDir, 'entry.mjs')).href);
    for (const [name, expected] of [
      ['alpha', 'alpha-js'], ['alpha.js', 'alpha-js'], ['beta', 'beta-ts'],
      ['beta.ts', 'beta-ts'], ['pkg', 'package-index'], ['pkg/index.ts', 'package-index'],
    ]) {
      assert.equal(module.requireLoad(name).default, expected);
      assert.equal((await module.importLoad(name)).default, expected);
    }
    assert.equal(module.requireAlias('beta.ts').default, 'beta-ts');
    assert.equal(module.requireAlias('pkg').default, 'package-index');
    assert.equal((await module.importAlias('alpha.js')).default, 'alpha-js');
    assert.equal((await module.importAlias('pkg/index')).default, 'package-index');
    assert.equal(module.requireParent('parent').default, 'parent-ts');
    assert.equal(module.requireRedundantParent('parent').default, 'parent-ts');
    assert.equal((await module.importParent('parent')).default, 'parent-ts');
    assert.equal((await module.importRedundantParent('parent')).default, 'parent-ts');
    assert.equal(module.requireStatic, 'static-js');
    assert.equal((await module.importStatic()).default, 'static-js');
    for (const name of ['missing', '.hidden', '.hidden-dir/secret']) {
      assert.throws(() => module.requireLoad(name), /found module/);
      await assert.rejects(module.importLoad(name), /Unknown variable dynamic import/);
    }
    if (loose) {
      assert.equal(module.requireLoad('nested/deep').default, 'nested-js');
      assert.equal((await module.importLoad('nested/deep')).default, 'nested-js');
    } else {
      assert.throws(() => module.requireLoad('nested/deep'), /found module/);
      await assert.rejects(module.importLoad('nested/deep'), /Unknown variable dynamic import/);
    }
    assert.equal(existsSync(join(outDir, 'entry.mjs.map')), true);
    console.log(JSON.stringify({ format, matching, adapter: metadata.name, builtAndExecuted: true }));
  }
`;

const invalidInputProbe = String.raw`
  import assert from 'node:assert/strict';
  import { createRequire } from 'node:module';
  import { join } from 'node:path';
  import commonjsEsm from 'vite-plugin-commonjs';
  import dynamicImportEsm from 'vite-plugin-dynamic-import';
  const require = createRequire(import.meta.url);
  const root = process.argv[1];
  const factories = [commonjsEsm, dynamicImportEsm,
    require('vite-plugin-commonjs').default, require('vite-plugin-dynamic-import').default];
  const cases = [
    ['./' + '{'.repeat(3600) + 'a,b' + '}'.repeat(3600) + '/', '.js', 'ERR_BUILD_GLOB_DEPTH'],
    ['./' + 'a'.repeat(10001) + '/', '.js', 'ERR_BUILD_GLOB_LENGTH'],
    ...['(a+)+.js', '[(a+)+.js', '[\\](a+)+.js', '{a,aa}+.js', '{a,b}|a+.js',
      '{1..20}.js', '{01..03}.js', '{1..5..2}.js', '@(a|b).js']
      .map((suffix) => ['./adversarial/', suffix, 'ERR_BUILD_GLOB_SYNTAX']),
    ['./modules/', '/../alpha.js', 'ERR_BUILD_GLOB_SYNTAX'],
  ];
  let rejected = 0;
  for (let index = 0; index < factories.length; index += 1) {
    for (const [prefix, suffix, expected] of cases) {
      const plugin = factories[index]();
      plugin.configResolved({
        root,
        resolve: { extensions: ['.js', '.ts'], alias: [] },
        optimizeDeps: {},
        createResolver: () => async () => undefined,
      });
      const callee = index % 2 === 0 ? 'require' : 'import';
      const source = 'export const load = name => ' + callee + '(' + JSON.stringify(prefix) +
        ' + name + ' + JSON.stringify(suffix) + ');';
      await assert.rejects(plugin.transform(source, join(root, 'src/hostile.js')), (error) => {
        assert.equal(error.code, expected, prefix.slice(0, 80) + suffix);
        assert.doesNotMatch(error.message, /Maximum call stack|RangeError/);
        rejected += 1;
        return true;
      });
    }
  }
  console.log(JSON.stringify({ rejected }));
`;

describe('installed dynamic import plugins and production bundling', () => {
  for (const format of ['ESM', 'CommonJS']) {
    for (const matching of ['strict', 'loose']) {
      it(`${format} plugins build and execute dynamic import/require with ${matching} matching`, () => {
        const root = fixture();
        expect(runProbe(productionProbe, [root, format, matching, 'execute'], 30_000)).toEqual({
          format,
          matching,
          adapter: '@ai4figure/dynamic-import-glob',
          builtAndExecuted: true,
        });
      }, 35_000);
    }
  }

  it('CJS and ESM transforms reject unsupported and excessive input in a bounded native subprocess', () => {
    const root = fixture();
    const adversarial = join(root, 'src/adversarial');
    mkdirSync(adversarial);
    // Near misses exercise the previously hazardous matcher inputs while the
    // timeout prevents a regression from stalling the complete Vitest worker.
    for (const prefix of ['', '[', ']', '\\']) {
      writeFileSync(join(adversarial, `${prefix}${'a'.repeat(64)}!.js`), 'export default 1;\n');
    }
    expect(runProbe(invalidInputProbe, [root], 10_000)).toEqual({ rejected: 48 });
  }, 15_000);

  it('a real production build refuses unsupported ranges before emitting a runnable entry', () => {
    const root = fixture('export const load = name => import("./modules/" + name + "{1..3}.js");');
    expect(runProbe(productionProbe, [root, 'ESM', 'strict', 'reject'], 10_000)).toEqual({
      rejected: true,
      format: 'ESM',
    });
    expect(existsSync(join(root, 'output/entry.mjs'))).toBe(false);
  }, 15_000);
});

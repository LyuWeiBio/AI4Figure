# Dynamic-import glob adapter

This is a project-maintained adapter, **not an upstream fast-glob release or a
general drop-in replacement**. The root override applies only to
`vite-plugin-dynamic-import@1.6.0`, including its use by
`vite-plugin-commonjs@0.10.4`.

The inspected consumer calls only `fastGlob.sync(fileGlobs, { cwd })`. This
adapter implements that contract using the maintained `tinyglobby@0.2.17`
package, which was already in the Vite dependency tree. It does not load or
delegate to the previous fast-glob → micromatch → braces implementation.
The independent package name makes this replacement visible in npm metadata.
The root `fast-glob` dependency is a `file:` alias to this package; the scoped
override references it as `$fast-glob`. This anchors local-file resolution at the
repository root and makes clean `npm ci` reproducible, rather than resolving a
relative override inside the installed consumer directory.

## Compatibility boundary

- Supports file-only results, relative and absolute patterns, positive/negative
  patterns, globstars, extension brace lists, ordinary parent-directory paths,
  deduplication, symbolic links and escaped literal `! ( ) * ? [ ] { } |` names.
- Disables tinyglobby's directory expansion to match fast-glob's defaults.
- Preserves lexical static prefixes (including redundant `../src/../`) because
  the consuming plugin uses returned paths to build runtime import/require
  switch cases. Matching sets are covered by fixtures; directory enumeration
  order is not a stable API guarantee.
- Only `cwd` is accepted as an option. An upstream caller adding other options
  must be reviewed, not silently ignored.
- Rejects other backslash escapes, including redundant escapes of `.`, `-`,
  spaces, `+`, `@`, commas, ordinary letters, literal backslashes and a trailing
  backslash. The two matchers do not agree on these forms; unsupported syntax
  raises `ERR_BUILD_GLOB_SYNTAX` instead of silently changing module sets.
- Limits a call to 256 patterns, 10,000 characters per pattern and nesting depth
  64. These limits are build-input guards, not a sandbox or a universal defense
  against every possible glob/regular-expression resource-exhaustion pattern.
- Rejects brace ranges (`{1..20}`, zero-padding and steps), unescaped
  parentheses/`+`/`|`/extglob syntax, unclosed character classes, and `.`/`..` segments after a wildcard with
  `ERR_BUILD_GLOB_SYNTAX`. Those are outside this adapter's supported subset.
  Use explicit paths, escaped literal parentheses or comma-separated extension
  lists. In particular, tinyglobby's numeric range semantics differ from
  fast-glob; silently returning a different module set is not acceptable.

This changes advanced build-time glob behavior, not uploaded figures, model
requests, generated scientific scripts or application runtime data handling. It is not a
security boundary for arbitrary untrusted source trees; only build trusted app
source, as before.

## Maintenance

Run both `tests/glob-compat.test.ts` and `tests/dynamic-import-glob.test.ts`
when changing the adapter, matcher, or either consuming plugin. The latter
builds and executes isolated production bundles with the real CJS/ESM plugin
entry points, including strict and default loose matching.

Keep the override scoped and exact-versioned. When upstream replaces
the old chain, remove this directory and the override together, regenerate
the lockfile and rerun clean installation, audit, lint, type checking, full
tests, startup smoke tests and the README production-only installation and build. Do not suppress
audit findings or pretend the local package is a patched official release.

References:

- [Upstream advisory](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm)
- [tinyglobby migration guide](https://superchupu.dev/tinyglobby/migration)

The original braces advisory was withdrawn on 2026-10-23. Its historical
findings must not be reported as current vulnerabilities or used to claim an
audit reduction caused by this adapter. Retaining this requested replacement
removes the old implementation but carries the maintenance and compatibility
limits above. On 2026-10-26 the fresh AI4Figure baseline audit instead reported
Zod and fast-uri; those are fixed separately with genuine upstream releases.

## AI4Figure integration

Ported from [agent-science-workbench PR #2](https://github.com/LyuWeiBio/agent-science-workbench/pull/2),
head `306385d17e82a35a5859eb24ed2598b4262146e3`. The private name and Node engine
identify this project. Review found and fixed one static-prefix omission for
escaped `|`, and narrowed other escapes to the verified set above. Differential
fixtures compare supported escaped directory names with fast-glob 3.3.3;
unverified escapes now fail explicitly.

This directory lives under `scripts/` so ESLint and the existing production
source fingerprint cover it. Moving it under `build/` would omit both checks.
The root alias is a production dependency because the documented
`npm ci --omit=dev` workflow still builds the app.

AI4Figure uses Vinext 1.0.0-beta.8, Vite 8.3.5 and plugin-rsc 0.5.34 on
Node 22.23.2–22.x; the reference used Vinext 1.2.0, Vite 8.3.4 and plugin-rsc
0.5.38. Only the CommonJS and dynamic-import consumer versions match.
There are currently no variable dynamic imports/requires in `app/` or `lib/`,
so the regression suite also builds and executes isolated production fixtures
with the real installed plugins. It runs automatically as part of `npm test`.

Numeric ranges, extglobs and the other excluded forms must not be silently
accepted if future source changes introduce them. Prefer explicit module maps
or supported glob syntax; review and test an upstream replacement before
expanding this contract. Recheck both the installed packages and complete audit
when either consuming plugin or tinyglobby changes.

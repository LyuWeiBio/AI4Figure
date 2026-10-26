"use strict";
/* eslint @typescript-eslint/no-require-imports: "off" -- The upstream plugin has a CommonJS entry point. */

const { globSync } = require("tinyglobby");
const path = require("node:path");

const MAX_PATTERNS = 256;
const MAX_PATTERN_LENGTH = 10_000;
const MAX_NESTING = 64;

function failure(code, message) {
  return Object.assign(new Error(`[dynamic-import-glob] ${message}`), { code });
}

/**
 * Deliberately implements only the contract used by vite-plugin-dynamic-import
 * 1.6.0: sync(string | string[], { cwd }). Unsupported options fail explicitly
 * so an upstream change cannot silently alter the build's matching semantics.
 */
function sync(patterns, options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw failure("ERR_BUILD_GLOB_OPTIONS", "options must be an object");
  }
  if (Reflect.ownKeys(options).some((key) => key !== "cwd")) {
    throw failure("ERR_BUILD_GLOB_OPTIONS", "only the cwd option is supported");
  }
  if (options.cwd !== undefined && typeof options.cwd !== "string") {
    throw failure("ERR_BUILD_GLOB_OPTIONS", "cwd must be a string");
  }
  const inputs = typeof patterns === "string" ? [patterns] : patterns;
  if (!Array.isArray(inputs) || inputs.length > MAX_PATTERNS) {
    throw failure("ERR_BUILD_GLOB_PATTERNS", `expected at most ${MAX_PATTERNS} patterns`);
  }
  for (const pattern of inputs) {
    validatePattern(pattern);
    staticPrefix(pattern.startsWith("!") ? pattern.slice(1) : pattern);
  }
  if (!inputs.length) return [];
  const cwd = options.cwd ?? process.cwd();
  const exclusions = inputs.filter((pattern) => pattern.startsWith("!"));
  const matches = new Set();
  for (const pattern of inputs) {
    if (pattern.startsWith("!")) continue;
    const prefix = staticPrefix(pattern);
    for (const file of globSync([pattern, ...exclusions], {
      cwd,
      // tinyglobby otherwise expands literal directories, unlike fast-glob.
      expandDirectories: false,
      onlyFiles: true,
      dot: false,
      followSymbolicLinks: true,
      absolute: path.isAbsolute(pattern),
    })) {
      // The plugin builds runtime switch cases from these paths. Preserve the
      // caller's lexical prefix (including ../src/../), not just the same file.
      const suffix = path.relative(path.resolve(cwd, prefix), path.resolve(cwd, file));
      matches.add(prefix + suffix.split(path.sep).join("/"));
    }
  }
  return [...matches];
}

function staticPrefix(pattern) {
  let dynamicAt = pattern.length;
  for (let index = 0; index < pattern.length; index += 1) {
    if (pattern[index] === "\\") index += 1;
    else if ("*?{[(".includes(pattern[index])) {
      dynamicAt = index;
      break;
    }
  }
  if (pattern.slice(dynamicAt).split("/").some((part) => part === "." || part === "..")) {
    throw failure("ERR_BUILD_GLOB_SYNTAX", "dot segments after a wildcard are not supported");
  }
  const slash = pattern.lastIndexOf("/", dynamicAt);
  return pattern.slice(0, slash + 1).replace(/\\([!()*?[\]{}|])/g, "$1");
}

function validatePattern(pattern) {
  if (typeof pattern !== "string" || !pattern.length) {
    throw failure("ERR_BUILD_GLOB_PATTERNS", "patterns must be non-empty strings");
  }
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw failure("ERR_BUILD_GLOB_LENGTH", `pattern exceeds ${MAX_PATTERN_LENGTH} characters`);
  }
  // Bound nesting before parsing, regex generation, or filesystem traversal.
  // Escaped characters and character classes are literal for this guard.
  // This is a conservative build-input limit, not a general glob parser.
  let braces = 0;
  let parentheses = 0;
  let characterClass = false;
  let unsupportedRegex = false;
  let unsupportedRange = false;
  let previousBraceDot = false;
  for (let index = 0; index < pattern.length; index += 1) {
    let char = pattern[index];
    if (char === "\\") {
      index += 1;
      char = pattern[index];
      // The matchers disagree on redundant escapes such as \\. and \\@.
      // Only accept the literal metacharacters verified against fast-glob.
      if (!char || !"!()*?[]{}|".includes(char)) {
        throw failure("ERR_BUILD_GLOB_SYNTAX", "only escaped ! ( ) * ? [ ] { } | literals are supported");
      }
      previousBraceDot = false;
      continue;
    }
    if (char === "(" || char === ")" || char === "+" || char === "|") unsupportedRegex = true;
    if (characterClass) {
      if (char === "]") characterClass = false;
      continue;
    }
    if (char === "[") characterClass = true;
    else if (char === "{") braces += 1;
    else if (char === "(") {
      parentheses += 1;
    }
    else if (char === "}") braces = Math.max(0, braces - 1);
    else if (char === ")") parentheses = Math.max(0, parentheses - 1);
    if (braces + parentheses > MAX_NESTING) {
      throw failure("ERR_BUILD_GLOB_DEPTH", `pattern nesting exceeds ${MAX_NESTING}`);
    }
    if (braces && char === ".") {
      if (previousBraceDot) unsupportedRange = true;
      previousBraceDot = true;
    } else previousBraceDot = false;
  }
  if (unsupportedRegex || unsupportedRange || characterClass) {
    throw failure("ERR_BUILD_GLOB_SYNTAX", "unescaped regex/extglob syntax, brace ranges and unclosed character classes are not supported; use explicit paths or comma-separated extensions");
  }
}

module.exports = Object.freeze({ sync });

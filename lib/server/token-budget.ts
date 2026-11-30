import { CONTEXT_SAFETY_TOKENS } from './credential-input';

// Approximate token usage per character class without a provider tokenizer.
// - ASCII: English averages about 4 characters per token; 0.3 tokens per
//   character leaves margin for numbers, gene symbols and punctuation.
// - CJK, kana, Hangul and other non-ASCII text (Greek letters, µ, ±, …):
//   estimate one token per code point; a tokenizer may use more for rare symbols.
// Integer tenths avoid rounding away the last character of an exact fit.
function characterCost(character: string, jsonString: boolean) {
  const code = character.codePointAt(0)!;
  if (jsonString) {
    // Match promptJson: angle brackets, lone surrogates and most controls use
    // six ASCII characters. Quotes, backslashes and short controls use two.
    if (code === 60 || code === 62 || (code >= 0xd800 && code <= 0xdfff)) return 18;
    if (code < 32) return [8, 9, 10, 12, 13].includes(code) ? 6 : 18;
    if (code === 34 || code === 92) return 6;
  }
  return code < 128 ? 3 : 10;
}

export function promptJson(value: string | readonly unknown[]) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

export function estimateTokens(text: string) {
  let cost = 0;
  for (const character of text) cost += characterCost(character, false);
  return Math.ceil(cost / 10);
}

export type FittedText = {
  text: string;
  truncated: boolean;
  originalCharacters: number;
  keptCharacters: number;
  estimatedTokens: number;
};

// Keeps the longest prefix whose estimated size fits maxTokens. Iterates by
// code point so a surrogate pair is never split.
export function fitTextToTokenBudget(text: string, maxTokens: number, format: 'text' | 'json-string' = 'text'): FittedText {
  const limit = 10 * Math.max(0, Math.floor(maxTokens));
  let cost = 0;
  let keptCharacters = 0;
  let keptCodeUnits = 0;
  let totalCharacters = 0;
  let fits = true;
  for (const character of text) {
    totalCharacters += 1;
    if (!fits) continue;
    const next = cost + characterCost(character, format === 'json-string');
    if (next > limit) {
      fits = false;
      continue;
    }
    cost = next;
    keptCharacters += 1;
    keptCodeUnits += character.length;
  }
  return {
    text: fits ? text : text.slice(0, keptCodeUnits),
    truncated: !fits,
    originalCharacters: totalCharacters,
    keptCharacters,
    estimatedTokens: Math.ceil(cost / 10),
  };
}

const MAX_INPUT_TOKEN_BUDGET = 120_000;

// The configured output limit is reserved in full: the report schema requires
// complete Python and R code, and reasoning models count thinking tokens
// against the same limit.
export function contextTokenBudget(credential: { contextTokens: number; maxOutputTokens: number }) {
  const available = credential.contextTokens - credential.maxOutputTokens - CONTEXT_SAFETY_TOKENS;
  return Math.max(0, Math.min(MAX_INPUT_TOKEN_BUDGET, available));
}

export function legendTruncationNotice(fitted: FittedText, label?: string) {
  const owner = label ? `（${label}）` : '';
  return `Figure legend 超出模型上下文预算${owner}：原文 ${fitted.originalCharacters.toLocaleString('en-US')} 字，仅发送前 ${fitted.keptCharacters.toLocaleString('en-US')} 字（约 ${fitted.estimatedTokens.toLocaleString('en-US')} tokens）。截断部分未参与分析，请缩短 legend 或提高上下文预算后重试。`;
}

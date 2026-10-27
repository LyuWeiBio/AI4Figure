import { CONTEXT_SAFETY_TOKENS } from './credential-input';

// Providers bill and cap prompts in tokens, not characters. Without the
// model's own tokenizer, estimate conservatively per character class so a
// caption is never assumed to fit when it does not:
// - ASCII: English averages about 4 characters per token; 0.3 tokens per
//   character leaves margin for numbers, gene symbols and punctuation.
// - CJK, kana, Hangul and other non-ASCII text (Greek letters, µ, ±, …):
//   up to one token per character, often more for rare symbols.
const ASCII_TOKENS_PER_CHARACTER = 0.3;
const OTHER_TOKENS_PER_CHARACTER = 1;

function characterTokens(codePoint: number) {
  return codePoint < 0x80 ? ASCII_TOKENS_PER_CHARACTER : OTHER_TOKENS_PER_CHARACTER;
}

export function estimateTokens(text: string) {
  let tokens = 0;
  for (const character of text) tokens += characterTokens(character.codePointAt(0) || 0);
  return Math.ceil(tokens);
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
export function fitTextToTokenBudget(text: string, maxTokens: number): FittedText {
  const limit = Math.max(0, Math.floor(maxTokens));
  let tokens = 0;
  let keptCharacters = 0;
  let keptCodeUnits = 0;
  let totalCharacters = 0;
  let fits = true;
  for (const character of text) {
    totalCharacters += 1;
    if (!fits) continue;
    const next = tokens + characterTokens(character.codePointAt(0) || 0);
    if (next > limit) {
      fits = false;
      continue;
    }
    tokens = next;
    keptCharacters += 1;
    keptCodeUnits += character.length;
  }
  return {
    text: fits ? text : text.slice(0, keptCodeUnits),
    truncated: !fits,
    originalCharacters: totalCharacters,
    keptCharacters,
    estimatedTokens: Math.ceil(tokens),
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

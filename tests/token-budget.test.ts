import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_OUTPUT_TOKENS } from '@/lib/credential-limits';
import { parseCredential } from '@/lib/server/credential-input';
import { contextTokenBudget, estimateTokens, fitTextToTokenBudget, legendTruncationNotice, promptJson } from '@/lib/server/token-budget';

describe('token budget', () => {
  it('estimates CJK and symbols conservatively instead of counting characters as tokens', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('a'.repeat(10))).toBe(3);
    expect(estimateTokens('图注'.repeat(5))).toBe(10);
    expect(estimateTokens('µ±α')).toBe(3);
    // Mixed text adds per character class.
    expect(estimateTokens('IL-6 表达')).toBe(Math.ceil(5 * 0.3 + 2));
  });

  it('keeps short text untouched and reports how much of a long text was kept', () => {
    expect(fitTextToTokenBudget('short legend', 100)).toEqual({ text: 'short legend', truncated: false, originalCharacters: 12, keptCharacters: 12, estimatedTokens: 4 });
    const fitted = fitTextToTokenBudget('中'.repeat(50), 20);
    expect(fitted).toMatchObject({ text: '中'.repeat(20), truncated: true, originalCharacters: 50, keptCharacters: 20, estimatedTokens: 20 });
    expect(fitTextToTokenBudget('anything', 0)).toMatchObject({ text: '', truncated: true, keptCharacters: 0 });
  });

  it('never splits a surrogate pair', () => {
    const fitted = fitTextToTokenBudget('😀😀😀', 2);
    expect(fitted.text).toBe('😀😀');
    expect(fitted.keptCharacters).toBe(2);
    expect(fitted.originalCharacters).toBe(3);
  });

  it('fits the serialized text including markup, quotes, supplementary characters and controls', () => {
    const source = '<a\n"b\\>\u0000\ud800图😀';
    for (let budget = 0; budget <= 20; budget++) {
      const fitted = fitTextToTokenBudget(source, budget, 'json-string');
      const sent = promptJson(fitted.text).slice(1, -1);
      expect(fitted.estimatedTokens).toBe(estimateTokens(sent));
      expect(fitted.estimatedTokens).toBeLessThanOrEqual(budget);
      if (fitted.truncated) {
        const plusOne = [...source].slice(0, fitted.keptCharacters + 1).join('');
        expect(estimateTokens(promptJson(plusOne).slice(1, -1))).toBeGreaterThan(budget);
      }
    }
  });

  it('reserves the full configured output limit when sizing input', () => {
    expect(contextTokenBudget({ contextTokens: 128_000, maxOutputTokens: 32_000 })).toBe(80_000);
    expect(contextTokenBudget({ contextTokens: 1_048_576, maxOutputTokens: 32_000 })).toBe(120_000);
    expect(contextTokenBudget({ contextTokens: 32_768, maxOutputTokens: 16_767 })).toBe(1);
  });

  it('names the original and kept size in the truncation notice', () => {
    const notice = legendTruncationNotice(fitTextToTokenBudget('中'.repeat(20_000), 12_000), '综合阶段');
    expect(notice).toContain('20,000');
    expect(notice).toContain('12,000');
    expect(notice).toContain('综合阶段');
  });

  it('defaults new profiles to a report-sized output limit within the context window', () => {
    const base = { provider: 'openai', model: 'gpt-5.6-terra', apiKey: 'sk-test-12345678', endpoint: 'https://api.openai.com/v1' };
    expect(parseCredential(base).maxOutputTokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
    expect(DEFAULT_MAX_OUTPUT_TOKENS).toBeGreaterThanOrEqual(16_000);
    expect(parseCredential({ ...base, contextTokens: 32_768 }).maxOutputTokens).toBe(16_767);
    // An explicit setting is respected as-is.
    expect(parseCredential({ ...base, maxOutputTokens: 8_000 }).maxOutputTokens).toBe(8_000);
  });
});

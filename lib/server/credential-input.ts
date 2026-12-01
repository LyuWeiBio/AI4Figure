import { API_KEY_CHARACTER_MESSAGE, API_KEY_PATTERN, DEFAULT_MAX_OUTPUT_TOKENS } from '../credential-limits';
import { resolveProviderEndpoint } from '../provider-config';
import type { ProviderId, ReasoningEffort } from '../types';
import type { ProviderCredential } from './provider-client';
import { authorizeProviderEndpoint } from './provider-security';

export const MIN_CONTEXT_TOKENS = 32_768;
export const CONTEXT_SAFETY_TOKENS = 16_000;

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function textValue(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

export function normalizeEffort(value: unknown): ReasoningEffort {
  return value === 'minimal' || value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh' || value === 'max'
    ? value
    : 'default';
}

export function parseCredential(value: unknown, index = 0): ProviderCredential {
  const entry = objectValue(value);
  const provider = entry.provider;
  if (provider !== 'openai' && provider !== 'anthropic' && provider !== 'gemini' && provider !== 'kimi' && provider !== 'compatible') {
    throw new Error('模型提供商无效。');
  }
  const model = textValue(entry.model);
  const apiKey = textValue(entry.apiKey);
  if (model.length > 160) throw new Error('模型 ID 不能超过 160 个字符。');
  if (!model || !/^[A-Za-z0-9._:/@-]+$/.test(model)) throw new Error('模型 ID 格式无效。');
  if (apiKey.length < 8 || apiKey.length > 4_096) throw new Error('API Key 格式无效。');
  // Keys travel in an HTTP header, which cannot carry anything but Latin-1;
  // a pasted zero-width space or smart quote would otherwise surface as a
  // misleading network error.
  if (!API_KEY_PATTERN.test(apiKey)) throw new Error(API_KEY_CHARACTER_MESSAGE);
  const contextTokens = entry.contextTokens === undefined ? 128_000 : Number(entry.contextTokens);
  const maxOutputTokens = entry.maxOutputTokens === undefined ? Math.min(DEFAULT_MAX_OUTPUT_TOKENS, contextTokens - CONTEXT_SAFETY_TOKENS - 1) : Number(entry.maxOutputTokens);
  if (!Number.isInteger(contextTokens) || contextTokens < MIN_CONTEXT_TOKENS || contextTokens > 2_000_000) throw new Error(`上下文预算至少需要 ${MIN_CONTEXT_TOKENS.toLocaleString()} tokens。`);
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 2_048 || maxOutputTokens > 131_072 || maxOutputTokens + CONTEXT_SAFETY_TOKENS >= contextTokens) {
    throw new Error(`最大输出 tokens 需给系统提示、图片和输入至少预留 ${CONTEXT_SAFETY_TOKENS.toLocaleString()} tokens。`);
  }
  const endpointInput = textValue(entry.endpoint);
  if (endpointInput.length > 2_048) throw new Error('兼容 API 地址过长。');
  const endpoint = resolveProviderEndpoint(provider, endpointInput);
  authorizeProviderEndpoint(provider, endpoint);
  return {
    id: textValue(entry.id).slice(0, 120) || `model-${index}`,
    label: textValue(entry.label).slice(0, 80) || `模型 ${index + 1}`,
    provider: provider as ProviderId,
    model,
    endpoint,
    apiKey,
    reasoningEffort: normalizeEffort(entry.reasoningEffort),
    contextTokens,
    maxOutputTokens,
    structuredMode: provider === 'compatible' && (entry.structuredMode === 'native-schema' || entry.structuredMode === 'json-object')
      ? entry.structuredMode
      : undefined,
  };
}

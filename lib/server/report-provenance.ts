import type { FigureReportProvenance, ReasoningEffort } from '@/lib/types';
import type { FittedText } from './token-budget';

const encoder = new TextEncoder();

export async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// A short, stable fingerprint of everything that defines the model contract:
// the system prompt and the JSON schema. Any wording or schema change yields a
// new version, so saved reports can be traced to the instructions they used.
export async function promptVersion(systemPrompt: string, schema: unknown) {
  return `sha256:${(await sha256Hex(`${systemPrompt}\n${JSON.stringify(schema)}`)).slice(0, 16)}`;
}

export function reportProvenance(input: {
  stage: 'independent' | 'synthesis';
  promptVersion: string;
  credential: { reasoningEffort: ReasoningEffort; contextTokens: number; maxOutputTokens: number };
  structuredMode: 'native-schema' | 'json-object';
  imageSha256: string;
  legendSha256: string;
  legend: FittedText;
}): FigureReportProvenance {
  return {
    stage: input.stage,
    prompt_version: input.promptVersion,
    reasoning_effort: input.credential.reasoningEffort,
    context_tokens: input.credential.contextTokens,
    max_output_tokens: input.credential.maxOutputTokens,
    structured_mode: input.structuredMode,
    // The hash covers the exact base64 payload sent to the provider, after
    // client-side normalization, not the original file on disk.
    image_sha256: input.imageSha256,
    legend_sha256: input.legendSha256,
    legend_characters: input.legend.originalCharacters,
    legend_characters_sent: input.legend.keptCharacters,
  };
}

import { describe, expect, it } from 'vitest';
import { commitCredentialVersioned, isCredentialStorageReset, normalizeCredentialSnapshotSelection, sharesCredentialOrigin, shouldApplyCredentialSnapshot } from '@/lib/client/credential-state';
import type { ModelCredential } from '@/lib/types';

function credential(overrides: Partial<ModelCredential> = {}): ModelCredential {
  return {
    id: 'credential-1',
    label: 'OpenAI',
    provider: 'openai',
    model: 'gpt-5.6-terra',
    endpoint: 'https://api.openai.com/v1/responses',
    apiKey: 'sk-test-12345678',
    reasoningEffort: 'medium',
    contextTokens: 128_000,
    maxOutputTokens: 8_000,
    keyHint: '•••• 5678',
    secretPersistence: 'session',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('credential endpoint edits', () => {
  it('can retain the key for path edits on the same HTTPS origin', () => {
    expect(sharesCredentialOrigin('https://GATEWAY.example:443/v1', 'https://gateway.example/v2')).toBe(true);
  });

  it.each([
    ['https://first.example/v1', 'https://second.example/v1'],
    ['https://first.example/v1', ''],
    ['', 'https://second.example/v1'],
    ['https://first.example/v1', 'https://first.example:8443/v1'],
    ['https://first.example/v1', 'http://first.example/v1'],
  ])('clears the previous key when replacing %s with %s', (current, next) => {
    expect(sharesCredentialOrigin(current, next)).toBe(false);
  });
});

describe('versioned credential commits', () => {
  it('does not restore a credential deleted while validation was in flight', () => {
    const stale = credential({ updatedAt: 'old' });
    expect(commitCredentialVersioned([], { ...stale, updatedAt: 'new' }, 'old')).toEqual({ ok: false, reason: 'deleted' });
  });

  it('does not overwrite a credential edited while validation was in flight', () => {
    const current = credential({ updatedAt: 'other-tab' });
    expect(commitCredentialVersioned([current], credential({ updatedAt: 'new' }), 'old')).toEqual({ ok: false, reason: 'conflict' });
  });

  it('commits only when the expected version still matches', () => {
    const current = credential({ updatedAt: 'old' });
    const updated = credential({ label: 'Updated', updatedAt: 'new' });
    const decision = commitCredentialVersioned([current], updated, 'old');
    expect(decision.ok).toBe(true);
    if (decision.ok) expect(decision.next[0].label).toBe('Updated');
  });

  it('rejects a 21st credential in one persistence class without dropping an existing entry', () => {
    const current = Array.from({ length: 20 }, (_, index) => credential({
      id: `credential-${index + 1}`,
      label: `Credential ${index + 1}`,
    }));
    const snapshot = [...current];
    const decision = commitCredentialVersioned(current, credential({ id: 'credential-21' }));
    expect(decision).toEqual({ ok: false, reason: 'limit' });
    expect(current).toEqual(snapshot);
  });
});

describe('credential snapshot generation gate', () => {
  it('rejects a load that started before a fail-closed or newer operation', () => {
    expect(shouldApplyCredentialSnapshot(4, 5, 12, 12)).toBe(false);
  });

  it('rejects a snapshot older than the revision already observed by this tab', () => {
    expect(shouldApplyCredentialSnapshot(5, 5, 11, 12)).toBe(false);
  });

  it('accepts only the current generation at the current or a newer revision', () => {
    expect(shouldApplyCredentialSnapshot(5, 5, 12, 12)).toBe(true);
    expect(shouldApplyCredentialSnapshot(5, 5, 13, 12)).toBe(true);
  });

  it('treats a current-generation load below the held revision as a storage reset', () => {
    // Site data cleared while the tab was open: the vault restarts at revision 0.
    expect(isCredentialStorageReset(5, 5, 0, 3)).toBe(true);
    expect(isCredentialStorageReset(4, 5, 0, 3)).toBe(false);
    expect(isCredentialStorageReset(5, 5, 3, 3)).toBe(false);
  });
});

describe('snapshot selection normalization', () => {
  it('never leaves a missing-endpoint credential selected after reconciliation', () => {
    const unusable = credential({ id: 'unusable', endpoint: null });
    const usable = credential({ id: 'usable' });
    expect(normalizeCredentialSnapshotSelection([unusable, usable], unusable.id)).toEqual({
      credentials: [unusable, usable],
      selectedId: usable.id,
    });
    expect(normalizeCredentialSnapshotSelection([unusable], unusable.id).selectedId).toBe('');
  });
});

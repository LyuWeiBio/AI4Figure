import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBKeyRange, IDBObjectStore, indexedDB } from 'fake-indexeddb';
import { clearCredentialVault, CredentialVaultConflictError, CredentialVaultPartialClearError, invalidateCredentialVaultOperations, loadCredentialVault, saveCredentialVault } from '@/lib/client/credential-vault';
import type { ModelCredential } from '@/lib/types';

const databaseName = 'ai4figure-credentials';

class MemoryStorage implements Storage {
  readonly values = new Map<string, string>();
  failWhen?: (key: string, value: string) => boolean;
  failRemoveWhen?: (key: string) => boolean;
  afterGet?: (key: string, value: string | null) => void;
  beforeRemove?: (key: string) => void;
  failEnumerate = false;

  get length() {
    if (this.failEnumerate) throw new DOMException('denied', 'SecurityError');
    return this.values.size;
  }
  clear() { this.values.clear(); }
  getItem(key: string) {
    const value = this.values.get(key) ?? null;
    this.afterGet?.(key, value);
    return value;
  }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string) {
    this.beforeRemove?.(key);
    if (this.failRemoveWhen?.(key)) throw new DOMException('denied', 'SecurityError');
    this.values.delete(key);
  }
  setItem(key: string, value: string) {
    if (this.failWhen?.(key, value)) throw new DOMException('quota', 'QuotaExceededError');
    this.values.set(key, String(value));
  }
}

function credential(persistence: ModelCredential['secretPersistence'] = 'session', id = 'credential-1'): ModelCredential {
  return {
    id,
    label: `OpenAI ${id}`,
    provider: 'openai',
    model: 'gpt-5.6-terra',
    endpoint: 'https://api.openai.com/v1/responses',
    apiKey: `sk-super-secret-${id}-12345678`,
    reasoningEffort: 'medium',
    contextTokens: 128_000,
    maxOutputTokens: 8_000,
    keyHint: '•••• 5678',
    secretPersistence: persistence,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function profileFor(entry: ModelCredential) {
  const profile: Partial<ModelCredential> = { ...entry };
  delete profile.apiKey;
  return profile;
}

function installStorage() {
  const sessionStorage = new MemoryStorage();
  const localStorage = new MemoryStorage();
  vi.stubGlobal('window', { sessionStorage, localStorage });
  return { sessionStorage, localStorage };
}

function markSessionAsNative(sessionStorage: Storage) {
  sessionStorage.setItem('ai4figure-credential-legacy-v1-source-v4', JSON.stringify({
    version: 1,
    fingerprint: 'absent',
    derivedIds: [],
  }));
}

function deleteDatabase() {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(databaseName);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('database blocked'));
  });
}

function putRawPersistent(value: unknown) {
  return new Promise<void>((resolve, reject) => {
    const open = indexedDB.open(databaseName, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('vault');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('vault', 'readwrite');
      tx.objectStore('vault').put(value, 'remembered');
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    };
  });
}

function getRawPersistent() {
  return new Promise<unknown>((resolve, reject) => {
    const open = indexedDB.open(databaseName, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('vault');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('vault', 'readonly');
      const request = tx.objectStore('vault').get('remembered');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      tx.oncomplete = () => db.close();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    };
  });
}

beforeEach(async () => {
  vi.stubGlobal('indexedDB', indexedDB);
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  await deleteDatabase();
});

afterEach(async () => {
  await deleteDatabase();
  vi.unstubAllGlobals();
});

describe('credential vault persistence', () => {
  it('keeps API keys in the current session by default', async () => {
    const { sessionStorage, localStorage } = installStorage();
    await saveCredentialVault([credential('session')], 'credential-1');
    expect([...sessionStorage.values.values()].join(' ')).toContain('sk-super-secret');
    expect([...localStorage.values.values()].join(' ')).not.toContain('sk-super-secret');
    expect((await loadCredentialVault()).credentials[0].apiKey).toContain('sk-super-secret');
  });

  it('persists an explicitly remembered key in IndexedDB and removes it on clear', async () => {
    const { sessionStorage, localStorage } = installStorage();
    const version = await saveCredentialVault([credential('remembered')], 'credential-1');
    sessionStorage.clear();
    expect((await loadCredentialVault()).credentials[0].secretPersistence).toBe('remembered');
    expect([...localStorage.values.values()].join(' ')).not.toContain('sk-super-secret');
    await clearCredentialVault(version.revision);
    expect((await loadCredentialVault()).credentials).toEqual([]);
  });

  it('round-trips compatible output preferences with their verified configurations', async () => {
    const { sessionStorage } = installStorage();
    const verified = {
      ...credential('session'),
      provider: 'compatible' as const,
      endpoint: 'https://gateway.example/v1/chat/completions',
      structuredMode: 'json-object' as const,
      verifiedAt: '2026-01-01T00:00:00.000Z',
    };
    const remembered = { ...verified, id: 'remembered-mode', secretPersistence: 'remembered' as const };
    const legacy = { ...verified, id: 'legacy-mode', structuredMode: undefined };
    const changed = { ...verified, id: 'normalized-mode', endpoint: 'https://gateway.example/v1' };
    await saveCredentialVault([verified, remembered, legacy, changed], verified.id);
    const restored = (await loadCredentialVault()).credentials;
    const modes = new Map(restored.map(({ id, structuredMode }) => [id, structuredMode]));
    expect(modes.get(verified.id)).toBe('json-object');
    expect(modes.get(remembered.id)).toBe('json-object');
    expect(modes.get(legacy.id)).toBeUndefined();
    expect(modes.get(changed.id)).toBeUndefined();
    sessionStorage.clear();
    expect((await loadCredentialVault()).credentials).toMatchObject([{ id: remembered.id, structuredMode: 'json-object' }]);
  });

  it('round-trips the full combined session and remembered capacity without truncating durable entries', async () => {
    const { sessionStorage } = installStorage();
    const sessionCredentials = Array.from({ length: 20 }, (_, index) => credential('session', `session-${index + 1}`));
    const rememberedCredentials = Array.from({ length: 20 }, (_, index) => credential('remembered', `remembered-${index + 1}`));
    const allCredentials = [...sessionCredentials, ...rememberedCredentials];
    const saved = await saveCredentialVault(allCredentials, sessionCredentials[0].id, 0);

    const restored = await loadCredentialVault();
    expect(restored.credentials).toHaveLength(40);
    expect(new Set(restored.credentials.map((entry) => entry.id))).toEqual(new Set(allCredentials.map((entry) => entry.id)));
    await saveCredentialVault(restored.credentials, restored.selectedId, saved.revision);

    sessionStorage.clear();
    const durableOnly = await loadCredentialVault();
    expect(durableOnly.credentials.map((entry) => entry.id).sort()).toEqual(rememberedCredentials.map((entry) => entry.id).sort());
  });

  it('rejects over-capacity session input without changing the saved vault', async () => {
    installStorage();
    const allowed = Array.from({ length: 20 }, (_, index) => credential('session', `session-${index + 1}`));
    await saveCredentialVault(allowed, allowed[0].id, 0);
    const overCapacity = [...allowed, credential('session', 'session-21')];
    await expect(saveCredentialVault(overCapacity, overCapacity[0].id, 0)).rejects.toThrow(/最多保存/);
    expect((await loadCredentialVault()).credentials.map((entry) => entry.id)).toEqual(allowed.map((entry) => entry.id));
  });

  it('loads an over-capacity v4 vault without truncating credentials or rewriting obsolete fields', async () => {
    installStorage();
    const remembered = Array.from({ length: 21 }, (_, index) => credential('remembered', `remembered-${index + 1}`));
    const raw = {
      kind: 'ai4figure-credential-vault-v4',
      revision: 7,
      clearRevision: 0,
      credentials: remembered,
      selectedId: remembered[20].id,
      sessionBarriers: [],
      legacyClearFence: 'initial',
      legacyTombstones: [],
      legacyV2Bridge: true,
    };
    await putRawPersistent(raw);

    const restored = await loadCredentialVault();
    expect(restored.revision).toBe(7);
    expect(restored.selectedId).toBe(remembered[20].id);
    expect(restored.credentials).toEqual(remembered);
    expect(restored.notice).toMatch(/超限.*全部记录已保留/);
    expect(await getRawPersistent()).toEqual(raw);
  });

  it('allows an over-capacity remembered vault to recover through revisioned deletions', async () => {
    installStorage();
    const remembered = Array.from({ length: 22 }, (_, index) => credential('remembered', `remembered-${index + 1}`));
    await putRawPersistent({
      kind: 'ai4figure-credential-vault-v4',
      revision: 7,
      clearRevision: 0,
      credentials: remembered,
      selectedId: remembered[0].id,
      sessionBarriers: [],
      legacyClearFence: 'initial',
      legacyTombstones: [],
      legacyV2Bridge: true,
    });

    const restored = await loadCredentialVault();
    const firstDeletion = await saveCredentialVault(restored.credentials.slice(0, 21), restored.selectedId, restored.revision);
    expect((await loadCredentialVault()).credentials).toHaveLength(21);
    await saveCredentialVault(restored.credentials.slice(0, 20), restored.selectedId, firstDeletion.revision);
    expect((await loadCredentialVault()).credentials).toHaveLength(20);
  });

  it('keeps an over-capacity session recoverable and rejects overwriting it', async () => {
    const { sessionStorage } = installStorage();
    const sessions = Array.from({ length: 21 }, (_, index) => credential('session', `session-${index + 1}`));
    sessionStorage.setItem('ai4figure-credential-profiles-v2', JSON.stringify(sessions.map(profileFor)));
    sessionStorage.setItem('ai4figure-credential-secrets-v2', JSON.stringify(sessions.map((entry) => ({ credentialId: entry.id, apiKey: entry.apiKey }))));
    markSessionAsNative(sessionStorage);

    const restored = await loadCredentialVault();
    expect(restored.credentials).toEqual(sessions);
    const edited = restored.credentials.map((entry, index) => index === 0 ? { ...entry, label: 'Forbidden edit' } : entry);
    await expect(saveCredentialVault(edited, restored.selectedId, restored.revision)).rejects.toThrow(/历史超限状态/);
    expect((await loadCredentialVault()).credentials).toEqual(sessions);
  });

  it('rejects a replacement hidden inside the final step back under capacity', async () => {
    const { sessionStorage } = installStorage();
    const sessions = Array.from({ length: 21 }, (_, index) => credential('session', `session-${index + 1}`));
    sessionStorage.setItem('ai4figure-credential-profiles-v2', JSON.stringify(sessions.map(profileFor)));
    sessionStorage.setItem('ai4figure-credential-secrets-v2', JSON.stringify(sessions.map((entry) => ({ credentialId: entry.id, apiKey: entry.apiKey }))));
    markSessionAsNative(sessionStorage);
    const restored = await loadCredentialVault();
    const replacement = [...restored.credentials.slice(0, 19), credential('session', 'replacement')];

    await expect(saveCredentialVault(replacement, replacement[0].id, restored.revision)).rejects.toThrow(/历史超限状态/);
    expect((await loadCredentialVault()).credentials).toEqual(sessions);
  });

  it('allows an over-capacity session to recover through monotonic deletions', async () => {
    const { sessionStorage } = installStorage();
    const sessions = Array.from({ length: 23 }, (_, index) => credential('session', `session-${index + 1}`));
    sessionStorage.setItem('ai4figure-credential-profiles-v2', JSON.stringify(sessions.map(profileFor)));
    sessionStorage.setItem('ai4figure-credential-secrets-v2', JSON.stringify(sessions.map((entry) => ({ credentialId: entry.id, apiKey: entry.apiKey }))));
    markSessionAsNative(sessionStorage);

    const restored = await loadCredentialVault();
    expect(restored.credentials).toHaveLength(23);
    await saveCredentialVault(restored.credentials.slice(0, 22), restored.credentials[0].id, restored.revision);
    const afterFirst = await loadCredentialVault();
    expect(afterFirst.credentials).toHaveLength(22);
    await saveCredentialVault(afterFirst.credentials.slice(0, 21), afterFirst.credentials[0].id, afterFirst.revision);
    const afterSecond = await loadCredentialVault();
    expect(afterSecond.credentials).toHaveLength(21);
    await saveCredentialVault(afterSecond.credentials.slice(0, 20), afterSecond.credentials[0].id, afterSecond.revision);
    expect((await loadCredentialVault()).credentials).toHaveLength(20);
  });

  it('migrates every over-capacity v1 session entry while retaining the non-atomic legacy source', async () => {
    const { localStorage } = installStorage();
    const sessions = Array.from({ length: 21 }, (_, index) => credential('session', `session-${index + 1}`));
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify(sessions));
    localStorage.setItem('figure-review-selected-model-v1', sessions[20].id);

    const restored = await loadCredentialVault();
    expect(restored.credentials).toEqual(sessions);
    expect(restored.selectedId).toBe(sessions[20].id);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toContain(sessions[20].apiKey);
  });

  it('merges a v1 source into an existing current session without dropping either side', async () => {
    const { localStorage } = installStorage();
    const current = credential('session', 'current');
    const legacy = credential('remembered', 'legacy');
    await saveCredentialVault([current], current.id, 0);
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([legacy]));
    localStorage.setItem('figure-review-selected-model-v1', legacy.id);

    const restored = await loadCredentialVault();
    expect(restored.credentials.map((entry) => entry.id)).toEqual(['current', 'legacy']);
    expect(restored.selectedId).toBe(current.id);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toContain(legacy.apiKey);
  });

  it('keeps the authorized current-session value when v1 contains the same ID', async () => {
    const { localStorage } = installStorage();
    const current = { ...credential('session', 'same-id'), apiKey: 'sk-current-authoritative-12345678' };
    const legacy = { ...credential('remembered', 'same-id'), apiKey: 'sk-stale-legacy-12345678' };
    await saveCredentialVault([current], current.id, 0);
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([legacy]));

    const restored = await loadCredentialVault();
    expect(restored.credentials).toHaveLength(1);
    expect(restored.credentials[0].apiKey).toBe(current.apiKey);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toContain(legacy.apiKey);
    localStorage.removeItem('figure-review-model-vault-v1');
    expect((await loadCredentialVault()).credentials).toEqual([current]);
  });

  it('preserves the full over-capacity union of a current session and a v1 source', async () => {
    const { localStorage } = installStorage();
    const current = Array.from({ length: 20 }, (_, index) => credential('session', `current-${index + 1}`));
    const legacy = [credential('remembered', 'legacy-1'), credential('remembered', 'legacy-2')];
    await saveCredentialVault(current, current[0].id, 0);
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify(legacy));

    const restored = await loadCredentialVault();
    expect(restored.credentials).toHaveLength(22);
    expect(new Set(restored.credentials.map((entry) => entry.id))).toEqual(new Set([...current, ...legacy].map((entry) => entry.id)));
    expect(restored.notice).toMatch(/超限.*全部记录已保留/);
  });

  it('preserves the v1 source while sanitizing a corrupt current session', async () => {
    const { sessionStorage, localStorage } = installStorage();
    const legacy = credential('remembered', 'legacy');
    sessionStorage.setItem('ai4figure-credential-profiles-v2', '{broken');
    sessionStorage.setItem('ai4figure-credential-secrets-v2', '[]');
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([legacy]));

    const restored = await loadCredentialVault();
    expect(restored.credentials).toEqual([]);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toContain(legacy.apiKey);
    expect(sessionStorage.getItem('ai4figure-credential-profiles-v2')).toBe('[]');
    expect(restored.notice).toMatch(/无效的会话凭据数据/);
  });

  it('does not consume a v1 key blocked by a per-ID deletion barrier', async () => {
    const { localStorage } = installStorage();
    const deleted = credential('remembered', 'deleted-id');
    const created = await saveCredentialVault([deleted], deleted.id, 0);
    await saveCredentialVault([], '', created.revision);
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([deleted]));

    const restored = await loadCredentialVault();
    expect(restored.credentials).toEqual([]);
    expect(restored.notice).toMatch(/删除屏障冲突/);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toContain(deleted.apiKey);
  });

  it('does not consume a v1 key while a global session barrier is active', async () => {
    const { localStorage } = installStorage();
    const legacy = credential('remembered', 'blocked-by-global');
    await putRawPersistent({
      kind: 'ai4figure-credential-vault-v4',
      revision: 3,
      clearRevision: 0,
      credentials: [],
      selectedId: '',
      sessionBarriers: [],
      sessionBarrierAll: 'global-barrier-3',
      legacyClearFence: 'initial',
      legacyTombstones: [],
      legacyV2Bridge: true,
    });
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([legacy]));

    const restored = await loadCredentialVault();
    expect(restored.credentials).toEqual([]);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toContain(legacy.apiKey);
  });

  it('lets a concurrent legacy clear win without restoring plaintext or migrated session keys', async () => {
    const { sessionStorage, localStorage } = installStorage();
    const legacy = credential('remembered', 'legacy-clear');
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([legacy]));
    localStorage.setItem('figure-review-selected-model-v1', legacy.id);
    let cleared = false;
    localStorage.afterGet = (key) => {
      if (!cleared && key === 'figure-review-model-vault-v1') {
        cleared = true;
        localStorage.values.delete('figure-review-model-vault-v1');
        localStorage.values.delete('figure-review-selected-model-v1');
      }
    };

    const restored = await loadCredentialVault();
    expect(restored.credentials).toEqual([]);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toBeNull();
    expect(localStorage.getItem('figure-review-selected-model-v1')).toBeNull();
    expect([...sessionStorage.values.values()].join(' ')).not.toContain(legacy.apiKey);
  });

  it('rolls back an old migration snapshot and retries a concurrently updated v1 source', async () => {
    const { sessionStorage, localStorage } = installStorage();
    const oldLegacy = credential('remembered', 'old-legacy');
    const newLegacy = credential('remembered', 'new-legacy');
    const newRaw = JSON.stringify([newLegacy]);
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([oldLegacy]));
    localStorage.setItem('figure-review-selected-model-v1', oldLegacy.id);
    let updated = false;
    localStorage.afterGet = (key) => {
      if (!updated && key === 'figure-review-model-vault-v1') {
        updated = true;
        localStorage.values.set('figure-review-model-vault-v1', newRaw);
        localStorage.values.set('figure-review-selected-model-v1', newLegacy.id);
      }
    };

    const first = await loadCredentialVault();
    expect(first.credentials.map((entry) => entry.id)).toEqual([newLegacy.id]);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toBe(newRaw);
    expect([...sessionStorage.values.values()].join(' ')).not.toContain(oldLegacy.apiKey);
    localStorage.afterGet = undefined;
    const retried = await loadCredentialVault();
    expect(retried.credentials.map((entry) => entry.id)).toEqual([newLegacy.id]);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toBe(newRaw);
  });

  it('uses one v1 payload snapshot and never deletes an update that follows the read', async () => {
    const { localStorage } = installStorage();
    const oldLegacy = credential('remembered', 'old-read');
    const newLegacy = credential('remembered', 'new-after-read');
    const newRaw = JSON.stringify([newLegacy]);
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([oldLegacy]));
    let firstRead = true;
    localStorage.afterGet = (key) => {
      if (!firstRead || key !== 'figure-review-model-vault-v1') return;
      firstRead = false;
      localStorage.values.set('figure-review-model-vault-v1', newRaw);
    };

    const first = await loadCredentialVault();
    expect(first.credentials.map((entry) => entry.id)).toEqual([newLegacy.id]);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toBe(newRaw);
    localStorage.afterGet = undefined;
    const retried = await loadCredentialVault();
    expect(retried.credentials.map((entry) => entry.id)).toEqual([newLegacy.id]);
  });

  it('rejects a queued stale save when a legacy clear invalidates vault operations', async () => {
    const { sessionStorage, localStorage } = installStorage();
    const stale = credential('session', 'stale-save');
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([stale]));
    const pending = saveCredentialVault([stale], stale.id, 0);
    localStorage.removeItem('figure-review-model-vault-v1');
    invalidateCredentialVaultOperations();

    await expect(pending).rejects.toBeInstanceOf(CredentialVaultConflictError);
    expect((await loadCredentialVault()).credentials).toEqual([]);
    expect([...sessionStorage.values.values()].join(' ')).not.toContain(stale.apiKey);
  });

  it('rejects a queued stale save and later migrates a concurrently updated v1 source', async () => {
    const { sessionStorage, localStorage } = installStorage();
    const stale = credential('session', 'stale-save');
    const updated = credential('remembered', 'updated-source');
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([stale]));
    const pending = saveCredentialVault([stale], stale.id, 0);
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([updated]));
    invalidateCredentialVaultOperations();

    await expect(pending).rejects.toBeInstanceOf(CredentialVaultConflictError);
    expect([...sessionStorage.values.values()].join(' ')).not.toContain(stale.apiKey);
    const restored = await loadCredentialVault();
    expect(restored.credentials.map((entry) => entry.id)).toEqual([updated.id]);
    expect(restored.credentials[0].apiKey).toBe(updated.apiKey);
  });

  it('rolls back a committed save without deleting unrelated remembered data when v1 is updated', async () => {
    const { localStorage } = installStorage();
    const remembered = credential('remembered', 'remembered-existing');
    const pendingCredential = credential('remembered', 'pending-save');
    const legacyUpdate = credential('remembered', 'legacy-update');
    const initial = await saveCredentialVault([remembered], remembered.id, 0);
    let v1Reads = 0;
    localStorage.afterGet = (key) => {
      if (key !== 'figure-review-model-vault-v1' || ++v1Reads !== 3) return;
      localStorage.values.set('figure-review-model-vault-v1', JSON.stringify([legacyUpdate]));
      invalidateCredentialVaultOperations(true);
    };

    await expect(saveCredentialVault([remembered, pendingCredential], pendingCredential.id, initial.revision))
      .rejects.toBeInstanceOf(CredentialVaultConflictError);
    localStorage.afterGet = undefined;
    expect(localStorage.getItem('figure-review-model-vault-v1')).toContain(legacyUpdate.apiKey);
    expect(await getRawPersistent()).toMatchObject({ clearRevision: 0 });
    const restored = await loadCredentialVault();
    expect(restored.credentials.map((entry) => entry.id).sort()).toEqual([legacyUpdate.id, remembered.id].sort());
    expect(restored.credentials.some((entry) => entry.id === pendingCredential.id)).toBe(false);
  });

  it('restores unrelated native session data when v1 changes during an IDB commit', async () => {
    const { localStorage } = installStorage();
    const nativeSession = credential('session', 'native-session');
    await saveCredentialVault([nativeSession], nativeSession.id, 0);
    const legacy = credential('remembered', 'legacy-session');
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([legacy]));
    const restored = await loadCredentialVault();
    const pending = credential('remembered', 'pending-remembered');
    const updatedLegacy = { ...legacy, apiKey: 'sk-updated-during-commit-12345678', updatedAt: '2026-01-02T00:00:00.000Z' };
    let v1Reads = 0;
    localStorage.afterGet = (key) => {
      if (key !== 'figure-review-model-vault-v1' || ++v1Reads !== 3) return;
      localStorage.values.set('figure-review-model-vault-v1', JSON.stringify([updatedLegacy]));
      invalidateCredentialVaultOperations(false);
    };

    await expect(saveCredentialVault([...restored.credentials, pending], pending.id, restored.revision))
      .rejects.toBeInstanceOf(CredentialVaultConflictError);
    localStorage.afterGet = undefined;
    const reconciled = await loadCredentialVault();
    expect(reconciled.credentials.find((entry) => entry.id === nativeSession.id)).toEqual(nativeSession);
    expect(reconciled.credentials.find((entry) => entry.id === legacy.id)?.apiKey).toBe(updatedLegacy.apiKey);
    expect(reconciled.credentials.some((entry) => entry.id === pending.id)).toBe(false);
  });

  it('ignores a non-secret legacy selection change during commit', async () => {
    const { localStorage } = installStorage();
    const remembered = credential('remembered', 'remembered-existing');
    const existingSession = credential('session', 'session-existing');
    const pendingCredential = credential('remembered', 'pending-save');
    const initial = await saveCredentialVault([existingSession, remembered], existingSession.id, 0);
    let v1Reads = 0;
    localStorage.afterGet = (key) => {
      if (key !== 'figure-review-model-vault-v1' || ++v1Reads !== 3) return;
      localStorage.values.set('figure-review-selected-model-v1', 'legacy-selection-only');
    };

    await expect(saveCredentialVault([existingSession, remembered, pendingCredential], pendingCredential.id, initial.revision))
      .resolves.toMatchObject({ revision: initial.revision + 1 });
    localStorage.afterGet = undefined;
    expect(await getRawPersistent()).toMatchObject({ clearRevision: 0 });
    const restored = await loadCredentialVault();
    expect(restored.credentials.map((entry) => entry.id).sort()).toEqual([existingSession.id, pendingCredential.id, remembered.id].sort());
  });

  it('keeps a migrated v1 key when only its non-secret selection changes', async () => {
    const { localStorage } = installStorage();
    const legacy = credential('remembered', 'legacy-selection-race');
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([legacy]));
    localStorage.setItem('figure-review-selected-model-v1', legacy.id);
    let changed = false;
    localStorage.afterGet = (key) => {
      if (!changed && key === 'figure-review-selected-model-v1') {
        changed = true;
        localStorage.values.set('figure-review-selected-model-v1', 'another-selection');
      }
    };

    const restored = await loadCredentialVault();
    expect(restored.credentials.map((entry) => entry.id)).toEqual([legacy.id]);
    expect(restored.credentials[0].apiKey).toBe(legacy.apiKey);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toContain(legacy.apiKey);
  });

  it('does not leave a speculative deletion barrier when v1 updates the pending ID', async () => {
    const { localStorage } = installStorage();
    const remembered = credential('remembered', 'remembered-existing');
    const pendingCredential = credential('remembered', 'same-pending-id');
    const updatedLegacy = { ...credential('remembered', pendingCredential.id), apiKey: 'sk-new-v1-value-12345678' };
    const initial = await saveCredentialVault([remembered], remembered.id, 0);
    let v1Reads = 0;
    localStorage.afterGet = (key) => {
      if (key !== 'figure-review-model-vault-v1' || ++v1Reads !== 3) return;
      localStorage.values.set('figure-review-model-vault-v1', JSON.stringify([updatedLegacy]));
      invalidateCredentialVaultOperations(true);
    };

    await expect(saveCredentialVault([remembered, pendingCredential], pendingCredential.id, initial.revision))
      .rejects.toBeInstanceOf(CredentialVaultConflictError);
    localStorage.afterGet = undefined;
    const compensated = await getRawPersistent() as { sessionBarriers: Array<{ id: string }> };
    expect(compensated.sessionBarriers.some((barrier) => barrier.id === pendingCredential.id)).toBe(false);
    const restored = await loadCredentialVault();
    expect(restored.credentials.find((entry) => entry.id === pendingCredential.id)?.apiKey).toBe(updatedLegacy.apiKey);
    expect(restored.credentials.some((entry) => entry.id === remembered.id)).toBe(true);
  });

  it('does not roll back a committed clear when legacy localStorage enumeration is denied', async () => {
    const { sessionStorage, localStorage } = installStorage();
    await saveCredentialVault([credential('session')], 'credential-1', 0);
    localStorage.failEnumerate = true;
    await expect(clearCredentialVault(0)).resolves.toMatchObject({ revision: 1 });
    expect([...sessionStorage.values.values()].join(' ')).not.toContain('sk-super-secret');
    expect((await loadCredentialVault()).credentials).toEqual([]);
  });

  it('refuses a new session save when its clear-revision marker cannot be persisted', async () => {
    const { sessionStorage } = installStorage();
    sessionStorage.failWhen = (key) => key.includes('clear-revision');
    await clearCredentialVault(0);
    await expect(saveCredentialVault([credential('session')], 'credential-1', 1)).rejects.toThrow();
    expect([...sessionStorage.values.values()].join(' ')).not.toContain('sk-super-secret');
    expect((await loadCredentialVault()).credentials).toEqual([]);
  });

  it('migrates legacy long-lived keys into the current session and retains the legacy copy', async () => {
    const { sessionStorage, localStorage } = installStorage();
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([credential('remembered')]));
    localStorage.setItem('figure-review-selected-model-v1', 'credential-1');
    const restored = await loadCredentialVault();
    expect(restored.notice).toMatch(/迁移/);
    expect(restored.credentials[0].secretPersistence).toBe('session');
    expect(localStorage.getItem('figure-review-model-vault-v1')).toContain('sk-super-secret');
    expect([...sessionStorage.values.values()].join(' ')).toContain('sk-super-secret');
  });

  it('remigrates an unchanged v1 source in a new session but honors an explicit deletion barrier', async () => {
    const { sessionStorage, localStorage } = installStorage();
    const legacy = credential('remembered', 'legacy-session');
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([legacy]));

    const first = await loadCredentialVault();
    expect(first.credentials.map((entry) => entry.id)).toEqual([legacy.id]);
    sessionStorage.clear();
    const reopened = await loadCredentialVault();
    expect(reopened.credentials.map((entry) => entry.id)).toEqual([legacy.id]);

    await saveCredentialVault([], '', reopened.revision);
    sessionStorage.clear();
    const afterDeletion = await loadCredentialVault();
    expect(afterDeletion.credentials).toEqual([]);
    expect(afterDeletion.notice).toMatch(/删除屏障冲突/);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toContain(legacy.apiKey);
  });

  it('reconciles missed v1 same-ID updates and deletions without returning the old key', async () => {
    const { localStorage } = installStorage();
    const original = credential('remembered', 'legacy-session');
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([original]));
    expect((await loadCredentialVault()).credentials).toEqual([{ ...original, secretPersistence: 'session' }]);

    const updated = {
      ...original,
      label: 'Updated legacy model',
      apiKey: 'sk-updated-legacy-secret-12345678',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([updated]));
    const afterUpdate = await loadCredentialVault();
    expect(afterUpdate.credentials).toEqual([{ ...updated, secretPersistence: 'session' }]);
    expect(afterUpdate.credentials[0].apiKey).not.toBe(original.apiKey);

    localStorage.removeItem('figure-review-model-vault-v1');
    const afterDeletion = await loadCredentialVault();
    expect(afterDeletion.credentials).toEqual([]);
  });

  it('preserves unrelated current-session credentials when a missed v1 update is reconciled', async () => {
    const { localStorage } = installStorage();
    const current = credential('session', 'current-session');
    await saveCredentialVault([current], current.id, 0);
    const legacy = credential('remembered', 'legacy-session');
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([legacy]));
    expect((await loadCredentialVault()).credentials.map((entry) => entry.id).sort())
      .toEqual([current.id, legacy.id].sort());

    const updatedLegacy = { ...legacy, apiKey: 'sk-updated-legacy-secret-12345678', updatedAt: '2026-01-02T00:00:00.000Z' };
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([updatedLegacy]));
    const updated = await loadCredentialVault();
    expect(updated.credentials.find((entry) => entry.id === current.id)).toEqual(current);
    expect(updated.credentials.find((entry) => entry.id === legacy.id)?.apiKey).toBe(updatedLegacy.apiKey);

    localStorage.removeItem('figure-review-model-vault-v1');
    expect((await loadCredentialVault()).credentials).toEqual([current]);
  });

  it('keeps v1 provenance across a selection-only save and rejects saving after a missed source update', async () => {
    const { localStorage } = installStorage();
    const legacy = credential('remembered', 'legacy-session');
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([legacy]));
    const restored = await loadCredentialVault();
    const selected = await saveCredentialVault(restored.credentials, restored.selectedId, restored.revision);

    const changed = { ...legacy, apiKey: 'sk-changed-before-save-12345678', updatedAt: '2026-01-02T00:00:00.000Z' };
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([changed]));
    await expect(saveCredentialVault(restored.credentials, restored.selectedId, selected.revision))
      .rejects.toBeInstanceOf(CredentialVaultConflictError);

    const reconciled = await loadCredentialVault();
    expect(reconciled.credentials[0].apiKey).toBe(changed.apiKey);
    localStorage.removeItem('figure-review-model-vault-v1');
    expect((await loadCredentialVault()).credentials).toEqual([]);
  });

  it('locks a pre-provenance migrated session when its v1 source disappeared before upgrade', async () => {
    const { sessionStorage } = installStorage();
    const stale = credential('session', 'legacy-session');
    sessionStorage.setItem('ai4figure-credential-profiles-v2', JSON.stringify([profileFor(stale)]));
    sessionStorage.setItem('ai4figure-credential-secrets-v2', JSON.stringify([{ credentialId: stale.id, apiKey: stale.apiKey }]));

    await expect(loadCredentialVault()).rejects.toThrow(/升级前遗留|来源已不存在/);
  });

  it('locks a pre-provenance session when the current v1 source has a different same-ID key', async () => {
    const { sessionStorage, localStorage } = installStorage();
    const stale = credential('session', 'legacy-session');
    const updated = { ...stale, apiKey: 'sk-updated-before-upgrade-12345678', updatedAt: '2026-01-02T00:00:00.000Z' };
    sessionStorage.setItem('ai4figure-credential-profiles-v2', JSON.stringify([profileFor(stale)]));
    sessionStorage.setItem('ai4figure-credential-secrets-v2', JSON.stringify([{ credentialId: stale.id, apiKey: stale.apiKey }]));
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([updated]));

    await expect(loadCredentialVault()).rejects.toThrow(/不一致|无法证明/);
  });

  it('safely backfills provenance when a pre-provenance session exactly matches v1', async () => {
    const { sessionStorage, localStorage } = installStorage();
    const legacy = credential('session', 'legacy-session');
    sessionStorage.setItem('ai4figure-credential-profiles-v2', JSON.stringify([profileFor(legacy)]));
    sessionStorage.setItem('ai4figure-credential-secrets-v2', JSON.stringify([{ credentialId: legacy.id, apiKey: legacy.apiKey }]));
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([legacy]));

    expect((await loadCredentialVault()).credentials).toEqual([legacy]);
    localStorage.removeItem('figure-review-model-vault-v1');
    expect((await loadCredentialVault()).credentials).toEqual([]);
  });

  it('preserves the legacy source and rolls back partial session migration on quota failure', async () => {
    const { sessionStorage, localStorage } = installStorage();
    const legacy = JSON.stringify([credential('remembered')]);
    localStorage.setItem('figure-review-model-vault-v1', legacy);
    sessionStorage.failWhen = (key) => key.includes('credential-secrets');
    const restored = await loadCredentialVault();
    expect(restored.credentials).toEqual([]);
    expect(restored.notice).toMatch(/无法迁移/);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toBe(legacy);
    expect([...sessionStorage.values.values()].join(' ')).not.toContain('sk-super-secret');
  });

  it('does not attempt to remove the legacy source during session migration', async () => {
    const { sessionStorage, localStorage } = installStorage();
    const legacy = JSON.stringify([credential('remembered')]);
    localStorage.setItem('figure-review-model-vault-v1', legacy);
    localStorage.failRemoveWhen = (key) => key === 'figure-review-model-vault-v1';
    const restored = await loadCredentialVault();
    expect(restored.credentials.map((entry) => entry.id)).toEqual(['credential-1']);
    expect(restored.notice).toMatch(/已迁移/);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toBe(legacy);
    expect([...sessionStorage.values.values()].join(' ')).toContain('sk-super-secret');
  });

  it('keeps the migrated secret when only non-secret v1 selection cleanup fails', async () => {
    const { sessionStorage, localStorage } = installStorage();
    const legacy = JSON.stringify([credential('remembered')]);
    localStorage.setItem('figure-review-model-vault-v1', legacy);
    localStorage.setItem('figure-review-selected-model-v1', 'credential-1');
    localStorage.failRemoveWhen = (key) => key === 'figure-review-selected-model-v1';
    const restored = await loadCredentialVault();
    expect(restored.credentials.map((entry) => entry.id)).toEqual(['credential-1']);
    expect(restored.notice).toMatch(/已迁移/);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toBe(legacy);
    expect(localStorage.getItem('figure-review-selected-model-v1')).toBe('credential-1');
    expect([...sessionStorage.values.values()].join(' ')).toContain('sk-super-secret');
  });

  it('does not commit remembered storage when the same-tab session write fails', async () => {
    const { sessionStorage, localStorage } = installStorage();
    await saveCredentialVault([credential('session')], 'credential-1');
    const before = new Map(sessionStorage.values);
    sessionStorage.failWhen = (key) => key.includes('credential-secrets');
    await expect(saveCredentialVault([credential('remembered')], 'credential-1')).rejects.toThrow();
    sessionStorage.failWhen = undefined;
    expect(sessionStorage.values).toEqual(before);
    expect(localStorage.getItem('ai4figure-remembered-profiles-v2')).toBeNull();
    expect(localStorage.getItem('ai4figure-remembered-secrets-v2')).toBeNull();
    expect([...localStorage.values.values()].join(' ')).not.toContain('sk-super-secret');
    expect((await loadCredentialVault()).credentials[0].secretPersistence).toBe('session');
  });

  it('uses an atomic IndexedDB revision so a stale tab cannot restore a cleared key', async () => {
    installStorage();
    await saveCredentialVault([credential('remembered')], 'credential-1');
    const tabA = await loadCredentialVault();
    const tabB = await loadCredentialVault();
    const cleared = await clearCredentialVault(tabA.revision);
    await expect(saveCredentialVault(tabB.credentials, tabB.selectedId, tabB.revision)).rejects.toBeInstanceOf(CredentialVaultConflictError);
    expect((await loadCredentialVault()).credentials).toEqual([]);
    expect(cleared.revision).toBeGreaterThan(tabA.revision);
  });

  it('increments revision when the first durable write records a v1 session deletion barrier', async () => {
    const { localStorage } = installStorage();
    const tabASession = new MemoryStorage();
    const tabBSession = new MemoryStorage();
    const legacy = credential('remembered', 'legacy-session');
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([legacy]));
    localStorage.setItem('figure-review-selected-model-v1', legacy.id);

    vi.stubGlobal('window', { sessionStorage: tabASession, localStorage });
    const tabA = await loadCredentialVault();
    vi.stubGlobal('window', { sessionStorage: tabBSession, localStorage });
    const tabB = await loadCredentialVault();
    expect(tabA.revision).toBe(0);
    expect(tabB.revision).toBe(0);

    vi.stubGlobal('window', { sessionStorage: tabASession, localStorage });
    const deleted = await saveCredentialVault([], '', tabA.revision);
    expect(deleted.revision).toBeGreaterThan(tabA.revision);

    vi.stubGlobal('window', { sessionStorage: tabBSession, localStorage });
    await expect(saveCredentialVault(tabB.credentials, tabB.selectedId, tabB.revision))
      .rejects.toBeInstanceOf(CredentialVaultConflictError);
    expect((await loadCredentialVault()).credentials).toEqual([]);
  });

  it('lets a newer remembered record win over a cloned stale session record with the same ID', async () => {
    const { localStorage } = installStorage();
    const tabASession = new MemoryStorage();
    const tabBSession = new MemoryStorage();
    vi.stubGlobal('window', { sessionStorage: tabASession, localStorage });
    const original = credential('session', 'credential-1');
    await saveCredentialVault([original], original.id, 0);
    for (const [key, value] of tabASession.values) tabBSession.values.set(key, value);

    vi.stubGlobal('window', { sessionStorage: tabBSession, localStorage });
    const remembered = {
      ...original,
      apiKey: 'sk-new-remembered-secret-12345678',
      keyHint: '•••• 5678',
      secretPersistence: 'remembered' as const,
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    const remote = await saveCredentialVault([remembered], remembered.id, 0);

    vi.stubGlobal('window', { sessionStorage: tabASession, localStorage });
    const reconciled = await loadCredentialVault();
    expect(reconciled.revision).toBe(remote.revision);
    expect(reconciled.credentials).toEqual([remembered]);
    expect(reconciled.notice).toMatch(/权威记录/);

    const localOnly = credential('session', 'credential-2');
    await saveCredentialVault([remembered, localOnly], localOnly.id, reconciled.revision);
    tabASession.clear();
    const final = await loadCredentialVault();
    expect(final.credentials).toEqual([remembered]);
  });

  it('rotates durable authority when a cloned tab updates the same session credential', async () => {
    const { localStorage } = installStorage();
    const tabASession = new MemoryStorage();
    const tabBSession = new MemoryStorage();
    vi.stubGlobal('window', { sessionStorage: tabASession, localStorage });
    const original = credential('session', 'credential-1');
    const initial = await saveCredentialVault([original], original.id, 0);
    for (const [key, value] of tabASession.values) tabBSession.values.set(key, value);

    vi.stubGlobal('window', { sessionStorage: tabBSession, localStorage });
    const updated = {
      ...original,
      apiKey: 'sk-updated-session-secret-12345678',
      keyHint: '•••• 5678',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    const committed = await saveCredentialVault([updated], updated.id, initial.revision);
    expect(committed.revision).toBeGreaterThan(initial.revision);
    expect((await loadCredentialVault()).credentials).toEqual([updated]);

    vi.stubGlobal('window', { sessionStorage: tabASession, localStorage });
    const reconciled = await loadCredentialVault();
    expect(reconciled.credentials).toEqual([]);
    expect(reconciled.notice).toMatch(/另一标签页已更新/);
    expect([...tabASession.values.values()].join(' ')).not.toContain(original.apiKey);
  });

  it('removes orphan session secrets that cannot be represented in the UI', async () => {
    const { sessionStorage } = installStorage();
    markSessionAsNative(sessionStorage);
    sessionStorage.setItem('ai4figure-credential-profiles-v2', '[]');
    sessionStorage.setItem('ai4figure-credential-secrets-v2', JSON.stringify([
      { credentialId: 'orphan', apiKey: 'sk-orphan-plaintext-secret-12345678' },
    ]));

    const restored = await loadCredentialVault();
    expect(restored.credentials).toEqual([]);
    expect(restored.notice).toMatch(/孤立密钥/);
    expect([...sessionStorage.values.values()].join(' ')).not.toContain('sk-orphan-plaintext-secret');
  });

  it('does not revive a stale session key when a remembered version was created and deleted between reconciliations', async () => {
    const { localStorage } = installStorage();
    const tabASession = new MemoryStorage();
    const tabBSession = new MemoryStorage();
    const tabCSession = new MemoryStorage();
    vi.stubGlobal('window', { sessionStorage: tabASession, localStorage });
    const stale = credential('session', 'credential-1');
    await saveCredentialVault([stale], stale.id, 0);
    for (const [key, value] of tabASession.values) {
      tabBSession.values.set(key, value);
      tabCSession.values.set(key, value);
    }

    vi.stubGlobal('window', { sessionStorage: tabBSession, localStorage });
    const remembered = { ...stale, secretPersistence: 'remembered' as const, updatedAt: '2026-01-02T00:00:00.000Z' };
    const created = await saveCredentialVault([remembered], remembered.id, 0);
    const deleted = await saveCredentialVault([], '', created.revision);

    vi.stubGlobal('window', { sessionStorage: tabASession, localStorage });
    const reconciled = await loadCredentialVault();
    expect(reconciled.revision).toBe(deleted.revision);
    expect(reconciled.credentials).toEqual([]);
    expect([...tabASession.values.values()].join(' ')).not.toContain(stale.apiKey);

    const explicitlyReadded = { ...stale, apiKey: 'sk-explicit-session-readd-12345678', updatedAt: '2026-01-03T00:00:00.000Z' };
    const readded = await saveCredentialVault([explicitlyReadded], explicitlyReadded.id, reconciled.revision);
    expect(readded.revision).toBeGreaterThan(deleted.revision);
    expect((await loadCredentialVault()).credentials).toEqual([explicitlyReadded]);

    vi.stubGlobal('window', { sessionStorage: tabCSession, localStorage });
    expect((await loadCredentialVault()).credentials).toEqual([]);
  });

  it('preserves remembered credentials while failing closed on malformed session-blocker metadata', async () => {
    const { sessionStorage } = installStorage();
    const remembered = credential('remembered', 'remembered-1');
    const staleSession = credential('session', 'session-1');
    const saved = await saveCredentialVault([remembered, staleSession], remembered.id, 0);
    const raw = await getRawPersistent();
    expect(raw).toBeTruthy();
    await putRawPersistent({ ...(raw as Record<string, unknown>), sessionBarriers: 'broken' });

    const restored = await loadCredentialVault();
    expect(restored.revision).toBeGreaterThan(saved.revision);
    expect(restored.credentials).toEqual([remembered]);
    expect(restored.notice).toMatch(/损坏|无效|规范化/);
    expect([...sessionStorage.values.values()].join(' ')).not.toContain(staleSession.apiKey);
  });

  it('fails closed for stale sessions when upgrading an older v4 envelope without blocker metadata', async () => {
    const { sessionStorage } = installStorage();
    const stale = credential('session', 'credential-1');
    await saveCredentialVault([stale], stale.id, 0);
    await putRawPersistent({
      kind: 'ai4figure-credential-vault-v4',
      revision: 2,
      clearRevision: 0,
      credentials: [],
      selectedId: '',
    });

    const restored = await loadCredentialVault();
    expect(restored.revision).toBe(3);
    expect(restored.credentials).toEqual([]);
    expect([...sessionStorage.values.values()].join(' ')).not.toContain(stale.apiKey);
  });

  it('rotates the per-ID barrier so an authorization cannot cross two deletion lifecycles', async () => {
    const { localStorage } = installStorage();
    const tabASession = new MemoryStorage();
    const tabBSession = new MemoryStorage();
    const remembered = credential('remembered', 'credential-1');
    const explicitSession = { ...remembered, secretPersistence: 'session' as const };

    vi.stubGlobal('window', { sessionStorage: tabBSession, localStorage });
    const createdOnce = await saveCredentialVault([remembered], remembered.id, 0);
    const deletedOnce = await saveCredentialVault([], '', createdOnce.revision);

    vi.stubGlobal('window', { sessionStorage: tabASession, localStorage });
    const reconciled = await loadCredentialVault();
    expect(reconciled.revision).toBe(deletedOnce.revision);
    const readdedSession = await saveCredentialVault([explicitSession], explicitSession.id, reconciled.revision);
    expect((await loadCredentialVault()).credentials).toEqual([explicitSession]);

    vi.stubGlobal('window', { sessionStorage: tabBSession, localStorage });
    const createdTwice = await saveCredentialVault([remembered], remembered.id, readdedSession.revision);
    const deletedTwice = await saveCredentialVault([], '', createdTwice.revision);
    expect(deletedTwice.revision).toBeGreaterThan(deletedOnce.revision);

    vi.stubGlobal('window', { sessionStorage: tabASession, localStorage });
    expect((await loadCredentialVault()).credentials).toEqual([]);
    expect([...tabASession.values.values()].join(' ')).not.toContain(explicitSession.apiKey);
  });

  it('reapplies the authoritative clear revision after a stale clear conflicts', async () => {
    const { localStorage } = installStorage();
    const tabASession = new MemoryStorage();
    const tabBSession = new MemoryStorage();
    vi.stubGlobal('window', { sessionStorage: tabBSession, localStorage });
    await saveCredentialVault([credential('session')], 'credential-1', 0);
    vi.stubGlobal('window', { sessionStorage: tabASession, localStorage });
    await clearCredentialVault(0);
    vi.stubGlobal('window', { sessionStorage: tabBSession, localStorage });
    await expect(clearCredentialVault(0)).rejects.toBeInstanceOf(CredentialVaultConflictError);
    expect([...tabBSession.values.values()].join(' ')).not.toContain('sk-super-secret');
  });

  it('propagates a clear revision into another tab\'s isolated session storage', async () => {
    const { localStorage } = installStorage();
    const tabASession = new MemoryStorage();
    const tabBSession = new MemoryStorage();
    vi.stubGlobal('window', { sessionStorage: tabASession, localStorage });
    await saveCredentialVault([credential('session')], 'credential-1', 0);
    expect([...tabASession.values.values()].join(' ')).toContain('sk-super-secret');

    vi.stubGlobal('window', { sessionStorage: tabBSession, localStorage });
    const cleared = await clearCredentialVault(0);
    expect(cleared.revision).toBe(1);

    vi.stubGlobal('window', { sessionStorage: tabASession, localStorage });
    expect((await loadCredentialVault()).credentials).toEqual([]);
    expect([...tabASession.values.values()].join(' ')).not.toContain('sk-super-secret');
  });

  it('fails closed when a v4 clear revision is malformed instead of exposing old session keys', async () => {
    const { sessionStorage } = installStorage();
    await saveCredentialVault([credential('session')], 'credential-1', 0);
    await putRawPersistent({
      kind: 'ai4figure-credential-vault-v4',
      revision: 7,
      clearRevision: '7',
      credentials: [],
      selectedId: '',
    });
    const restored = await loadCredentialVault();
    expect(restored.revision).toBe(8);
    expect(restored.credentials).toEqual([]);
    expect([...sessionStorage.values.values()].join(' ')).not.toContain('sk-super-secret');
  });

  it('fails closed when a session clear marker is ahead of the authoritative vault revision', async () => {
    const { sessionStorage } = installStorage();
    await saveCredentialVault([credential('session')], 'credential-1', 0);
    sessionStorage.setItem('ai4figure-credential-clear-revision-v4', String(Number.MAX_SAFE_INTEGER));
    const restored = await loadCredentialVault();
    expect(restored.credentials).toEqual([]);
    expect([...sessionStorage.values.values()].join(' ')).not.toContain('sk-super-secret');
  });

  it('keeps the winning save when a stale IDB clear conflicts', async () => {
    installStorage();
    const initial = await saveCredentialVault([credential('remembered')], 'credential-1');
    const winner = await saveCredentialVault([
      credential('remembered'),
      credential('remembered', 'credential-2'),
    ], 'credential-2', initial.revision);
    await expect(clearCredentialVault(initial.revision)).rejects.toBeInstanceOf(CredentialVaultConflictError);
    const restored = await loadCredentialVault();
    expect(restored.revision).toBe(winner.revision);
    expect(restored.credentials.map((entry) => entry.id).sort()).toEqual(['credential-1', 'credential-2']);
  });

  it('does not migrate unreleased v2/v3 copies, reports them, and removes them on clear', async () => {
    const { localStorage } = installStorage();
    const remembered = credential('remembered');
    localStorage.setItem('ai4figure-remembered-profiles-v2', JSON.stringify([{ ...remembered, apiKey: undefined }]));
    localStorage.setItem('ai4figure-remembered-secrets-v2', JSON.stringify([{ credentialId: remembered.id, apiKey: remembered.apiKey }]));
    localStorage.setItem('ai4figure-remembered-vault-v3', JSON.stringify({ version: 3, revision: 3, clearFence: 'initial', credentials: [remembered], selectedId: remembered.id }));
    localStorage.setItem('ai4figure-credential-clear-fence-v3', 'initial');
    localStorage.setItem(`ai4figure-credential-tombstone-v3:${remembered.id}`, 'initial');

    const restored = await loadCredentialVault();
    expect(restored.credentials).toEqual([]);
    expect(restored.notice).toMatch(/v2\/v3.*不会迁移/);

    await clearCredentialVault(restored.revision);
    expect([...localStorage.values.keys()].filter((key) => key.startsWith('ai4figure-') && key !== 'ai4figure-credential-vault-pulse-v4')).toEqual([]);
    expect((await loadCredentialVault()).notice).toBeUndefined();
  });

  it('rejects with a resumable partial-clear error when an unreleased v2/v3 secret cannot be erased', async () => {
    const { localStorage } = installStorage();
    const remembered = credential('remembered');
    const saved = await saveCredentialVault([remembered], remembered.id);
    localStorage.values.set('ai4figure-remembered-secrets-v2', JSON.stringify([{ credentialId: remembered.id, apiKey: remembered.apiKey }]));
    localStorage.failRemoveWhen = (key) => key === 'ai4figure-remembered-secrets-v2';
    const failure = await clearCredentialVault(saved.revision).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(CredentialVaultPartialClearError);
    expect(localStorage.getItem('ai4figure-remembered-secrets-v2')).toContain(remembered.apiKey);
    const partialRevision = (failure as CredentialVaultPartialClearError).revision;

    localStorage.failRemoveWhen = undefined;
    await expect(clearCredentialVault(partialRevision)).resolves.toMatchObject({ revision: partialRevision + 1 });
    expect(localStorage.getItem('ai4figure-remembered-secrets-v2')).toBeNull();
  });

  it('rejects partial clear when a v1 secret payload cannot be removed, then succeeds on retry', async () => {
    const { localStorage } = installStorage();
    const remembered = credential('remembered');
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([remembered]));
    localStorage.setItem('figure-review-selected-model-v1', remembered.id);
    localStorage.failRemoveWhen = (key) => key === 'figure-review-model-vault-v1';
    const failure = await clearCredentialVault(0).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(CredentialVaultPartialClearError);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toContain(remembered.apiKey);
    const partialRevision = (failure as CredentialVaultPartialClearError).revision;

    localStorage.failRemoveWhen = undefined;
    await clearCredentialVault(partialRevision);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toBeNull();
    expect(localStorage.getItem('figure-review-selected-model-v1')).toBeNull();
  });

  it('allows only one of two concurrent writes from the same revision to commit', async () => {
    installStorage();
    const initial = await saveCredentialVault([credential('remembered')], 'credential-1');
    const first = saveCredentialVault([credential('remembered'), credential('remembered', 'credential-2')], 'credential-2', initial.revision);
    const second = saveCredentialVault([credential('remembered'), credential('remembered', 'credential-3')], 'credential-3', initial.revision);
    const results = await Promise.allSettled([first, second]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect((await loadCredentialVault()).credentials).toHaveLength(2);
  });

  it('restores session state when an IndexedDB revision conflict rejects the save', async () => {
    const { sessionStorage } = installStorage();
    const initial = await saveCredentialVault([credential('remembered')], 'credential-1');
    await saveCredentialVault([credential('remembered'), credential('remembered', 'credential-2')], 'credential-2', initial.revision);
    const before = new Map(sessionStorage.values);
    await expect(saveCredentialVault([credential('session', 'credential-3')], 'credential-3', initial.revision)).rejects.toBeInstanceOf(CredentialVaultConflictError);
    expect(sessionStorage.values).toEqual(before);
  });

  it('allows the same credential to move between remembered and session persistence', async () => {
    installStorage();
    const remembered = await saveCredentialVault([credential('remembered')], 'credential-1');
    const session = await saveCredentialVault([credential('session')], 'credential-1', remembered.revision);
    expect((await loadCredentialVault()).credentials[0].secretPersistence).toBe('session');
    await expect(saveCredentialVault([credential('remembered')], 'credential-1', session.revision)).resolves.toMatchObject({ revision: session.revision + 1 });
    expect((await loadCredentialVault()).credentials[0].secretPersistence).toBe('remembered');
  });

  it('rejects duplicate IDs across session and remembered credentials', async () => {
    installStorage();
    await expect(saveCredentialVault([
      credential('session', 'credential-1'),
      credential('remembered', 'credential-1'),
    ], 'credential-1', 0)).rejects.toThrow(/重复 ID/);
    expect((await loadCredentialVault()).credentials).toEqual([]);
  });

  it('migrates and fully normalizes untrusted v1 local vault records', async () => {
    const { localStorage } = installStorage();
    const unsafe = { ...credential('remembered'), endpoint: 'http://localhost:3000/v1', verifiedAt: 'not-a-date', createdAt: 'bad', updatedAt: 'bad' };
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([unsafe]));
    const restored = await loadCredentialVault();
    expect(restored.credentials).toHaveLength(1);
    expect(restored.credentials[0]).toMatchObject({ endpoint: null, verifiedAt: undefined, secretPersistence: 'session' });
    expect(Number.isNaN(Date.parse(restored.credentials[0].createdAt))).toBe(false);
    expect(localStorage.getItem('figure-review-model-vault-v1')).toContain(unsafe.apiKey);
  });

  it('keeps the reset path available when an unreleased local vault copy is corrupt', async () => {
    const { localStorage } = installStorage();
    localStorage.setItem('ai4figure-remembered-vault-v3', '{broken');
    const restored = await loadCredentialVault();
    expect(restored.credentials).toEqual([]);
    expect(restored.notice).toMatch(/v2\/v3/);
    await expect(clearCredentialVault(restored.revision)).resolves.toMatchObject({ revision: restored.revision + 1 });
    expect(localStorage.getItem('ai4figure-remembered-vault-v3')).toBeNull();
  });

  it('isolates a malformed IndexedDB record and lets an explicit clear reset it', async () => {
    installStorage();
    await putRawPersistent({ kind: 'ai4figure-credential-vault-v4', revision: 'broken', credentials: [] });
    const restored = await loadCredentialVault();
    expect(restored.credentials).toEqual([]);
    expect(restored.revision).toBe(0);
    expect(restored.notice).toMatch(/已损坏并被隔离/);
    await expect(clearCredentialVault(restored.revision)).resolves.toMatchObject({ revision: 1 });
    expect((await loadCredentialVault()).notice).toBeUndefined();
  });

  it('keeps model selection per tab without creating a vault revision', async () => {
    const tabA = installStorage();
    const first = credential('remembered', 'r1');
    const second = credential('remembered', 'r2');
    const saved = await saveCredentialVault([first, second], 'r2');
    expect((await saveCredentialVault([first, second], 'r1', saved.revision)).revision).toBe(saved.revision);
    expect((await loadCredentialVault()).selectedId).toBe('r1');

    vi.stubGlobal('window', { sessionStorage: new MemoryStorage(), localStorage: tabA.localStorage });
    expect((await saveCredentialVault([first, second], 'r2', saved.revision)).revision).toBe(saved.revision);
    expect((await loadCredentialVault()).selectedId).toBe('r2');

    vi.stubGlobal('window', { sessionStorage: tabA.sessionStorage, localStorage: tabA.localStorage });
    const restoredA = await loadCredentialVault();
    expect(restoredA.selectedId).toBe('r1');
    expect(restoredA.revision).toBe(saved.revision);
  });

  it('keeps a model pick when the browser refuses the optional new-tab default write', async () => {
    const { sessionStorage } = installStorage();
    const first = credential('remembered', 'r1');
    const second = credential('remembered', 'r2');
    const added = await saveCredentialVault([second, first], 'r2');
    const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    try {
      await expect(saveCredentialVault([second, first], 'r1', added.revision)).resolves.toMatchObject({ revision: added.revision });
    } finally {
      put.mockRestore();
    }
    expect(sessionStorage.getItem('ai4figure-selected-model-v2')).toBe('r1');
    expect((await loadCredentialVault()).selectedId).toBe('r1');
  });

  it('reports a lower revision after the browser wipes site data, which the page treats as a reset', async () => {
    const { localStorage } = installStorage();
    let saved = await saveCredentialVault([credential('remembered', 'r1')], 'r1');
    saved = await saveCredentialVault([credential('remembered', 'r1'), credential('remembered', 'r2')], 'r1', saved.revision);
    expect(saved.revision).toBeGreaterThan(1);
    await deleteDatabase();
    localStorage.clear();
    const reloaded = await loadCredentialVault();
    expect(reloaded.revision).toBeLessThan(saved.revision);
    expect(reloaded.credentials.filter((entry) => entry.secretPersistence === 'remembered')).toEqual([]);
  });

  it('remembers the latest pick as the default for new tabs without a new revision', async () => {
    const { localStorage } = installStorage();
    const first = credential('remembered', 'r1');
    const second = credential('remembered', 'r2');
    const added = await saveCredentialVault([second, first], 'r2');
    const picked = await saveCredentialVault([second, first], 'r1', added.revision);
    expect(picked.revision).toBe(added.revision);

    vi.stubGlobal('window', { sessionStorage: new MemoryStorage(), localStorage });
    const fresh = await loadCredentialVault();
    expect(fresh.selectedId).toBe('r1');
    expect(fresh.revision).toBe(added.revision);
  });

  it('pins the model a tab adopted so another tab\'s save does not switch it', async () => {
    const tabA = installStorage();
    const first = credential('remembered', 'r1');
    const second = credential('remembered', 'r2');
    const saved = await saveCredentialVault([first, second], 'r1');

    const tabB = new MemoryStorage();
    vi.stubGlobal('window', { sessionStorage: tabB, localStorage: tabA.localStorage });
    expect((await loadCredentialVault()).selectedId).toBe('r1');

    vi.stubGlobal('window', { sessionStorage: tabA.sessionStorage, localStorage: tabA.localStorage });
    const added = await saveCredentialVault([first, second, credential('remembered', 'r3')], 'r3', saved.revision);
    expect(added.revision).toBeGreaterThan(saved.revision);

    vi.stubGlobal('window', { sessionStorage: tabB, localStorage: tabA.localStorage });
    expect((await loadCredentialVault()).selectedId).toBe('r1');
  });

  it('keeps a remembered selection while v1 legacy credentials are still present', async () => {
    const { localStorage } = installStorage();
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify([credential('remembered', 'l1')]));
    localStorage.setItem('figure-review-selected-model-v1', 'l1');
    const first = await loadCredentialVault();
    expect(first.selectedId).toBe('l1');
    await saveCredentialVault([...first.credentials, credential('remembered', 'r1')], 'r1', first.revision);
    expect((await loadCredentialVault()).selectedId).toBe('r1');

    vi.stubGlobal('window', { sessionStorage: new MemoryStorage(), localStorage });
    expect((await loadCredentialVault()).selectedId).toBe('r1');
  });

  it('withholds only the deleted v1 credential in later sessions', async () => {
    const { localStorage } = installStorage();
    localStorage.setItem('figure-review-model-vault-v1', JSON.stringify(['l1', 'l2', 'l3'].map((id) => credential('remembered', id))));
    const first = await loadCredentialVault();
    expect(first.credentials.map((entry) => entry.id).sort()).toEqual(['l1', 'l2', 'l3']);
    await saveCredentialVault(first.credentials.filter((entry) => entry.id !== 'l1'), 'l2', first.revision);

    vi.stubGlobal('window', { sessionStorage: new MemoryStorage(), localStorage });
    const later = await loadCredentialVault();
    expect(later.credentials.map((entry) => entry.id).sort()).toEqual(['l2', 'l3']);
    expect(later.notice).toMatch(/1 个旧版模型配置与新版删除屏障冲突/);
    expect([...window.sessionStorage.values.values()].join(' ')).not.toContain(credential('remembered', 'l1').apiKey);
  });
});

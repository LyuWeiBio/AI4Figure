import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { clearWorkspace, loadWorkspace, resetCorruptWorkspace, saveWorkspace, WorkspaceConflictError } from '@/lib/client/workspace-store';
import type { WorkspaceRecord } from '@/lib/types';
import { rawFigureReport, tinyPngBase64 } from './fixtures';

const databaseName = 'ai4figure-workspace';

function deleteDatabase() {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(databaseName);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('database blocked'));
  });
}

function workspace(): WorkspaceRecord {
  return {
    version: 1,
    report: {
      ...rawFigureReport,
      meta: { provider: 'openai', model: 'gpt-test', generated_at: '2026-08-29T00:00:00.000Z' },
    },
    referenceImage: `data:image/png;base64,${tinyPngBase64}`,
    credentialId: 'credential-1',
    activeTab: 'overview',
    checkedItems: [],
    comparison: { candidateImage: '', candidateName: '', comparison: null },
    updatedAt: '2026-08-29T00:00:00.000Z',
  };
}

function putRaw(value: unknown) {
  return new Promise<void>((resolve, reject) => {
    const open = indexedDB.open(databaseName, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('sessions');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('sessions', 'readwrite');
      tx.objectStore('sessions').put(value, 'active');
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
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

describe('workspace revision storage', () => {
  it('commits only after the transaction and restores a fully validated record', async () => {
    const revision = await saveWorkspace(workspace(), 0);
    expect(revision).toBe(1);
    await expect(loadWorkspace()).resolves.toMatchObject({ revision: 1, record: { credentialId: 'credential-1' } });
  });

  it('uses a tombstone so a stale tab cannot resurrect a cleared report', async () => {
    const revision = await saveWorkspace(workspace(), 0);
    const clearedRevision = await clearWorkspace(revision);
    expect(clearedRevision).toBe(2);
    await expect(saveWorkspace({ ...workspace(), activeTab: 'panels' }, revision)).rejects.toBeInstanceOf(WorkspaceConflictError);
    await expect(loadWorkspace()).resolves.toEqual({ record: null, revision: 2 });
  });

  it('does not overwrite a valid workspace that appeared before corrupt recovery runs', async () => {
    await saveWorkspace(workspace(), 0);
    await expect(resetCorruptWorkspace()).resolves.toBe(1);
    await expect(loadWorkspace()).resolves.toMatchObject({ revision: 1, record: { credentialId: 'credential-1' } });
  });

  it('resets a still-corrupt workspace to a new tombstone', async () => {
    await putRaw({ kind: 'ai4figure-workspace-envelope-v2', revision: 'broken', record: {} });
    const revision = await resetCorruptWorkspace();
    expect(revision).toBeGreaterThan(1);
    await expect(loadWorkspace()).resolves.toEqual({ record: null, revision });
  });
});

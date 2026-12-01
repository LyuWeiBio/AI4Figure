import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBKeyRange, IDBObjectStore, indexedDB } from 'fake-indexeddb';
import { clearWorkspace, isWorkspaceReset, loadWorkspace, loadWorkspaceIfChanged, resetCorruptWorkspace, saveWorkspace, WorkspaceConflictError, WorkspaceResetError } from '@/lib/client/workspace-store';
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
    const open = indexedDB.open(databaseName);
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
    const first = await loadWorkspace();
    const version = await saveWorkspace(workspace(), first.version);
    expect(version).toEqual({ revision: 1, epoch: first.version.epoch });
    await expect(loadWorkspace()).resolves.toMatchObject({ version, record: { credentialId: 'credential-1' } });
  });

  it('uses a tombstone so a stale tab cannot resurrect a cleared report', async () => {
    const version = await saveWorkspace(workspace(), (await loadWorkspace()).version);
    const clearedVersion = await clearWorkspace(version);
    expect(clearedVersion.revision).toBe(2);
    expect(isWorkspaceReset(version, clearedVersion)).toBe(true);
    await expect(saveWorkspace(workspace(), version)).rejects.toBeInstanceOf(WorkspaceResetError);
    await expect(loadWorkspace()).resolves.toEqual({ record: null, version: clearedVersion });
  });

  it('checks unchanged revisions without materializing the report or either image', async () => {
    const first = await loadWorkspace();
    const current = await saveWorkspace(workspace(), first.version);
    const read = vi.spyOn(IDBObjectStore.prototype, 'get');
    try {
      await expect(loadWorkspaceIfChanged(current)).resolves.toBeNull();
      expect(read).not.toHaveBeenCalled();
      await expect(loadWorkspaceIfChanged(first.version)).resolves.toMatchObject({ version: current, record: workspace() });
      expect(read).toHaveBeenCalledOnce();
      await deleteDatabase();
      const reset = await loadWorkspaceIfChanged(current);
      expect(reset?.record).toBeNull();
      expect(reset!.version.epoch).not.toBe(current.epoch);
    } finally { read.mockRestore(); }
  });

  it('builds the revision index from an existing v1 database without rewriting its epoch', async () => {
    const version = { epoch: 'existing', revision: 3 };
    await putRaw({ kind: 'ai4figure-workspace-envelope-v2', ...version, record: workspace() });
    await expect(loadWorkspaceIfChanged(version)).resolves.toBeNull();
    await expect(loadWorkspace()).resolves.toMatchObject({ version, record: workspace() });
  });

  it('rejects stale writes after physical storage reset even when revision numbers collide', async () => {
    const first = await loadWorkspace();
    const obsolete = await saveWorkspace(workspace(), first.version);
    await deleteDatabase();
    await expect(saveWorkspace(workspace(), obsolete)).rejects.toBeInstanceOf(WorkspaceResetError);

    const empty = await loadWorkspace();
    const replacement = { ...workspace(), credentialId: 'new-credential' };
    const updated = await saveWorkspace(replacement, empty.version);
    expect(updated.revision).toBe(obsolete.revision);
    expect(isWorkspaceReset(obsolete, updated)).toBe(true);
    await expect(saveWorkspace(workspace(), obsolete)).rejects.toBeInstanceOf(WorkspaceResetError);
    await expect(loadWorkspace()).resolves.toMatchObject({ version: updated, record: { credentialId: 'new-credential' } });
  });

  it('treats same-epoch concurrent changes as conflicts so either version can be chosen', async () => {
    const [first, second] = await Promise.all([loadWorkspace(), loadWorkspace()]);
    expect(first.version).toEqual(second.version);
    const chosen = await saveWorkspace(workspace(), first.version);
    const error = await saveWorkspace(workspace(), second.version).catch((problem: unknown) => problem);
    expect(error).toBeInstanceOf(WorkspaceConflictError);
    expect(error).not.toBeInstanceOf(WorkspaceResetError);
    expect(isWorkspaceReset(second.version, chosen)).toBe(false);
    await expect(saveWorkspace(workspace(), chosen)).resolves.toEqual({ ...chosen, revision: 2 });
  });

  it.each([0, 7])('migrates existing reports at revision %d while preserving the saved initial tab', async (revision) => {
    const report = { ...workspace(), activeTab: 'panels' };
    await putRaw(revision === 0 ? report : { kind: 'ai4figure-workspace-envelope-v2', revision, record: report });
    const first = await loadWorkspace();
    expect(first).toMatchObject({ version: { revision }, record: { activeTab: 'panels' } });
    await expect(loadWorkspace()).resolves.toEqual(first);
  });

  it('does not overwrite a valid workspace that appeared before corrupt recovery runs', async () => {
    const version = await saveWorkspace(workspace(), (await loadWorkspace()).version);
    await resetCorruptWorkspace();
    await expect(loadWorkspace()).resolves.toMatchObject({ version, record: { credentialId: 'credential-1' } });
  });

  it('resets a still-corrupt workspace to a new tombstone', async () => {
    const original = await loadWorkspace();
    await putRaw({ kind: 'ai4figure-workspace-envelope-v2', revision: 'broken', record: {} });
    await resetCorruptWorkspace();
    const updated = await loadWorkspace();
    expect(updated.record).toBeNull();
    expect(updated.version.revision).toBeGreaterThan(1);
    expect(isWorkspaceReset(original.version, updated.version)).toBe(true);
  });
});

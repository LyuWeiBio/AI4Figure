import { workspaceRecordSchema } from '../runtime-schemas';
import type { WorkspaceRecord } from '../types';

const DATABASE = 'ai4figure-workspace';
const STORE = 'sessions';
const ACTIVE_KEY = 'active';
const VERSION_INDEX = 'by-epoch-and-revision';
const ENVELOPE_KIND = 'ai4figure-workspace-envelope-v2';
export const WORKSPACE_BROADCAST_CHANNEL = 'ai4figure-workspace-v2';

export type WorkspaceVersion = { epoch: string; revision: number };
type WorkspaceSnapshot = { record: WorkspaceRecord | null; version: WorkspaceVersion };
type WorkspaceEnvelope = WorkspaceVersion & {
  kind: typeof ENVELOPE_KIND;
  record: WorkspaceRecord | null;
};

export class WorkspaceConflictError extends Error {
  constructor() {
    super('另一个标签页已更新或清除了工作区；为避免恢复旧报告，本次写入已取消。');
    this.name = 'WorkspaceConflictError';
  }
}

export class WorkspaceResetError extends WorkspaceConflictError {
  constructor() {
    super();
    this.name = 'WorkspaceResetError';
  }
}

export function isWorkspaceReset(previous: WorkspaceVersion | null, current: WorkspaceVersion) {
  return previous !== null && previous.epoch !== current.epoch;
}

function database() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 2);
    request.onupgradeneeded = () => {
      const store = request.result.objectStoreNames.contains(STORE)
        ? request.transaction!.objectStore(STORE) : request.result.createObjectStore(STORE);
      // IndexedDB maintains this index in the same transaction as the report.
      store.createIndex(VERSION_INDEX, ['epoch', 'revision']);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('无法打开本地报告存储。'));
  });
}

function decodeStored(value: unknown): { record: WorkspaceRecord | null; revision: number; epoch?: string } {
  if (value && typeof value === 'object' && (value as Partial<WorkspaceEnvelope>).kind === ENVELOPE_KIND) {
    const envelope = value as Partial<WorkspaceEnvelope>;
    if (!Number.isSafeInteger(envelope.revision) || Number(envelope.revision) < 0) throw new Error('本地工作区版本无效。');
    if (envelope.epoch !== undefined && (typeof envelope.epoch !== 'string' || !envelope.epoch)) throw new Error('本地工作区标记无效。');
    const version = { revision: Number(envelope.revision), epoch: envelope.epoch };
    if (envelope.record === null) return { record: null, ...version };
    const parsed = workspaceRecordSchema.safeParse(envelope.record);
    if (!parsed.success) throw new Error('本地工作区内容损坏或版本不兼容。');
    return { record: parsed.data as WorkspaceRecord, ...version };
  }
  const legacy = workspaceRecordSchema.safeParse(value);
  if (legacy.success) return { record: legacy.data as WorkspaceRecord, revision: 0 };
  if (value === undefined) return { record: null, revision: 0 };
  throw new Error('本地工作区内容损坏或版本不兼容。');
}

function broadcastVersion(version: WorkspaceVersion) {
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    const channel = new BroadcastChannel(WORKSPACE_BROADCAST_CHANNEL);
    channel.postMessage(version);
    channel.close();
  } catch {
    // IndexedDB remains authoritative; focus or a later read can reconcile.
  }
}

export async function loadWorkspace(): Promise<WorkspaceSnapshot> {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const request = store.get(ACTIVE_KEY);
      let result: WorkspaceSnapshot | undefined;
      request.onsuccess = () => {
        try {
          const { record, revision, epoch } = decodeStored(request.result);
          const version = { revision, epoch: epoch ?? crypto.randomUUID() };
          // Initialize a fresh database or adopt a legacy report atomically.
          // All tabs must agree on the epoch even when no report exists yet.
          if (!epoch) store.put({ kind: ENVELOPE_KIND, ...version, record } satisfies WorkspaceEnvelope, ACTIVE_KEY);
          result = { record, version };
        }
        catch (error) { reject(error); }
      };
      request.onerror = () => reject(request.error || new Error('无法读取本地报告。'));
      tx.oncomplete = () => {
        if (result) resolve(result);
      };
      tx.onerror = () => reject(tx.error || new Error('读取本地报告的事务失败。'));
      tx.onabort = () => reject(tx.error || new Error('读取本地报告的事务已取消。'));
    });
  } finally {
    db.close();
  }
}

export async function loadWorkspaceIfChanged(known: WorkspaceVersion): Promise<WorkspaceSnapshot | null> {
  const db = await database();
  try {
    const unchanged = await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const request = tx.objectStore(STORE).index(VERSION_INDEX).getKey([known.epoch, known.revision]);
      tx.oncomplete = () => resolve(request.result === ACTIVE_KEY);
      tx.onabort = () => reject(tx.error || new Error('无法读取本地工作区版本。'));
    });
    if (unchanged) return null;
  } finally {
    db.close();
  }
  // A missing index entry can mean a different revision, a legacy record, or
  // deletion of the database. Read the authoritative snapshot in every case.
  return loadWorkspace();
}

async function commit(record: WorkspaceRecord | null, expected: WorkspaceVersion) {
  const db = await database();
  try {
    const version = await new Promise<WorkspaceVersion>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const read = store.get(ACTIVE_KEY);
      const nextVersion = {
        revision: expected.revision + 1,
        epoch: record ? expected.epoch : crypto.randomUUID(),
      };
      let rejected = false;
      const fail = (error: unknown) => {
        if (rejected) return;
        rejected = true;
        reject(error);
      };
      read.onsuccess = () => {
        let current: ReturnType<typeof decodeStored>;
        try { current = decodeStored(read.result); }
        catch (error) {
          fail(error);
          tx.abort();
          return;
        }
        if (current.epoch !== expected.epoch || current.revision !== expected.revision) {
          fail(current.epoch === expected.epoch ? new WorkspaceConflictError() : new WorkspaceResetError());
          tx.abort();
          return;
        }
        store.put({ kind: ENVELOPE_KIND, ...nextVersion, record } satisfies WorkspaceEnvelope, ACTIVE_KEY);
      };
      read.onerror = () => fail(read.error || new Error('无法读取当前工作区版本。'));
      tx.oncomplete = () => {
        if (!rejected) resolve(nextVersion);
      };
      tx.onerror = () => fail(tx.error || new Error('本地报告存储失败。'));
      tx.onabort = () => fail(tx.error || new Error('本地报告存储事务已取消。'));
    });
    broadcastVersion(version);
    return version;
  } finally {
    db.close();
  }
}

export function saveWorkspace(record: WorkspaceRecord, expectedVersion: WorkspaceVersion) {
  const parsed = workspaceRecordSchema.parse(record) as WorkspaceRecord;
  return commit(parsed, expectedVersion);
}

export function clearWorkspace(expectedVersion: WorkspaceVersion) {
  return commit(null, expectedVersion);
}

export async function resetCorruptWorkspace() {
  const db = await database();
  let resetVersion: WorkspaceVersion | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const read = store.get(ACTIVE_KEY);
      read.onsuccess = () => {
        try {
          decodeStored(read.result);
        } catch {
          const rawRevision = read.result && typeof read.result === 'object'
            ? Number((read.result as { revision?: unknown }).revision)
            : 0;
          const nextRawRevision = Number.isSafeInteger(rawRevision) && rawRevision >= 0 && rawRevision < Number.MAX_SAFE_INTEGER
            ? rawRevision + 1
            : 0;
          resetVersion = { revision: Math.max(Date.now(), nextRawRevision), epoch: crypto.randomUUID() };
          store.put({ kind: ENVELOPE_KIND, ...resetVersion, record: null } satisfies WorkspaceEnvelope, ACTIVE_KEY);
        }
      };
      read.onerror = () => reject(read.error || new Error('无法检查损坏的本地工作区。'));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('无法重置损坏的本地工作区。'));
      tx.onabort = () => reject(tx.error || new Error('重置本地工作区的事务已取消。'));
    });
    if (resetVersion) broadcastVersion(resetVersion);
  } finally {
    db.close();
  }
}

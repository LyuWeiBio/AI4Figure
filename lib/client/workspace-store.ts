import { workspaceRecordSchema } from '../runtime-schemas';
import type { WorkspaceRecord } from '../types';

const DATABASE = 'ai4figure-workspace';
const STORE = 'sessions';
const ACTIVE_KEY = 'active';
const ENVELOPE_KIND = 'ai4figure-workspace-envelope-v2';
export const WORKSPACE_BROADCAST_CHANNEL = 'ai4figure-workspace-v2';

type WorkspaceEnvelope = {
  kind: typeof ENVELOPE_KIND;
  revision: number;
  record: WorkspaceRecord | null;
};

export class WorkspaceConflictError extends Error {
  constructor() {
    super('另一个标签页已更新或清除了工作区；为避免恢复旧报告，本次写入已取消。');
    this.name = 'WorkspaceConflictError';
  }
}

function database() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('无法打开本地报告存储。'));
  });
}

function decodeStored(value: unknown): { record: WorkspaceRecord | null; revision: number } {
  if (value && typeof value === 'object' && (value as Partial<WorkspaceEnvelope>).kind === ENVELOPE_KIND) {
    const envelope = value as Partial<WorkspaceEnvelope>;
    if (!Number.isSafeInteger(envelope.revision) || Number(envelope.revision) < 0) throw new Error('本地工作区版本无效。');
    if (envelope.record === null) return { record: null, revision: Number(envelope.revision) };
    const parsed = workspaceRecordSchema.safeParse(envelope.record);
    if (!parsed.success) throw new Error('本地工作区内容损坏或版本不兼容。');
    return { record: parsed.data as WorkspaceRecord, revision: Number(envelope.revision) };
  }
  const legacy = workspaceRecordSchema.safeParse(value);
  if (legacy.success) return { record: legacy.data as WorkspaceRecord, revision: 0 };
  if (value === undefined) return { record: null, revision: 0 };
  throw new Error('本地工作区内容损坏或版本不兼容。');
}

function broadcastRevision(revision: number) {
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    const channel = new BroadcastChannel(WORKSPACE_BROADCAST_CHANNEL);
    channel.postMessage({ revision });
    channel.close();
  } catch {
    // IndexedDB remains authoritative; focus or a later read can reconcile.
  }
}

export async function loadWorkspace(): Promise<{ record: WorkspaceRecord | null; revision: number }> {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const request = tx.objectStore(STORE).get(ACTIVE_KEY);
      let result: { record: WorkspaceRecord | null; revision: number } | undefined;
      request.onsuccess = () => {
        try { result = decodeStored(request.result); }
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

async function commit(record: WorkspaceRecord | null, expectedRevision: number) {
  const db = await database();
  try {
    const revision = await new Promise<number>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const read = store.get(ACTIVE_KEY);
      let nextRevision = expectedRevision;
      let rejected = false;
      const fail = (error: unknown) => {
        if (rejected) return;
        rejected = true;
        reject(error);
      };
      read.onsuccess = () => {
        let current: { record: WorkspaceRecord | null; revision: number };
        try { current = decodeStored(read.result); }
        catch (error) {
          fail(error);
          tx.abort();
          return;
        }
        if (current.revision !== expectedRevision) {
          fail(new WorkspaceConflictError());
          tx.abort();
          return;
        }
        nextRevision = expectedRevision + 1;
        store.put({ kind: ENVELOPE_KIND, revision: nextRevision, record } satisfies WorkspaceEnvelope, ACTIVE_KEY);
      };
      read.onerror = () => fail(read.error || new Error('无法读取当前工作区版本。'));
      tx.oncomplete = () => {
        if (!rejected) resolve(nextRevision);
      };
      tx.onerror = () => fail(tx.error || new Error('本地报告存储失败。'));
      tx.onabort = () => fail(tx.error || new Error('本地报告存储事务已取消。'));
    });
    broadcastRevision(revision);
    return revision;
  } finally {
    db.close();
  }
}

export function saveWorkspace(record: WorkspaceRecord, expectedRevision: number) {
  const parsed = workspaceRecordSchema.parse(record) as WorkspaceRecord;
  return commit(parsed, expectedRevision);
}

export function clearWorkspace(expectedRevision: number) {
  return commit(null, expectedRevision);
}

export async function resetCorruptWorkspace() {
  const db = await database();
  let revision = 0;
  let changed = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const read = store.get(ACTIVE_KEY);
      read.onsuccess = () => {
        try {
          revision = decodeStored(read.result).revision;
        } catch {
          const rawRevision = read.result && typeof read.result === 'object'
            ? Number((read.result as { revision?: unknown }).revision)
            : 0;
          const nextRawRevision = Number.isSafeInteger(rawRevision) && rawRevision >= 0 && rawRevision < Number.MAX_SAFE_INTEGER
            ? rawRevision + 1
            : 0;
          revision = Math.max(Date.now(), nextRawRevision);
          changed = true;
          store.put({ kind: ENVELOPE_KIND, revision, record: null } satisfies WorkspaceEnvelope, ACTIVE_KEY);
        }
      };
      read.onerror = () => reject(read.error || new Error('无法检查损坏的本地工作区。'));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('无法重置损坏的本地工作区。'));
      tx.onabort = () => reject(tx.error || new Error('重置本地工作区的事务已取消。'));
    });
    if (changed) broadcastRevision(revision);
    return revision;
  } finally {
    db.close();
  }
}

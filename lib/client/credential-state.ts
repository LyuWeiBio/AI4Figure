import type { ModelCredential } from '../types';
import { MAX_MODEL_CREDENTIALS, MAX_MODEL_CREDENTIALS_PER_PERSISTENCE } from '../credential-limits';

export type CommitResult = { ok: true } | { ok: false; reason: 'conflict' | 'deleted' | 'limit' | 'storage' };

export type CommitDecision =
  | { ok: true; next: ModelCredential[] }
  | { ok: false; reason: 'conflict' | 'deleted' | 'limit' };

export function sharesCredentialOrigin(currentEndpoint: string, nextEndpoint: string) {
  try {
    const current = new URL(currentEndpoint);
    const next = new URL(nextEndpoint);
    return current.protocol === 'https:' && next.protocol === 'https:' && current.origin === next.origin;
  } catch {
    return false;
  }
}

export function shouldApplyCredentialSnapshot(
  startedGeneration: number,
  currentGeneration: number,
  snapshotRevision: number,
  currentRevision: number,
) {
  return startedGeneration === currentGeneration && snapshotRevision >= currentRevision;
}

/**
 * Within one tab, loads, saves and clears are serialized and every newer
 * operation bumps the generation. A current-generation load that returns a
 * lower revision than the tab holds therefore means the browser storage was
 * reset (for example, site data was cleared while the tab was open). That
 * snapshot is authoritative: the tab must drop the keys it still holds.
 */
export function isCredentialStorageReset(
  startedGeneration: number,
  currentGeneration: number,
  snapshotRevision: number,
  currentRevision: number,
) {
  return startedGeneration === currentGeneration && snapshotRevision < currentRevision;
}

export function normalizeCredentialSnapshotSelection(credentials: ModelCredential[], selectedId: string) {
  const usable = credentials.filter((credential) => Boolean(credential.endpoint));
  return {
    credentials,
    selectedId: usable.some((credential) => credential.id === selectedId)
      ? selectedId
      : usable[0]?.id || '',
  };
}

export function commitCredentialVersioned(
  current: ModelCredential[],
  credential: ModelCredential,
  expectedUpdatedAt?: string,
): CommitDecision {
  const currentIndex = current.findIndex((item) => item.id === credential.id);
  if (expectedUpdatedAt !== undefined) {
    if (currentIndex < 0) return { ok: false, reason: 'deleted' };
    if (current[currentIndex].updatedAt !== expectedUpdatedAt) return { ok: false, reason: 'conflict' };
  } else if (currentIndex >= 0) {
    return { ok: false, reason: 'conflict' };
  }

  const next = currentIndex >= 0
    ? current.map((item, index) => index === currentIndex ? credential : item)
    : [credential, ...current];
  const sessionCount = next.filter((item) => item.secretPersistence === 'session').length;
  const rememberedCount = next.length - sessionCount;
  if (next.length > MAX_MODEL_CREDENTIALS
    || sessionCount > MAX_MODEL_CREDENTIALS_PER_PERSISTENCE
    || rememberedCount > MAX_MODEL_CREDENTIALS_PER_PERSISTENCE) {
    return { ok: false, reason: 'limit' };
  }

  return { ok: true, next };
}

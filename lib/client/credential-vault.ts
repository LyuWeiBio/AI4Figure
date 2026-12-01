import type { CredentialProfile, CredentialSecret, ModelCredential } from '../types';
import { resolveProviderEndpoint } from '../provider-config';
import { DEFAULT_MAX_OUTPUT_TOKENS, MAX_MODEL_CREDENTIALS, MAX_MODEL_CREDENTIALS_PER_PERSISTENCE } from '../credential-limits';

const SESSION_PROFILES_KEY = 'ai4figure-credential-profiles-v2';
const SESSION_SECRETS_KEY = 'ai4figure-credential-secrets-v2';
const SELECTION_KEY = 'ai4figure-selected-model-v2';
const SESSION_BLOCKED_AUTHORIZATIONS_KEY = 'ai4figure-credential-session-authorizations-v4';
const SESSION_CLEAR_REVISION_KEY = 'ai4figure-credential-clear-revision-v4';
const SESSION_LEGACY_V1_SOURCE_KEY = 'ai4figure-credential-legacy-v1-source-v4';
const SESSION_KEYS = [SESSION_PROFILES_KEY, SESSION_SECRETS_KEY, SELECTION_KEY, SESSION_BLOCKED_AUTHORIZATIONS_KEY, SESSION_LEGACY_V1_SOURCE_KEY];
const SESSION_SNAPSHOT_KEYS = [...SESSION_KEYS, SESSION_CLEAR_REVISION_KEY];

const DATABASE = 'ai4figure-credentials';
const STORE = 'vault';
const ACTIVE_KEY = 'remembered';
const VAULT_KIND = 'ai4figure-credential-vault-v4';
export const CREDENTIAL_VAULT_BROADCAST_CHANNEL = 'ai4figure-credential-vault-v4';
export const CREDENTIAL_VAULT_PULSE_KEY = 'ai4figure-credential-vault-pulse-v4';
export const CREDENTIAL_VAULT_SOURCE_ID = crypto.randomUUID();

// v2/v3 localStorage formats only existed in unreleased development builds.
// They are never migrated; an explicit clear still removes any copy left here.
const OBSOLETE_SECRET_KEYS = ['ai4figure-remembered-secrets-v2', 'ai4figure-remembered-vault-v3'];
const OBSOLETE_LOCAL_KEYS = [
  ...OBSOLETE_SECRET_KEYS,
  'ai4figure-remembered-profiles-v2',
  'ai4figure-credential-clear-fence-v3',
  SELECTION_KEY,
];
const OBSOLETE_TOMBSTONE_PREFIX = 'ai4figure-credential-tombstone-v3:';
export const CREDENTIAL_VAULT_LEGACY_V1_KEY = 'figure-review-model-vault-v1';
const LEGACY_VAULT_KEY = CREDENTIAL_VAULT_LEGACY_V1_KEY;
export const CREDENTIAL_VAULT_LEGACY_V1_SELECTION_KEY = 'figure-review-selected-model-v1';
const LEGACY_SELECTION_KEY = CREDENTIAL_VAULT_LEGACY_V1_SELECTION_KEY;

type PersistentVault = {
  kind: typeof VAULT_KIND;
  revision: number;
  clearRevision: number;
  credentials: ModelCredential[];
  selectedId: string;
  sessionBarriers: Array<{ id: string; token: string }>;
  sessionBarrierAll?: string;
};

type LegacyV1SessionSource = {
  version: 1;
  fingerprint: string;
  derivedIds: string[];
};

type LoadedCredentialVault = {
  credentials: ModelCredential[];
  selectedId: string;
  revision: number;
  notice?: string;
};

let operationQueue: Promise<void> = Promise.resolve();
let operationInvalidationGeneration = 0;
let sessionInvalidationGeneration = 0;

export function invalidateCredentialVaultOperations(clearSessions = true) {
  operationInvalidationGeneration += 1;
  if (clearSessions) sessionInvalidationGeneration = operationInvalidationGeneration;
}

function assertOperationCurrent(generation: number) {
  if (generation !== operationInvalidationGeneration) throw new CredentialVaultConflictError();
}

function serializeOperation<T>(operation: () => Promise<T>): Promise<T> {
  const result = operationQueue.then(operation, operation);
  operationQueue = result.then(() => undefined, () => undefined);
  return result;
}

export type CredentialVaultVersion = { revision: number };

export class CredentialVaultConflictError extends Error {
  constructor() {
    super('另一个标签页已更新或清除了模型配置；为避免恢复旧密钥，本次保存已取消。');
    this.name = 'CredentialVaultConflictError';
  }
}

export class CredentialVaultPartialClearError extends Error {
  readonly revision: number;

  constructor(revision: number) {
    super('新版凭据与当前会话已清除，但浏览器拒绝删除一个或多个旧版 localStorage 副本。');
    this.name = 'CredentialVaultPartialClearError';
    this.revision = revision;
  }
}

export class CredentialVaultCapacityError extends Error {
  constructor() {
    super(`模型配置最多保存 ${MAX_MODEL_CREDENTIALS} 个，且会话与长期配置各不超过 ${MAX_MODEL_CREDENTIALS_PER_PERSISTENCE} 个；历史超限状态仅允许选择配置，或逐步删除使超限数量减少。`);
    this.name = 'CredentialVaultCapacityError';
  }
}

function profiles(credentials: ModelCredential[]): CredentialProfile[] {
  return credentials.map((credential) => ({
    id: credential.id,
    label: credential.label,
    provider: credential.provider,
    model: credential.model,
    endpoint: credential.endpoint,
    reasoningEffort: credential.reasoningEffort,
    contextTokens: credential.contextTokens,
    maxOutputTokens: credential.maxOutputTokens,
    keyHint: credential.keyHint,
    secretPersistence: credential.secretPersistence,
    verifiedAt: credential.verifiedAt,
    verifiedLatencyMs: credential.verifiedLatencyMs,
    structuredMode: credential.structuredMode,
    createdAt: credential.createdAt,
    updatedAt: credential.updatedAt,
  }));
}

function secrets(credentials: ModelCredential[]): CredentialSecret[] {
  return credentials.map((credential) => ({ credentialId: credential.id, apiKey: credential.apiKey }));
}

function blockedSessionSignature(credential: ModelCredential) {
  return JSON.stringify([credential.id, credential.apiKey, credential.updatedAt]);
}

function blockedSessionAuthorizations(value: unknown) {
  const authorizations = new Map<string, { signature: string; barrier: string }>();
  if (!Array.isArray(value)) return authorizations;
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') return new Map<string, { signature: string; barrier: string }>();
    const candidate = entry as { id?: unknown; signature?: unknown; barrier?: unknown };
    if (typeof candidate.id !== 'string' || !candidate.id || candidate.id.length > 120
      || typeof candidate.signature !== 'string' || candidate.signature.length > 5_000
      || typeof candidate.barrier !== 'string' || !candidate.barrier || candidate.barrier.length > 512
      || authorizations.has(candidate.id)) return new Map<string, { signature: string; barrier: string }>();
    authorizations.set(candidate.id, { signature: candidate.signature, barrier: candidate.barrier });
  }
  return authorizations;
}

function authorizedSessionCredentials(
  vault: PersistentVault,
  sessionCredentials: ModelCredential[],
  authorizations: ReturnType<typeof blockedSessionAuthorizations>,
) {
  const persistentIds = new Set(vault.credentials.map((credential) => credential.id));
  return sessionCredentials.filter((credential) => {
    if (persistentIds.has(credential.id)) return false;
    const barrier = sessionBarrierToken(vault, credential.id);
    if (!barrier) return true;
    const authorization = authorizations.get(credential.id);
    return authorization?.barrier === barrier
      && authorization.signature === blockedSessionSignature(credential);
  });
}

function sessionBarrierToken(
  vault: Pick<PersistentVault, 'sessionBarriers' | 'sessionBarrierAll'>,
  credentialId: string,
) {
  const exact = vault.sessionBarriers.find((barrier) => barrier.id === credentialId)?.token;
  if (!vault.sessionBarrierAll && !exact) return undefined;
  return JSON.stringify([vault.sessionBarrierAll || '', exact || '']);
}

function credentialCapacity(credentials: ModelCredential[]) {
  const session = credentials.filter((credential) => credential.secretPersistence !== 'remembered').length;
  const remembered = credentials.length - session;
  const excess = Math.max(0, credentials.length - MAX_MODEL_CREDENTIALS)
    + Math.max(0, session - MAX_MODEL_CREDENTIALS_PER_PERSISTENCE)
    + Math.max(0, remembered - MAX_MODEL_CREDENTIALS_PER_PERSISTENCE);
  return { excess };
}

function isSafeOverCapacityWrite(current: ModelCredential[], next: ModelCredential[]) {
  const currentById = new Map(current.map((credential) => [credential.id, JSON.stringify(credential)]));
  if (!next.every((credential) => currentById.get(credential.id) === JSON.stringify(credential))) return false;
  if (next.length === current.length) return true;
  if (next.length > current.length) return false;
  return credentialCapacity(next).excess < credentialCapacity(current).excess;
}

function merge(profileValues: unknown, secretValues: unknown): ModelCredential[] {
  if (!Array.isArray(profileValues) || !Array.isArray(secretValues)) return [];
  const secretMap = new Map<string, string>();
  for (const value of secretValues) {
    if (!value || typeof value !== 'object') continue;
    const secret = value as Partial<CredentialSecret>;
    if (typeof secret.credentialId === 'string' && typeof secret.apiKey === 'string' && secret.apiKey.length >= 8) {
      secretMap.set(secret.credentialId, secret.apiKey);
    }
  }
  return profileValues.flatMap((value) => {
    if (!value || typeof value !== 'object') return [];
    const profile = value as Partial<CredentialProfile>;
    const apiKey = typeof profile.id === 'string' ? secretMap.get(profile.id) : undefined;
    if (!apiKey || typeof profile.id !== 'string' || typeof profile.label !== 'string' || typeof profile.model !== 'string') return [];
    return [{ ...profile, apiKey } as ModelCredential];
  });
}

function parseJson(key: string, storage: Storage): { value: unknown; corrupt: boolean } {
  const raw = storage.getItem(key);
  if (!raw) return { value: [], corrupt: false };
  try { return { value: JSON.parse(raw) as unknown, corrupt: false }; }
  catch { return { value: [], corrupt: true }; }
}

function validCredentials(value: unknown, persistence: ModelCredential['secretPersistence']): ModelCredential[] {
  if (!Array.isArray(value)) return [];
  const seenIds = new Set<string>();
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const credential = entry as Partial<ModelCredential>;
    const provider = credential.provider;
    if (provider !== 'openai' && provider !== 'anthropic' && provider !== 'gemini' && provider !== 'kimi' && provider !== 'compatible') return [];
    const id = typeof credential.id === 'string' ? credential.id.trim().slice(0, 120) : '';
    const label = typeof credential.label === 'string' ? credential.label.trim().slice(0, 80) : '';
    const rawModel = typeof credential.model === 'string' ? credential.model.trim().slice(0, 160) : '';
    const model = provider === 'kimi' && rawModel.toLowerCase() === 'kimi-k3' ? 'k3' : rawModel;
    const apiKey = typeof credential.apiKey === 'string' ? credential.apiKey.trim() : '';
    if (!id || seenIds.has(id) || !label || !model || !/^[A-Za-z0-9._:/@-]+$/.test(model) || apiKey.length < 8 || apiKey.length > 4_096) return [];
    let endpoint: string | null = null;
    if (typeof credential.endpoint === 'string' && credential.endpoint.trim()) {
      try { endpoint = resolveProviderEndpoint(provider, credential.endpoint); }
      catch { endpoint = null; }
    }
    const contextTokens = Number.isInteger(credential.contextTokens) && Number(credential.contextTokens) >= 32_768 && Number(credential.contextTokens) <= 2_000_000
      ? Number(credential.contextTokens)
      : 128_000;
    const maxOutputTokens = Number.isInteger(credential.maxOutputTokens)
      && Number(credential.maxOutputTokens) >= 2_048
      && Number(credential.maxOutputTokens) <= 131_072
      && Number(credential.maxOutputTokens) + 16_000 < contextTokens
      ? Number(credential.maxOutputTokens)
      : Math.min(DEFAULT_MAX_OUTPUT_TOKENS, contextTokens - 16_001);
    const effort = credential.reasoningEffort;
    const reasoningEffort: ModelCredential['reasoningEffort'] = effort === 'minimal' || effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh' || effort === 'max' ? effort : 'default';
    const now = new Date().toISOString();
    const validDate = (date: unknown) => typeof date === 'string' && !Number.isNaN(Date.parse(date)) ? date : undefined;
    // A corrected model ID was never verified, so it must be re-tested.
    const verified = Boolean(endpoint) && model === rawModel;
    const verifiedAt = verified ? validDate(credential.verifiedAt) : undefined;
    const mode = credential.structuredMode;
    const structuredMode = provider === 'compatible'
      && verifiedAt
      && endpoint === credential.endpoint
      && model === credential.model
      && apiKey === credential.apiKey
      && reasoningEffort === credential.reasoningEffort
      && contextTokens === credential.contextTokens
      && maxOutputTokens === credential.maxOutputTokens
      && (mode === 'native-schema' || mode === 'json-object')
      ? mode
      : undefined;
    seenIds.add(id);
    return [{
      id,
      label,
      provider,
      model,
      endpoint,
      apiKey,
      reasoningEffort,
      contextTokens,
      maxOutputTokens,
      keyHint: typeof credential.keyHint === 'string' ? credential.keyHint.slice(0, 80) : `•••• ${apiKey.slice(-4)}`,
      secretPersistence: persistence,
      verifiedAt,
      ...(structuredMode ? { structuredMode } : {}),
      verifiedLatencyMs: verified && Number.isInteger(credential.verifiedLatencyMs) && Number(credential.verifiedLatencyMs) > 0 && Number(credential.verifiedLatencyMs) < 300_000 ? Number(credential.verifiedLatencyMs) : undefined,
      createdAt: validDate(credential.createdAt) || now,
      updatedAt: validDate(credential.updatedAt) || now,
    }];
  });
}

function snapshot(storage: Storage, keys: string[]) {
  return new Map(keys.map((key) => [key, storage.getItem(key)]));
}

function restore(storage: Storage, values: Map<string, string | null>) {
  for (const [key, value] of values) {
    try {
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, value);
    } catch {
      // Preserve the original actionable storage error.
    }
  }
}

function readLegacyV1Snapshot() {
  return {
    vault: window.localStorage.getItem(LEGACY_VAULT_KEY),
    selection: window.localStorage.getItem(LEGACY_SELECTION_KEY),
  };
}

function sameLegacyV1Snapshot(
  left: ReturnType<typeof readLegacyV1Snapshot>,
  right: ReturnType<typeof readLegacyV1Snapshot>,
) {
  // Selection contains no secret and is not an ownership/deletion signal.
  // Only the payload participates in migration/save invalidation.
  return left.vault === right.vault;
}

function database() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('无法打开本地凭据存储。'));
  });
}

function normalizeBlockedSessionIds(value: unknown) {
  if (value === undefined) return [] as string[];
  if (!Array.isArray(value) || value.length > 10_000) return undefined;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const valueId of value) {
    if (typeof valueId !== 'string' || !valueId || valueId.length > 120 || seen.has(valueId)) return undefined;
    seen.add(valueId);
    ids.push(valueId);
  }
  return ids;
}

function normalizeSessionBarriers(value: unknown) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 10_000) return null;
  const barriers: Array<{ id: string; token: string }> = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') return null;
    const candidate = entry as { id?: unknown; token?: unknown };
    if (typeof candidate.id !== 'string' || !candidate.id || candidate.id.length > 120
      || typeof candidate.token !== 'string' || !candidate.token || candidate.token.length > 256
      || seen.has(candidate.id)) return null;
    seen.add(candidate.id);
    barriers.push({ id: candidate.id, token: candidate.token });
  }
  return barriers.sort((left, right) => left.id.localeCompare(right.id));
}

function normalizeSessionBarrierAll(value: unknown) {
  if (value === undefined) return undefined;
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : null;
}

function decodePersistent(value: unknown): { vault: PersistentVault; corrupt: boolean } {
  if (value === undefined) return { vault: { kind: VAULT_KIND, revision: 0, clearRevision: 0, credentials: [], selectedId: '', sessionBarriers: [] }, corrupt: false };
  if (value && typeof value === 'object') {
    const candidate = value as Partial<PersistentVault> & { blockedSessionIds?: unknown; blockAllSessions?: unknown };
    if (candidate.kind === VAULT_KIND && Number.isSafeInteger(candidate.revision) && Number(candidate.revision) >= 0 && Array.isArray(candidate.credentials)) {
      const revision = Number(candidate.revision);
      const credentials = validCredentials(candidate.credentials, 'remembered');
      const credentialsCorrupt = JSON.stringify(credentials) !== JSON.stringify(candidate.credentials);
      const clearRevision = Number.isSafeInteger(candidate.clearRevision)
        && Number(candidate.clearRevision) >= 0
        && Number(candidate.clearRevision) <= revision
        ? Number(candidate.clearRevision)
        : revision;
      const selectedId = typeof candidate.selectedId === 'string' && credentials.some((credential) => credential.id === candidate.selectedId)
        ? candidate.selectedId
        : credentials[0]?.id || '';
      const normalizedBarriers = normalizeSessionBarriers(candidate.sessionBarriers);
      const normalizedLegacyIds = normalizeBlockedSessionIds(candidate.blockedSessionIds);
      const usingLegacyBarriers = candidate.sessionBarriers === undefined && candidate.blockedSessionIds !== undefined;
      const missingLegacyBarrier = revision > 0
        && candidate.sessionBarriers === undefined
        && candidate.blockedSessionIds === undefined;
      const barrierMetadataCorrupt = normalizedBarriers === null || normalizedLegacyIds === undefined || missingLegacyBarrier;
      const sessionBarriers = normalizedBarriers
        ?? (normalizedLegacyIds || []).map((id) => ({ id, token: `legacy:${revision}` }));
      const normalizedBarrierAll = normalizeSessionBarrierAll(candidate.sessionBarrierAll);
      const legacyBlockAllValid = candidate.blockAllSessions === undefined || typeof candidate.blockAllSessions === 'boolean';
      const barrierAllCorrupt = normalizedBarrierAll === null || !legacyBlockAllValid;
      const requiresGlobalBarrier = credentialsCorrupt
        || barrierMetadataCorrupt
        || barrierAllCorrupt
        || candidate.blockAllSessions === true;
      const sessionBarrierAll = requiresGlobalBarrier
        ? `corrupt:${revision}`
        : normalizedBarrierAll ?? undefined;
      return {
        vault: {
          kind: VAULT_KIND,
          revision,
          clearRevision,
          credentials,
          selectedId,
          sessionBarriers,
          sessionBarrierAll,
        },
        corrupt: clearRevision !== candidate.clearRevision
          || selectedId !== candidate.selectedId
          || barrierMetadataCorrupt
          || barrierAllCorrupt
          || usingLegacyBarriers
          || candidate.blockAllSessions !== undefined
          || (candidate.sessionBarriers !== undefined && JSON.stringify(sessionBarriers) !== JSON.stringify(candidate.sessionBarriers))
          || (candidate.sessionBarrierAll !== undefined && sessionBarrierAll !== candidate.sessionBarrierAll)
          || credentialsCorrupt,
      };
    }
  }
  return { vault: { kind: VAULT_KIND, revision: 0, clearRevision: 0, credentials: [], selectedId: '', sessionBarriers: [], sessionBarrierAll: 'corrupt:0' }, corrupt: true };
}

async function readPersistent() {
  const db = await database();
  try {
    return await new Promise<ReturnType<typeof decodePersistent>>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const request = tx.objectStore(STORE).get(ACTIVE_KEY);
      let result: ReturnType<typeof decodePersistent> | undefined;
      request.onsuccess = () => { result = decodePersistent(request.result); };
      request.onerror = () => reject(request.error || new Error('无法读取长期凭据。'));
      tx.oncomplete = () => { if (result) resolve(result); };
      tx.onerror = () => reject(tx.error || new Error('读取长期凭据的事务失败。'));
      tx.onabort = () => reject(tx.error || new Error('读取长期凭据的事务已取消。'));
    });
  } finally {
    db.close();
  }
}

// The default selection is deliberately not compared: a selection-only change
// must not create a revision, because every other tab fails closed (aborting
// its analysis) on any newer revision. commitPersistent stores the new default
// at the same revision instead (writeSelectionHint); open tabs keep their own
// pinned selection.
function samePersistentState(
  current: PersistentVault,
  credentials: ModelCredential[],
  sessionBarriers: Array<{ id: string; token: string }>,
  sessionBarrierAll?: string,
) {
  return JSON.stringify(current.credentials) === JSON.stringify(credentials)
    && JSON.stringify(current.sessionBarriers) === JSON.stringify(sessionBarriers)
    && current.sessionBarrierAll === sessionBarrierAll;
}

// Best effort: the default only seeds tabs without their own selection, so a
// refused write (for example a full disk) must never fail the user's pick. It
// runs in its own transaction and only when the vault is still at the
// revision the selection was made against.
function writeSelectionHint(db: IDBDatabase, hint: { selectedId: string; revision: number }) {
  return new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const request = store.get(ACTIVE_KEY);
      request.onsuccess = () => {
        const decoded = decodePersistent(request.result);
        if (decoded.corrupt || !request.result || decoded.vault.revision !== hint.revision
          || decoded.vault.selectedId === hint.selectedId
          || !decoded.vault.credentials.some((credential) => credential.id === hint.selectedId)) return;
        try { store.put({ ...(request.result as PersistentVault), selectedId: hint.selectedId }, ACTIVE_KEY); }
        catch { /* the hint is optional */ }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function commitPersistent(
  credentials: ModelCredential[],
  selectedId: string,
  expectedRevision: number | undefined,
  forceRevision = false,
  markCleared = false,
  barrierState?: Pick<PersistentVault, 'sessionBarriers' | 'sessionBarrierAll'>,
) {
  const db = await database();
  let selectionHint: { selectedId: string; revision: number } | null = null;
  try {
    const committed = await new Promise<{ revision: number; clearRevision: number; changed: boolean }>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const request = store.get(ACTIVE_KEY);
      let result = { revision: expectedRevision ?? 0, clearRevision: 0, changed: false };
      let rejected = false;
      const fail = (error: unknown) => {
        if (rejected) return;
        rejected = true;
        reject(error);
      };
      request.onsuccess = () => {
        const decoded = decodePersistent(request.result);
        if (decoded.corrupt && expectedRevision !== undefined && expectedRevision !== 0) {
          fail(new CredentialVaultConflictError());
          tx.abort();
          return;
        }
        if (expectedRevision !== undefined && decoded.vault.revision !== expectedRevision) {
          fail(new CredentialVaultConflictError());
          tx.abort();
          return;
        }
        // vault.selectedId is only the default for tabs without their own
        // selection. A tab selecting a session credential keeps the existing
        // default rather than resetting it to the first remembered entry.
        const normalizedSelection = credentials.some((credential) => credential.id === selectedId)
          ? selectedId
          : credentials.some((credential) => credential.id === decoded.vault.selectedId) ? decoded.vault.selectedId : credentials[0]?.id || '';
        const rememberedIds = new Set(credentials.map((credential) => credential.id));
        const nextRevision = decoded.vault.revision + 1;
        const sessionBarriers = new Map((markCleared ? [] : barrierState?.sessionBarriers ?? decoded.vault.sessionBarriers)
          .map((barrier) => [barrier.id, barrier.token]));
        if (!barrierState) {
          for (const previous of decoded.vault.credentials) {
            if (!rememberedIds.has(previous.id)) sessionBarriers.set(previous.id, `revision:${nextRevision}`);
          }
        }
        for (const id of rememberedIds) sessionBarriers.delete(id);
        const nextSessionBarriers = [...sessionBarriers]
          .map(([id, token]) => ({ id, token }))
          .sort((left, right) => left.id.localeCompare(right.id));
        const nextSessionBarrierAll = markCleared ? undefined : barrierState?.sessionBarrierAll ?? decoded.vault.sessionBarrierAll;
        const metadataChanged = JSON.stringify(nextSessionBarriers) !== JSON.stringify(decoded.vault.sessionBarriers)
          || nextSessionBarrierAll !== decoded.vault.sessionBarrierAll;
        if (!forceRevision && !metadataChanged && samePersistentState(decoded.vault, credentials, nextSessionBarriers, nextSessionBarrierAll)) {
          result = { revision: decoded.vault.revision, clearRevision: decoded.vault.clearRevision, changed: false };
          // Remember the pick as the default for new tabs and sessions. Only the
          // hint changes, so the revision stays and nothing is broadcast. A
          // corrupt record is left for repairCorruptPersistent to replace.
          if (!decoded.corrupt && request.result && normalizedSelection !== decoded.vault.selectedId) {
            selectionHint = { selectedId: normalizedSelection, revision: decoded.vault.revision };
          }
          return;
        }
        const initializesSessionMetadataAtRevisionZero = request.result === undefined
          && decoded.vault.revision === 0
          && credentials.length === 0
          && nextSessionBarriers.length === 0
          && nextSessionBarrierAll === undefined
          && !forceRevision
          && !markCleared;
        const revision = initializesSessionMetadataAtRevisionZero ? 0 : nextRevision;
        const clearRevision = markCleared ? revision : decoded.vault.clearRevision;
        result = { revision, clearRevision, changed: true };
        store.put({
          kind: VAULT_KIND,
          revision,
          clearRevision,
          credentials,
          selectedId: normalizedSelection,
          sessionBarriers: nextSessionBarriers,
          sessionBarrierAll: nextSessionBarrierAll,
        } satisfies PersistentVault, ACTIVE_KEY);
      };
      request.onerror = () => fail(request.error || new Error('无法读取当前凭据版本。'));
      tx.oncomplete = () => { if (!rejected) resolve(result); };
      tx.onerror = () => fail(tx.error || new Error('长期凭据保存失败。'));
      tx.onabort = () => fail(tx.error || new Error('长期凭据保存事务已取消。'));
    });
    if (selectionHint) await writeSelectionHint(db, selectionHint);
    return committed;
  } finally {
    db.close();
  }
}

async function rollbackPersistentState(previous: PersistentVault, expectedRevision: number) {
  const db = await database();
  try {
    return await new Promise<{ revision: number; changed: boolean }>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const request = store.get(ACTIVE_KEY);
      let result = { revision: expectedRevision, changed: false };
      let rejected = false;
      const fail = (error: unknown) => {
        if (rejected) return;
        rejected = true;
        reject(error);
      };
      request.onsuccess = () => {
        const current = decodePersistent(request.result);
        if (current.vault.revision !== expectedRevision) {
          fail(new CredentialVaultConflictError());
          tx.abort();
          return;
        }
        const revision = expectedRevision + 1;
        result = { revision, changed: true };
        store.put({
          ...previous,
          revision,
          sessionBarriers: previous.sessionBarriers.map((barrier) => ({ ...barrier })),
        } satisfies PersistentVault, ACTIVE_KEY);
      };
      request.onerror = () => fail(request.error || new Error('无法读取待回滚的凭据版本。'));
      tx.oncomplete = () => { if (!rejected) resolve(result); };
      tx.onerror = () => fail(tx.error || new Error('凭据回滚失败。'));
      tx.onabort = () => fail(tx.error || new Error('凭据回滚事务已取消。'));
    });
  } finally {
    db.close();
  }
}

function broadcastRevision(revision: number, cleared = false) {
  try {
    window.localStorage.setItem(CREDENTIAL_VAULT_PULSE_KEY, JSON.stringify({
      revision,
      cleared,
      source: CREDENTIAL_VAULT_SOURCE_ID,
      nonce: crypto.randomUUID(),
    }));
  } catch {
    // Focus, visibility and periodic reconciliation remain available.
  }
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    const channel = new BroadcastChannel(CREDENTIAL_VAULT_BROADCAST_CHANNEL);
    channel.postMessage({ revision, cleared, source: CREDENTIAL_VAULT_SOURCE_ID });
    channel.close();
  } catch {
    // IndexedDB remains authoritative; another tab will reconcile on its next read.
  }
}

function legacyRawFingerprint(value: string | null) {
  if (value === null) return 'absent';
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  first ^= first >>> 16;
  second ^= second >>> 13;
  return `${value.length}:${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
}

function parseLegacyV1SessionSource(raw: string | null) {
  if (raw === null) return { source: undefined, corrupt: false };
  try {
    const parsed = JSON.parse(raw) as Partial<LegacyV1SessionSource>;
    if (parsed.version !== 1
      || typeof parsed.fingerprint !== 'string'
      || !(parsed.fingerprint === 'absent' || /^\d+:[0-9a-f]{16}$/.test(parsed.fingerprint))
      || !Array.isArray(parsed.derivedIds)
      || parsed.derivedIds.length > 10_000
      || parsed.derivedIds.some((id) => typeof id !== 'string' || !id || id.length > 120)
      || new Set(parsed.derivedIds).size !== parsed.derivedIds.length) {
      throw new Error('invalid legacy v1 session source');
    }
    return { source: parsed as LegacyV1SessionSource, corrupt: false };
  } catch {
    return { source: undefined, corrupt: true };
  }
}

function readLegacyV1SessionSource() {
  return parseLegacyV1SessionSource(window.sessionStorage.getItem(SESSION_LEGACY_V1_SOURCE_KEY));
}

function writeLegacyV1SessionSource(fingerprint: string, derivedIds: string[]) {
  const source: LegacyV1SessionSource = {
    version: 1,
    fingerprint,
    derivedIds: [...new Set(derivedIds)].sort(),
  };
  window.sessionStorage.setItem(SESSION_LEGACY_V1_SOURCE_KEY, JSON.stringify(source));
}

function reconcileLegacyV1SessionSource(currentRaw: string | null) {
  const currentFingerprint = legacyRawFingerprint(currentRaw);
  const parsedSource = readLegacyV1SessionSource();
  if (parsedSource.corrupt) {
    throw new Error('旧版 v1 凭据来源标记已损坏；为避免继续使用来源不明的会话密钥，当前读取已锁定。');
  }
  if (!parsedSource.source || parsedSource.source.fingerprint === currentFingerprint) return undefined;

  const before = snapshot(window.sessionStorage, SESSION_KEYS);
  try {
    const currentProfiles = parseJson(SESSION_PROFILES_KEY, window.sessionStorage);
    const currentSecrets = parseJson(SESSION_SECRETS_KEY, window.sessionStorage);
    const currentAuthorizations = parseJson(SESSION_BLOCKED_AUTHORIZATIONS_KEY, window.sessionStorage);
    if (currentProfiles.corrupt || currentSecrets.corrupt || currentAuthorizations.corrupt
      || !Array.isArray(currentProfiles.value) || !Array.isArray(currentSecrets.value)
      || !Array.isArray(currentAuthorizations.value)) {
      throw new Error('invalid current session credentials');
    }
    const current = validCredentials(merge(currentProfiles.value, currentSecrets.value), 'session');
    const authorizations = blockedSessionAuthorizations(currentAuthorizations.value);
    if (current.length !== currentProfiles.value.length
      || current.length !== currentSecrets.value.length
      || authorizations.size !== currentAuthorizations.value.length) {
      throw new Error('incomplete current session credentials');
    }
    const derivedIds = new Set(parsedSource.source.derivedIds);
    const retained = current.filter((credential) => !derivedIds.has(credential.id));
    const retainedIds = new Set(retained.map((credential) => credential.id));
    const retainedAuthorizations = [...authorizations]
      .filter(([id]) => retainedIds.has(id))
      .map(([id, authorization]) => ({ id, ...authorization }));
    const currentSelection = window.sessionStorage.getItem(SELECTION_KEY) || '';
    // Only a withdrawn legacy entry loses the selection; a remembered choice
    // (validated against the vault on load) is kept.
    const selectedId = currentSelection && !derivedIds.has(currentSelection)
      ? currentSelection
      : retained[0]?.id || '';
    window.sessionStorage.setItem(SESSION_PROFILES_KEY, JSON.stringify(profiles(retained)));
    window.sessionStorage.setItem(SESSION_SECRETS_KEY, JSON.stringify(secrets(retained)));
    window.sessionStorage.setItem(SESSION_BLOCKED_AUTHORIZATIONS_KEY, JSON.stringify(retainedAuthorizations));
    window.sessionStorage.setItem(SELECTION_KEY, selectedId);
    writeLegacyV1SessionSource(currentFingerprint, []);
  } catch (error) {
    restore(window.sessionStorage, before);
    throw new Error('旧版 v1 凭据来源发生变化，但当前会话无法安全隔离；本次读取已停止。', { cause: error });
  }
  return parsedSource.source.derivedIds.length > 0
    ? '检测到旧版 v1 配置已更新或删除；仅其迁入的会话密钥已失效，其他当前会话配置已保留。'
    : '检测到旧版 v1 配置来源发生变化；当前会话中没有需要撤销的旧版派生密钥。';
}

function backfillLegacyV1SessionSource(currentRaw: string | null) {
  const parsedSource = readLegacyV1SessionSource();
  if (parsedSource.corrupt || parsedSource.source) return;
  const currentProfiles = parseJson(SESSION_PROFILES_KEY, window.sessionStorage);
  const currentSecrets = parseJson(SESSION_SECRETS_KEY, window.sessionStorage);
  if (currentProfiles.corrupt || currentSecrets.corrupt
    || !Array.isArray(currentProfiles.value) || !Array.isArray(currentSecrets.value)) {
    return;
  }
  const current = validCredentials(merge(currentProfiles.value, currentSecrets.value), 'session');
  if (current.length !== currentProfiles.value.length || current.length !== currentSecrets.value.length) {
    throw new Error('当前会话缺少可验证的 v1 来源标记；为避免继续使用来源不明的密钥，本次读取已锁定。');
  }
  if (current.length === 0) return;
  if (!currentRaw) {
    throw new Error('检测到升级前遗留的会话密钥，但旧版 v1 来源已不存在；为避免恢复已删除的密钥，当前读取已锁定。');
  }
  let migrated: ModelCredential[] = [];
  try {
    const parsed = JSON.parse(currentRaw) as unknown;
    migrated = validCredentials(parsed, 'session');
    if (!Array.isArray(parsed) || migrated.length !== parsed.length) throw new Error('invalid legacy credentials');
  } catch {
    throw new Error('升级前会话密钥与旧版 v1 来源无法安全核对；当前读取已锁定。');
  }
  const migratedById = new Map(migrated.map((credential) => [credential.id, JSON.stringify(credential)]));
  const exactlyMatchesSource = current.length === migrated.length
    && current.every((credential) => migratedById.get(credential.id) === JSON.stringify(credential));
  if (!exactlyMatchesSource) {
    throw new Error('升级前会话密钥与当前 v1 来源不一致；无法证明旧密钥仍有效，当前读取已锁定。');
  }
  writeLegacyV1SessionSource(legacyRawFingerprint(currentRaw), migrated.map((credential) => credential.id));
}

function obsoleteLocalKeys() {
  const keys = [...OBSOLETE_LOCAL_KEYS];
  try {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key?.startsWith(OBSOLETE_TOMBSTONE_PREFIX)) keys.push(key);
    }
  } catch {
    // Tombstones carry no secrets; the fixed secret-bearing keys are still removed.
  }
  return keys;
}

function hasObsoleteSecretPayload() {
  return OBSOLETE_SECRET_KEYS.some((key) => {
    const raw = window.localStorage.getItem(key);
    return raw !== null && raw !== '[]';
  });
}

function removeObsoleteLocalKeys() {
  for (const key of obsoleteLocalKeys()) {
    try { window.localStorage.removeItem(key); }
    catch { /* verify the secret-bearing keys below */ }
  }
  try {
    return OBSOLETE_SECRET_KEYS.every((key) => window.localStorage.getItem(key) === null);
  } catch {
    return false;
  }
}

function removeV1LocalKeys(expected?: { vault: string | null; selection: string | null }) {
  if (expected && window.localStorage.getItem(LEGACY_VAULT_KEY) !== expected.vault) {
    throw new CredentialVaultConflictError();
  }
  if (expected) {
    // Keep the secret-bearing payload intact until the non-secret selection has
    // been removed and the source snapshot has been checked once more.
    try { window.localStorage.removeItem(LEGACY_SELECTION_KEY); }
    catch { /* selection is non-secret and can be cleaned up later */ }
    if (window.localStorage.getItem(LEGACY_VAULT_KEY) !== expected.vault) throw new CredentialVaultConflictError();
    window.localStorage.removeItem(LEGACY_VAULT_KEY);
  } else {
    // Explicit clear prioritizes removing the secret even if selection cleanup fails.
    window.localStorage.removeItem(LEGACY_VAULT_KEY);
    window.localStorage.removeItem(LEGACY_SELECTION_KEY);
  }
  if (window.localStorage.getItem(LEGACY_VAULT_KEY) !== null
    || (!expected && window.localStorage.getItem(LEGACY_SELECTION_KEY) !== null)) {
    throw new CredentialVaultConflictError();
  }
}

function applyPersistentClearRevision(vault: PersistentVault) {
  const rawMarker = window.sessionStorage.getItem(SESSION_CLEAR_REVISION_KEY);
  const rawSeen = Number(rawMarker || 0);
  const markerValid = Number.isSafeInteger(rawSeen) && rawSeen >= 0 && rawSeen <= vault.revision;
  const markerCorrupt = rawMarker !== null && !markerValid;
  const seen = markerValid ? rawSeen : 0;
  if (!markerCorrupt && vault.clearRevision <= seen) return true;
  let removed = true;
  for (const key of SESSION_KEYS) {
    try { window.sessionStorage.removeItem(key); }
    catch { removed = false; }
  }
  if (!removed) return false;
  try { window.sessionStorage.setItem(SESSION_CLEAR_REVISION_KEY, String(vault.clearRevision)); }
  catch { /* repeating the removals on the next load is safe */ }
  return true;
}

async function repairCorruptPersistent(): Promise<string[]> {
  const db = await database();
  let changedRevision: number | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const request = store.get(ACTIVE_KEY);
      request.onsuccess = () => {
        const candidate = request.result && typeof request.result === 'object'
          ? request.result as Partial<PersistentVault>
          : null;
        const isCurrentEnvelope = candidate?.kind === VAULT_KIND
          && Number.isSafeInteger(candidate.revision)
          && Number(candidate.revision) >= 0
          && Array.isArray(candidate.credentials);
        // An unreadable envelope stays isolated until an explicit clear or a
        // save from revision 0 replaces it.
        if (!isCurrentEnvelope) return;
        const existing = decodePersistent(request.result);
        if (!existing.corrupt) return;
        const revision = existing.vault.revision + 1;
        store.put({ ...existing.vault, revision } satisfies PersistentVault, ACTIVE_KEY);
        changedRevision = revision;
      };
      request.onerror = () => reject(request.error || new Error('无法检查长期凭据存储。'));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('长期凭据规范化失败。'));
      tx.onabort = () => reject(tx.error || new Error('长期凭据规范化事务已取消。'));
    });
  } finally {
    db.close();
  }
  if (changedRevision === null) return [];
  broadcastRevision(changedRevision);
  return ['长期凭据存储中的无效字段已被隔离并安全规范化。'];
}

function migrateV1ToSession(vault: PersistentVault, operationGeneration: number, attempt = 0): string | undefined {
  assertOperationCurrent(operationGeneration);
  const localBefore = snapshot(window.localStorage, [LEGACY_VAULT_KEY, LEGACY_SELECTION_KEY]);
  const raw = localBefore.get(LEGACY_VAULT_KEY) ?? null;
  const sourceNotice = reconcileLegacyV1SessionSource(raw);
  backfillLegacyV1SessionSource(raw);
  if (!raw) return sourceNotice;
  const sourceFingerprint = legacyRawFingerprint(raw);
  const before = snapshot(window.sessionStorage, SESSION_KEYS);
  let barrierNotice: string | undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) throw new Error('invalid legacy vault');
    const migrated = validCredentials(parsed, 'session');
    if (migrated.length !== parsed.length) throw new Error('invalid legacy credentials');
    const currentProfiles = parseJson(SESSION_PROFILES_KEY, window.sessionStorage);
    const currentSecrets = parseJson(SESSION_SECRETS_KEY, window.sessionStorage);
    const currentAuthorizations = parseJson(SESSION_BLOCKED_AUTHORIZATIONS_KEY, window.sessionStorage);
    if (currentProfiles.corrupt || currentSecrets.corrupt
      || currentAuthorizations.corrupt
      || !Array.isArray(currentProfiles.value) || !Array.isArray(currentSecrets.value)
      || !Array.isArray(currentAuthorizations.value)) {
      throw new Error('invalid current session credentials');
    }
    const current = validCredentials(merge(currentProfiles.value, currentSecrets.value), 'session');
    if (current.length !== currentProfiles.value.length || current.length !== currentSecrets.value.length) {
      throw new Error('incomplete current session credentials');
    }
    const authorizations = blockedSessionAuthorizations(currentAuthorizations.value);
    if (authorizations.size !== currentAuthorizations.value.length) throw new Error('invalid current session authorizations');
    const authorizedCurrent = authorizedSessionCredentials(vault, current, authorizations);
    const authoritativeIds = new Set([
      ...authorizedCurrent.map((credential) => credential.id),
      ...vault.credentials.map((credential) => credential.id),
    ]);
    const candidates = migrated.filter((credential) => !authoritativeIds.has(credential.id));
    // Barriers are per ID: a deleted or replaced legacy entry stays withheld,
    // but it must not take the user's other legacy configurations with it.
    const acceptedById = new Map(authorizedSessionCredentials(vault, candidates, authorizations)
      .map((credential) => [credential.id, JSON.stringify(credential)]));
    const legacyAdditions = candidates.filter((credential) => acceptedById.get(credential.id) === JSON.stringify(credential));
    const blockedCount = candidates.length - legacyAdditions.length;
    barrierNotice = blockedCount
      ? `${blockedCount} 个旧版模型配置与新版删除屏障冲突（已在新版中删除或替换）；为避免恢复已删除的密钥，它们未被重新载入，其余配置不受影响。`
      : undefined;
    if (blockedCount && !legacyAdditions.length) return [sourceNotice, barrierNotice].filter(Boolean).join(' ');
    const combined = [...authorizedCurrent, ...legacyAdditions];
    const currentSelection = window.sessionStorage.getItem(SELECTION_KEY) || '';
    const legacySelection = window.localStorage.getItem(LEGACY_SELECTION_KEY) || '';
    // A remembered selection lives in the vault, not in `combined`; keep it
    // instead of reverting the tab to a legacy credential on every load.
    const currentSelectionValid = combined.some((credential) => credential.id === currentSelection)
      || vault.credentials.some((credential) => credential.id === currentSelection);
    const vaultSelectionValid = vault.credentials.some((credential) => credential.id === vault.selectedId);
    const selectedId = currentSelectionValid
      ? currentSelection
      : vaultSelectionValid
        ? ''
        : combined.some((credential) => credential.id === legacySelection) ? legacySelection : combined[0]?.id || '';
    const priorSource = readLegacyV1SessionSource();
    if (priorSource.corrupt) throw new Error('invalid legacy v1 session source');
    const migratedById = new Map(migrated.map((credential) => [credential.id, JSON.stringify(credential)]));
    const inferredPreviouslyDerivedIds = authorizedCurrent
      .filter((credential) => migratedById.get(credential.id) === JSON.stringify(credential))
      .map((credential) => credential.id);
    const derivedIds = priorSource.source?.fingerprint === sourceFingerprint
      ? [...new Set([...priorSource.source.derivedIds, ...legacyAdditions.map((credential) => credential.id)])]
      : [...new Set([...inferredPreviouslyDerivedIds, ...legacyAdditions.map((credential) => credential.id)])];
    window.sessionStorage.setItem(SESSION_PROFILES_KEY, JSON.stringify(profiles(combined)));
    window.sessionStorage.setItem(SESSION_SECRETS_KEY, JSON.stringify(secrets(combined)));
    window.sessionStorage.setItem(SELECTION_KEY, selectedId);
    writeLegacyV1SessionSource(sourceFingerprint, derivedIds);
    assertOperationCurrent(operationGeneration);
  } catch {
    restore(window.sessionStorage, before);
    return '旧版模型配置暂时无法迁移，原始副本仍保留；请释放浏览器存储空间后重试或手动重置。';
  }
  let currentRaw: string | null;
  try {
    currentRaw = window.localStorage.getItem(LEGACY_VAULT_KEY);
    assertOperationCurrent(operationGeneration);
  } catch {
    restore(window.sessionStorage, before);
    throw new Error('旧版模型配置迁移后无法核对源数据；为避免使用不确定的密钥，本次读取已停止。');
  }
  if (currentRaw !== raw) {
    if (attempt >= 4) {
      reconcileLegacyV1SessionSource(currentRaw);
      throw new Error('旧版 v1 凭据来源持续变化；为避免继续使用旧密钥，本次读取已停止。');
    }
    const followUpNotice = migrateV1ToSession(vault, operationGeneration, attempt + 1);
    return [sourceNotice, currentRaw === null
      ? '迁移期间检测到另一个标签页清除了旧版密钥；清除操作已优先，旧密钥未被恢复。'
      : '迁移期间检测到另一个标签页更新了旧版模型配置；旧快照已隔离并从新来源重新核对。', followUpNotice ?? barrierNotice]
      .filter(Boolean)
      .join(' ');
  }
  return [sourceNotice, '旧版长期密钥已迁移并复制到当前会话。由于 localStorage 不支持原子条件删除，原始副本暂时保留；关闭旧版标签页后可用“清除所有密钥”彻底清理。', barrierNotice]
    .filter(Boolean)
    .join(' ');
}

async function loadCredentialVaultInternal(operationGeneration: number): Promise<LoadedCredentialVault> {
  assertOperationCurrent(operationGeneration);
  const notices = await repairCorruptPersistent();
  try {
    if (hasObsoleteSecretPayload()) {
      notices.push('检测到未正式发布的 v2/v3 开发版长期密钥副本；该格式不会迁移。可在模型设置中使用“清除所有密钥”删除它。');
    }
  } catch { /* unreadable localStorage cannot expose an unmigrated copy */ }
  assertOperationCurrent(operationGeneration);
  const persistent = await readPersistent();
  assertOperationCurrent(operationGeneration);
  const sessionAvailable = applyPersistentClearRevision(persistent.vault);
  if (persistent.vault.clearRevision === 0 && sessionAvailable) {
    const v1Notice = migrateV1ToSession(persistent.vault, operationGeneration);
    if (v1Notice) notices.push(v1Notice);
  } else if (persistent.vault.clearRevision === 0) {
    notices.push('当前会话删除标记无法安全读取；旧版密钥原始副本已保留且未载入。');
  } else {
    try {
      if (window.localStorage.getItem(LEGACY_VAULT_KEY)) notices.push('检测到晚于新版清除标记出现的旧版密钥副本；该副本未载入也未自动删除，请关闭旧版标签页后再次执行“清除所有密钥”。');
    } catch { /* the persistent clear revision still blocks the legacy copy */ }
  }
  if (persistent.corrupt) notices.push('长期凭据存储已损坏并被隔离；可使用“清除所有密钥”重置。');

  const sessionProfiles = sessionAvailable ? parseJson(SESSION_PROFILES_KEY, window.sessionStorage) : { value: [], corrupt: false };
  const sessionSecrets = sessionAvailable ? parseJson(SESSION_SECRETS_KEY, window.sessionStorage) : { value: [], corrupt: false };
  const rawBlockedAuthorizations = sessionAvailable ? parseJson(SESSION_BLOCKED_AUTHORIZATIONS_KEY, window.sessionStorage) : { value: [], corrupt: false };
  const sessionBlockedAuthorizations = blockedSessionAuthorizations(rawBlockedAuthorizations.value);
  const sessionCredentials = validCredentials(merge(sessionProfiles.value, sessionSecrets.value), 'session');
  let sessionOnlyCredentials = authorizedSessionCredentials(persistent.vault, sessionCredentials, sessionBlockedAuthorizations);
  const filteredByAuthority = sessionOnlyCredentials.length !== sessionCredentials.length;
  const canonicalProfiles = profiles(sessionOnlyCredentials);
  const canonicalSecrets = secrets(sessionOnlyCredentials);
  const canonicalAuthorizations = sessionOnlyCredentials.flatMap((credential) => {
    const barrier = sessionBarrierToken(persistent.vault, credential.id);
    return barrier ? [{ id: credential.id, signature: blockedSessionSignature(credential), barrier }] : [];
  });
  const sessionStorageNeedsRepair = sessionAvailable && (
    sessionProfiles.corrupt
    || sessionSecrets.corrupt
    || rawBlockedAuthorizations.corrupt
    || JSON.stringify(sessionProfiles.value) !== JSON.stringify(canonicalProfiles)
    || JSON.stringify(sessionSecrets.value) !== JSON.stringify(canonicalSecrets)
    || JSON.stringify(rawBlockedAuthorizations.value) !== JSON.stringify(canonicalAuthorizations)
  );
  if (sessionStorageNeedsRepair) {
    try {
      window.sessionStorage.setItem(SESSION_PROFILES_KEY, JSON.stringify(canonicalProfiles));
      window.sessionStorage.setItem(SESSION_SECRETS_KEY, JSON.stringify(canonicalSecrets));
      window.sessionStorage.setItem(SESSION_BLOCKED_AUTHORIZATIONS_KEY, JSON.stringify(canonicalAuthorizations));
    } catch {
      // A partial rewrite could leave an invisible plaintext secret behind.
      // Fail closed and remove the whole session vault instead of restoring
      // malformed or unauthorized data.
      sessionOnlyCredentials = [];
      for (const key of SESSION_KEYS) {
        try { window.sessionStorage.removeItem(key); }
        catch { /* storage remains unreadable; no session credential is returned */ }
      }
      notices.push('会话模型配置需要安全清理，但浏览器拒绝写入；当前会话凭据已停用，请使用“清除所有密钥”重置。');
    }
    if (sessionOnlyCredentials.length || canonicalProfiles.length === 0) {
      notices.push(filteredByAuthority
        ? '另一标签页已更新或删除同一模型配置；当前页已采用 revision 化的权威记录，未恢复旧会话密钥。'
        : '检测到不可见、重复或无效的会话凭据数据；已只保留规范化后的可见配置并清理孤立密钥。');
    }
  }
  const effectiveVault = persistent.vault;
  assertOperationCurrent(operationGeneration);
  const credentials = [...sessionOnlyCredentials, ...effectiveVault.credentials];
  if (sessionOnlyCredentials.length > MAX_MODEL_CREDENTIALS_PER_PERSISTENCE
    || effectiveVault.credentials.length > MAX_MODEL_CREDENTIALS_PER_PERSISTENCE
    || credentials.length > MAX_MODEL_CREDENTIALS) {
    notices.push(`检测到旧版本保存的超限模型配置；全部记录已保留。请先删除至总计 ${MAX_MODEL_CREDENTIALS} 个以内，且会话与长期配置各不超过 ${MAX_MODEL_CREDENTIALS_PER_PERSISTENCE} 个，再继续编辑或新增。`);
  }
  const sessionSelection = window.sessionStorage.getItem(SELECTION_KEY) || '';
  const selectedId = credentials.some((credential) => credential.id === sessionSelection)
    ? sessionSelection
    : credentials.some((credential) => credential.id === effectiveVault.selectedId) ? effectiveVault.selectedId : credentials[0]?.id || '';
  assertOperationCurrent(operationGeneration);
  // Pin the model this tab adopted. Otherwise a tab whose selector was never
  // touched keeps following vault.selectedId, which another tab's save moves.
  if (selectedId && selectedId !== sessionSelection) {
    try { window.sessionStorage.setItem(SELECTION_KEY, selectedId); }
    catch { /* the tab keeps following the vault default */ }
  }
  return { credentials, selectedId, revision: effectiveVault.revision, notice: notices.join(' ') || undefined };
}

async function readCredentialAuthorityForCapacity() {
  const persistent = await readPersistent();
  const sessionAvailable = applyPersistentClearRevision(persistent.vault);
  const sessionProfiles = sessionAvailable ? parseJson(SESSION_PROFILES_KEY, window.sessionStorage).value : [];
  const sessionSecrets = sessionAvailable ? parseJson(SESSION_SECRETS_KEY, window.sessionStorage).value : [];
  const authorizationValues = sessionAvailable ? parseJson(SESSION_BLOCKED_AUTHORIZATIONS_KEY, window.sessionStorage).value : [];
  const sessionCredentials = validCredentials(merge(sessionProfiles, sessionSecrets), 'session');
  const authorized = authorizedSessionCredentials(
    persistent.vault,
    sessionCredentials,
    blockedSessionAuthorizations(authorizationValues),
  );
  return { credentials: [...authorized, ...persistent.vault.credentials], revision: persistent.vault.revision };
}

async function saveCredentialVaultInternal(
  credentials: ModelCredential[],
  selectedId: string,
  expectedRevision: number | undefined,
  operationGeneration: number,
): Promise<CredentialVaultVersion> {
  assertOperationCurrent(operationGeneration);
  const inputCapacity = credentialCapacity(credentials);
  const authority = await readCredentialAuthorityForCapacity();
  assertOperationCurrent(operationGeneration);
  const authorityCapacity = credentialCapacity(authority.credentials);
  let recoveryAuthorityRevision: number | undefined;
  if (authorityCapacity.excess > 0 || inputCapacity.excess > 0) {
    recoveryAuthorityRevision = authority.revision;
    if (expectedRevision !== undefined && expectedRevision !== authority.revision) throw new CredentialVaultConflictError();
    if (!isSafeOverCapacityWrite(authority.credentials, credentials)) throw new CredentialVaultCapacityError();
  }
  const credentialIds = credentials.map((credential) => typeof credential.id === 'string' ? credential.id.trim() : '');
  if (new Set(credentialIds).size !== credentials.length) throw new Error('模型配置包含重复 ID，已拒绝保存。');
  const remembered = validCredentials(credentials.filter((credential) => credential.secretPersistence === 'remembered'), 'remembered');
  const session = validCredentials(credentials.filter((credential) => credential.secretPersistence !== 'remembered'), 'session');
  if (remembered.length + session.length !== credentials.length) throw new Error('模型配置包含无效或重复字段，已拒绝保存。');
  const sessionBefore = snapshot(window.sessionStorage, SESSION_SNAPSHOT_KEYS);
  const sessionV1SourceBefore = parseLegacyV1SessionSource(sessionBefore.get(SESSION_LEGACY_V1_SOURCE_KEY) ?? null);
  const canRestoreSessionAfterV1Change = !sessionV1SourceBefore.corrupt && Boolean(sessionV1SourceBefore.source);
  let discardSessionOnFailure = false;
  let legacyV1Snapshot: ReturnType<typeof readLegacyV1Snapshot> | undefined;
  try {
    const persistentBefore = await readPersistent();
    assertOperationCurrent(operationGeneration);
    if (recoveryAuthorityRevision !== undefined && persistentBefore.vault.revision !== recoveryAuthorityRevision) {
      throw new CredentialVaultConflictError();
    }
    if (expectedRevision !== undefined && persistentBefore.vault.revision !== expectedRevision) throw new CredentialVaultConflictError();
    legacyV1Snapshot = readLegacyV1Snapshot();
    const legacyV1SessionSource = readLegacyV1SessionSource();
    if (legacyV1SessionSource.corrupt
      || (legacyV1SessionSource.source
        && legacyV1SessionSource.source.fingerprint !== legacyRawFingerprint(legacyV1Snapshot.vault))) {
      throw new CredentialVaultConflictError();
    }
    let retainedLegacyV1DerivedIds: string[] = [];
    if (legacyV1SessionSource.source && legacyV1Snapshot.vault) {
      try {
        const parsedLegacyV1 = JSON.parse(legacyV1Snapshot.vault) as unknown;
        const legacyV1Credentials = validCredentials(parsedLegacyV1, 'session');
        if (Array.isArray(parsedLegacyV1) && legacyV1Credentials.length === parsedLegacyV1.length) {
          const inputById = new Map(session.map((credential) => [credential.id, JSON.stringify(credential)]));
          const legacyById = new Map(legacyV1Credentials.map((credential) => [credential.id, JSON.stringify(credential)]));
          retainedLegacyV1DerivedIds = legacyV1SessionSource.source.derivedIds
            .filter((id) => inputById.get(id) === legacyById.get(id));
        }
      } catch {
        // A malformed source cannot retain authority over explicitly saved data.
      }
    }
    const rememberedIds = new Set(remembered.map((credential) => credential.id));
    const nextRevision = persistentBefore.vault.revision + 1;
    const nextSessionBarriers = new Map(persistentBefore.vault.sessionBarriers
      .map((barrier) => [barrier.id, barrier.token]));
    const authorityById = new Map(authority.credentials.map((credential) => [credential.id, credential]));
    const nextCredentialIds = new Set(credentials.map((credential) => credential.id));
    for (const previous of authority.credentials) {
      if (!nextCredentialIds.has(previous.id)) nextSessionBarriers.set(previous.id, `revision:${nextRevision}`);
    }
    for (const id of rememberedIds) nextSessionBarriers.delete(id);
    for (const credential of session) {
      const replacedRemembered = persistentBefore.vault.credentials.some((previous) => previous.id === credential.id);
      const previous = authorityById.get(credential.id);
      const contentChanged = Boolean(previous) && JSON.stringify(previous) !== JSON.stringify(credential);
      const readdedBehindBarrier = !previous && nextSessionBarriers.has(credential.id);
      if (replacedRemembered || contentChanged || readdedBehindBarrier) {
        nextSessionBarriers.set(credential.id, `session:${nextRevision}`);
      }
    }
    const nextBarrierState = {
      sessionBarriers: [...nextSessionBarriers]
        .map(([id, token]) => ({ id, token }))
        .sort((left, right) => left.id.localeCompare(right.id)),
      sessionBarrierAll: persistentBefore.vault.sessionBarrierAll,
    };
    const blockedAuthorizations = session.flatMap((credential) => {
      const barrier = sessionBarrierToken(nextBarrierState, credential.id);
      return barrier ? [{ id: credential.id, signature: blockedSessionSignature(credential), barrier }] : [];
    });
    window.sessionStorage.setItem(SESSION_CLEAR_REVISION_KEY, String(persistentBefore.vault.clearRevision));
    window.sessionStorage.setItem(SESSION_PROFILES_KEY, JSON.stringify(profiles(session)));
    window.sessionStorage.setItem(SESSION_SECRETS_KEY, JSON.stringify(secrets(session)));
    window.sessionStorage.setItem(SESSION_BLOCKED_AUTHORIZATIONS_KEY, JSON.stringify(blockedAuthorizations));
    // Selection is per tab, remembered or not: another tab's choice must never
    // switch this tab's model.
    window.sessionStorage.setItem(SELECTION_KEY, [...session, ...remembered].some((credential) => credential.id === selectedId) ? selectedId : '');
    writeLegacyV1SessionSource(legacyRawFingerprint(legacyV1Snapshot.vault), retainedLegacyV1DerivedIds);
    const bridgedV1Snapshot = readLegacyV1Snapshot();
    assertOperationCurrent(operationGeneration);
    if (!sameLegacyV1Snapshot(legacyV1Snapshot, bridgedV1Snapshot)) {
      discardSessionOnFailure = legacyV1Snapshot.vault !== bridgedV1Snapshot.vault && !canRestoreSessionAfterV1Change;
      throw new CredentialVaultConflictError();
    }
    const result = await commitPersistent(
      remembered,
      selectedId,
      expectedRevision ?? persistentBefore.vault.revision,
      false,
      false,
      nextBarrierState,
    );
    let afterV1Commit: ReturnType<typeof readLegacyV1Snapshot> | undefined;
    try { afterV1Commit = readLegacyV1Snapshot(); }
    catch { /* compensate below */ }
    const operationInvalidated = operationGeneration !== operationInvalidationGeneration;
    const v1Conflict = !afterV1Commit || !sameLegacyV1Snapshot(legacyV1Snapshot, afterV1Commit);
    if (operationInvalidated || v1Conflict) {
      discardSessionOnFailure = sessionInvalidationGeneration > operationGeneration
        || !afterV1Commit
        || (legacyV1Snapshot.vault !== afterV1Commit.vault && !canRestoreSessionAfterV1Change);
      try {
        if (result.changed) {
          const compensation = await rollbackPersistentState(persistentBefore.vault, result.revision);
          if (compensation.changed) broadcastRevision(compensation.revision);
        }
      } catch {
        // A newer v4 transaction won the CAS; its state remains authoritative.
      }
      throw new CredentialVaultConflictError();
    }
    if (result.changed) broadcastRevision(result.revision);
    return { revision: result.revision };
  } catch (error) {
    // Legacy sources are non-destructive migration inputs; restore only this
    // operation's session snapshot and let the next load reconcile any change.
    if (discardSessionOnFailure || sessionInvalidationGeneration > operationGeneration) {
      for (const key of SESSION_KEYS) {
        try { window.sessionStorage.removeItem(key); }
        catch { /* the caller remains fail-closed */ }
      }
    } else {
      restore(window.sessionStorage, sessionBefore);
    }
    try { applyPersistentClearRevision((await readPersistent()).vault); }
    catch { /* preserve the original save error */ }
    throw error;
  }
}

async function clearCredentialVaultInternal(expectedRevision?: number): Promise<CredentialVaultVersion> {
  const sessionBefore = snapshot(window.sessionStorage, SESSION_SNAPSHOT_KEYS);
  try {
    for (const key of SESSION_KEYS) window.sessionStorage.removeItem(key);
    const result = await commitPersistent([], '', expectedRevision, true, true);
    try { window.sessionStorage.setItem(SESSION_CLEAR_REVISION_KEY, String(result.clearRevision)); }
    catch { /* the secrets are already removed */ }
    const obsoleteCleared = removeObsoleteLocalKeys();
    let v1Cleared = true;
    try { removeV1LocalKeys(); }
    catch { v1Cleared = false; }
    try {
      v1Cleared = v1Cleared
        && window.localStorage.getItem(LEGACY_VAULT_KEY) === null
        && window.localStorage.getItem(LEGACY_SELECTION_KEY) === null;
    } catch {
      v1Cleared = false;
    }
    broadcastRevision(result.revision, true);
    if (!obsoleteCleared || !v1Cleared) {
      throw new CredentialVaultPartialClearError(result.revision);
    }
    return { revision: result.revision };
  } catch (error) {
    restore(window.sessionStorage, sessionBefore);
    try { applyPersistentClearRevision((await readPersistent()).vault); }
    catch { /* preserve the original clear error */ }
    throw error;
  }
}

export function loadCredentialVault(): Promise<LoadedCredentialVault> {
  const operationGeneration = operationInvalidationGeneration;
  return serializeOperation(() => loadCredentialVaultInternal(operationGeneration));
}

export function saveCredentialVault(credentials: ModelCredential[], selectedId: string, expectedRevision?: number): Promise<CredentialVaultVersion> {
  const operationGeneration = operationInvalidationGeneration;
  return serializeOperation(() => saveCredentialVaultInternal(credentials, selectedId, expectedRevision, operationGeneration));
}

export function clearCredentialVault(expectedRevision?: number): Promise<CredentialVaultVersion> {
  return serializeOperation(() => clearCredentialVaultInternal(expectedRevision));
}

export function purgeSessionCredentialVault() {
  for (const key of SESSION_KEYS) {
    try { window.sessionStorage.removeItem(key); }
    catch { /* in-memory callers must still fail closed */ }
  }
}

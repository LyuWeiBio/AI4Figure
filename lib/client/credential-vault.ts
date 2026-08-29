import type { CredentialProfile, CredentialSecret, ModelCredential } from '../types';
import { resolveProviderEndpoint } from '../provider-config';
import { MAX_MODEL_CREDENTIALS, MAX_MODEL_CREDENTIALS_PER_PERSISTENCE } from '../credential-limits';

const SESSION_PROFILES_KEY = 'ai4figure-credential-profiles-v2';
const SESSION_SECRETS_KEY = 'ai4figure-credential-secrets-v2';
export const CREDENTIAL_VAULT_LEGACY_SELECTION_KEY = 'ai4figure-selected-model-v2';
const SELECTION_KEY = CREDENTIAL_VAULT_LEGACY_SELECTION_KEY;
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

export const CREDENTIAL_VAULT_LEGACY_V2_PROFILE_KEY = 'ai4figure-remembered-profiles-v2';
export const CREDENTIAL_VAULT_LEGACY_V2_SECRET_KEY = 'ai4figure-remembered-secrets-v2';
const LOCAL_PROFILES_KEY = CREDENTIAL_VAULT_LEGACY_V2_PROFILE_KEY;
const LOCAL_SECRETS_KEY = CREDENTIAL_VAULT_LEGACY_V2_SECRET_KEY;
export const CREDENTIAL_VAULT_LEGACY_V3_KEY = 'ai4figure-remembered-vault-v3';
const LOCAL_VAULT_KEY = CREDENTIAL_VAULT_LEGACY_V3_KEY;
export const CREDENTIAL_VAULT_LEGACY_CLEAR_KEY = 'ai4figure-credential-clear-fence-v3';
const CLEAR_FENCE_KEY = CREDENTIAL_VAULT_LEGACY_CLEAR_KEY;
export const CREDENTIAL_VAULT_LEGACY_TOMBSTONE_PREFIX = 'ai4figure-credential-tombstone-v3:';
const TOMBSTONE_PREFIX = CREDENTIAL_VAULT_LEGACY_TOMBSTONE_PREFIX;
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
  legacyClearFence?: string;
  legacyTombstones?: Array<{ id: string; value: string }>;
  legacyV2Bridge?: boolean;
  legacySourceFingerprints?: LegacySourceFingerprints;
};

type LegacySourceFingerprints = {
  v3: string;
  v2Profiles: string;
  v2Secrets: string;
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

export function isCredentialVaultLegacyV2EmptyValue(value: string | null) {
  if (value === null) return false;
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) && parsed.length === 0;
  } catch {
    return false;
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
      : Math.min(8_000, contextTokens - 16_001);
    const effort = credential.reasoningEffort;
    const reasoningEffort: ModelCredential['reasoningEffort'] = effort === 'minimal' || effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh' || effort === 'max' ? effort : 'default';
    const now = new Date().toISOString();
    const validDate = (date: unknown) => typeof date === 'string' && !Number.isNaN(Date.parse(date)) ? date : undefined;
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
      verifiedAt: endpoint ? validDate(credential.verifiedAt) : undefined,
      verifiedLatencyMs: endpoint && Number.isInteger(credential.verifiedLatencyMs) && Number(credential.verifiedLatencyMs) > 0 && Number(credential.verifiedLatencyMs) < 300_000 ? Number(credential.verifiedLatencyMs) : undefined,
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

function normalizeLegacyTombstoneMarkers(value: unknown) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 100) return undefined;
  const seen = new Set<string>();
  const markers: Array<{ id: string; value: string }> = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') return undefined;
    const candidate = entry as { id?: unknown; value?: unknown };
    const id = typeof candidate.id === 'string' ? candidate.id : '';
    const marker = typeof candidate.value === 'string' ? candidate.value : '';
    if (!id || id.length > 120 || !marker || marker.length > 4_096 || seen.has(id)) return undefined;
    seen.add(id);
    markers.push({ id, value: marker });
  }
  return markers;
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

function normalizeLegacySourceFingerprints(value: unknown): LegacySourceFingerprints | undefined | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<LegacySourceFingerprints>;
  const valid = (entry: unknown) => typeof entry === 'string' && /^(?:absent|[0-9]+:[0-9a-f]{16})$/.test(entry);
  if (!valid(candidate.v3) || !valid(candidate.v2Profiles) || !valid(candidate.v2Secrets)) return null;
  return { v3: candidate.v3!, v2Profiles: candidate.v2Profiles!, v2Secrets: candidate.v2Secrets! };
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
      const legacyClearFence = typeof candidate.legacyClearFence === 'string' ? candidate.legacyClearFence : undefined;
      const legacyTombstones = normalizeLegacyTombstoneMarkers(candidate.legacyTombstones);
      const legacyV2Bridge = typeof candidate.legacyV2Bridge === 'boolean' ? candidate.legacyV2Bridge : undefined;
      const legacySourceFingerprints = normalizeLegacySourceFingerprints(candidate.legacySourceFingerprints);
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
          legacyClearFence,
          legacyTombstones,
          legacyV2Bridge,
          legacySourceFingerprints: legacySourceFingerprints ?? undefined,
        },
        corrupt: clearRevision !== candidate.clearRevision
          || selectedId !== candidate.selectedId
          || (candidate.legacyClearFence !== undefined && legacyClearFence === undefined)
          || (candidate.legacyTombstones !== undefined && JSON.stringify(legacyTombstones) !== JSON.stringify(candidate.legacyTombstones))
          || (candidate.legacyV2Bridge !== undefined && legacyV2Bridge === undefined)
          || legacySourceFingerprints === null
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

function samePersistentState(
  current: PersistentVault,
  credentials: ModelCredential[],
  selectedId: string,
  sessionBarriers: Array<{ id: string; token: string }>,
  sessionBarrierAll?: string,
) {
  return current.selectedId === selectedId
    && JSON.stringify(current.credentials) === JSON.stringify(credentials)
    && JSON.stringify(current.sessionBarriers) === JSON.stringify(sessionBarriers)
    && current.sessionBarrierAll === sessionBarrierAll;
}

async function commitPersistent(
  credentials: ModelCredential[],
  selectedId: string,
  expectedRevision: number | undefined,
  forceRevision = false,
  markCleared = false,
  legacyClearFence?: string,
  legacyTombstones?: Array<{ id: string; value: string }>,
  legacyV2Bridge?: boolean,
  barrierState?: Pick<PersistentVault, 'sessionBarriers' | 'sessionBarrierAll'>,
  legacySourceFingerprints?: LegacySourceFingerprints,
) {
  const db = await database();
  try {
    return await new Promise<{ revision: number; clearRevision: number; changed: boolean }>((resolve, reject) => {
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
        const normalizedSelection = credentials.some((credential) => credential.id === selectedId) ? selectedId : credentials[0]?.id || '';
        const nextLegacyClearFence = legacyClearFence ?? decoded.vault.legacyClearFence;
        const nextLegacyTombstones = legacyTombstones ?? decoded.vault.legacyTombstones;
        const nextLegacyV2Bridge = legacyV2Bridge ?? decoded.vault.legacyV2Bridge;
        const nextLegacySourceFingerprints = legacySourceFingerprints ?? decoded.vault.legacySourceFingerprints;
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
        const metadataChanged = nextLegacyClearFence !== decoded.vault.legacyClearFence
          || JSON.stringify(nextLegacyTombstones) !== JSON.stringify(decoded.vault.legacyTombstones)
          || nextLegacyV2Bridge !== decoded.vault.legacyV2Bridge
          || JSON.stringify(nextLegacySourceFingerprints) !== JSON.stringify(decoded.vault.legacySourceFingerprints)
          || JSON.stringify(nextSessionBarriers) !== JSON.stringify(decoded.vault.sessionBarriers)
          || nextSessionBarrierAll !== decoded.vault.sessionBarrierAll;
        if (!forceRevision && !metadataChanged && samePersistentState(decoded.vault, credentials, normalizedSelection, nextSessionBarriers, nextSessionBarrierAll)) {
          result = { revision: decoded.vault.revision, clearRevision: decoded.vault.clearRevision, changed: false };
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
          legacyClearFence: nextLegacyClearFence,
          legacyTombstones: nextLegacyTombstones,
          legacyV2Bridge: nextLegacyV2Bridge,
          legacySourceFingerprints: nextLegacySourceFingerprints,
        } satisfies PersistentVault, ACTIVE_KEY);
      };
      request.onerror = () => fail(request.error || new Error('无法读取当前凭据版本。'));
      tx.oncomplete = () => { if (!rejected) resolve(result); };
      tx.onerror = () => fail(tx.error || new Error('长期凭据保存失败。'));
      tx.onabort = () => fail(tx.error || new Error('长期凭据保存事务已取消。'));
    });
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
          legacyTombstones: previous.legacyTombstones?.map((marker) => ({ ...marker })),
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

function oldTombstoneBlocks(id: string, fence: string, revision: number) {
  const raw = window.localStorage.getItem(`${TOMBSTONE_PREFIX}${id}`);
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as { fence?: unknown; revision?: unknown };
    return parsed.fence === fence && Number.isSafeInteger(parsed.revision) && Number(parsed.revision) >= revision;
  } catch {
    return raw === fence;
  }
}

function readLegacyV3() {
  const raw = window.localStorage.getItem(LOCAL_VAULT_KEY);
  const currentFence = window.localStorage.getItem(CLEAR_FENCE_KEY) || 'initial';
  const cleared = currentFence !== 'initial';
  if (!raw) return { raw, present: false, credentials: [] as ModelCredential[], selectedId: '', revision: 0, corrupt: false, cleared, clearFence: currentFence };
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; revision?: unknown; clearFence?: unknown; credentials?: unknown; selectedId?: unknown };
    if (parsed.version !== 3 || !Number.isSafeInteger(parsed.revision) || Number(parsed.revision) < 0 || !Array.isArray(parsed.credentials)) throw new Error('invalid');
    const storedFence = typeof parsed.clearFence === 'string' ? parsed.clearFence : 'initial';
    const credentials = storedFence === currentFence
      ? validCredentials(parsed.credentials, 'remembered').filter((credential) => !oldTombstoneBlocks(credential.id, currentFence, Number(parsed.revision)))
      : [];
    return {
      raw,
      present: true,
      credentials,
      selectedId: typeof parsed.selectedId === 'string' && credentials.some((credential) => credential.id === parsed.selectedId) ? parsed.selectedId : credentials[0]?.id || '',
      revision: Number(parsed.revision),
      corrupt: credentials.length !== parsed.credentials.length,
      cleared,
      clearFence: currentFence,
    };
  } catch {
    return { raw, present: true, credentials: [] as ModelCredential[], selectedId: '', revision: 0, corrupt: true, cleared, clearFence: currentFence };
  }
}

function parseRawJson(raw: string | null) {
  if (raw === null) return { value: [] as unknown, corrupt: false };
  try { return { value: JSON.parse(raw) as unknown, corrupt: false }; }
  catch { return { value: [] as unknown, corrupt: true }; }
}

function readActiveLegacyTombstones(clearFence: string, minimumRevision: number, liveCredentialIds: Set<string>) {
  const markers: Array<{ id: string; value: string }> = [];
  try {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (!key?.startsWith(TOMBSTONE_PREFIX)) continue;
      const id = key.slice(TOMBSTONE_PREFIX.length);
      const raw = window.localStorage.getItem(key);
      if (!id || id.length > 120 || !raw || raw.length > 4_096) continue;
      let active = raw === clearFence;
      if (!active) {
        try {
          const parsed = JSON.parse(raw) as { fence?: unknown; revision?: unknown };
          active = parsed.fence === clearFence
            && Number.isSafeInteger(parsed.revision)
            && (!liveCredentialIds.has(id) || Number(parsed.revision) >= minimumRevision);
        } catch {
          active = false;
        }
      }
      if (active) {
        if (markers.length >= 100) {
          return { markers: [] as Array<{ id: string; value: string }>, available: false };
        }
        markers.push({ id, value: raw });
      }
    }
    return { markers: markers.sort((left, right) => left.id.localeCompare(right.id)), available: true };
  } catch {
    return { markers: [] as Array<{ id: string; value: string }>, available: false };
  }
}

function readLegacyMigrationSnapshot() {
  const legacyV3 = readLegacyV3();
  const rawProfiles = window.localStorage.getItem(LOCAL_PROFILES_KEY);
  const rawSecrets = window.localStorage.getItem(LOCAL_SECRETS_KEY);
  const localProfiles = parseRawJson(rawProfiles);
  const localSecrets = parseRawJson(rawSecrets);
  const tombstones = readActiveLegacyTombstones(
    legacyV3.clearFence,
    legacyV3.revision,
    new Set(legacyV3.credentials.map((credential) => credential.id)),
  );
  return {
    legacyV3,
    rawProfiles,
    rawSecrets,
    localProfiles,
    localSecrets,
    hasV2: rawProfiles !== null || rawSecrets !== null,
    v2SentinelIntact: isCredentialVaultLegacyV2EmptyValue(rawProfiles)
      && isCredentialVaultLegacyV2EmptyValue(rawSecrets),
    v2Credentials: validCredentials(merge(localProfiles.value, localSecrets.value), 'remembered'),
    tombstones: tombstones.markers,
    tombstonesAvailable: tombstones.available,
  };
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
    const selectedId = retained.some((credential) => credential.id === currentSelection)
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

function legacySourceFingerprints(snapshotValue: ReturnType<typeof readLegacyMigrationSnapshot>): LegacySourceFingerprints {
  return {
    v3: legacyRawFingerprint(snapshotValue.legacyV3.raw),
    v2Profiles: legacyRawFingerprint(snapshotValue.rawProfiles),
    v2Secrets: legacyRawFingerprint(snapshotValue.rawSecrets),
  };
}

function sameLegacySourceFingerprints(left: LegacySourceFingerprints, right: LegacySourceFingerprints) {
  return left.v3 === right.v3 && left.v2Profiles === right.v2Profiles && left.v2Secrets === right.v2Secrets;
}

function legacyMigrationDelta(
  vault: PersistentVault,
  snapshotValue: ReturnType<typeof readLegacyMigrationSnapshot>,
  forceLegacyClear = false,
) {
  const sourceFingerprints = legacySourceFingerprints(snapshotValue);
  const retainedLegacyPayload = snapshotValue.legacyV3.present
    || (snapshotValue.hasV2 && !snapshotValue.v2SentinelIntact);
  const storedFence = vault.legacyClearFence;
  const fenceChanged = storedFence !== undefined && storedFence !== snapshotValue.legacyV3.clearFence;
  const unseenLegacyClear = storedFence === undefined && snapshotValue.legacyV3.cleared;
  const mustClear = forceLegacyClear || fenceChanged || unseenLegacyClear;
  const previousTombstones = new Map(
    (storedFence === snapshotValue.legacyV3.clearFence ? vault.legacyTombstones : undefined)
      ?.map((entry) => [entry.id, entry.value]),
  );
  const newTombstoneIds = new Set(snapshotValue.tombstones
    .filter((entry) => previousTombstones.get(entry.id) !== entry.value)
    .map((entry) => entry.id));
  const ambiguousLegacyChange = !mustClear
    && (vault.legacySourceFingerprints
      ? !sameLegacySourceFingerprints(vault.legacySourceFingerprints, sourceFingerprints)
      : retainedLegacyPayload);
  return {
    ambiguousLegacyChange,
    mustClear,
    newTombstoneIds,
    previousTombstones,
    retainedLegacyPayload,
    sourceFingerprints,
    storedFence,
  };
}

function sameLegacySignals(
  left: ReturnType<typeof readLegacyMigrationSnapshot>,
  right: ReturnType<typeof readLegacyMigrationSnapshot>,
) {
  return left.legacyV3.raw === right.legacyV3.raw
    && left.legacyV3.clearFence === right.legacyV3.clearFence
    && left.rawProfiles === right.rawProfiles
    && left.rawSecrets === right.rawSecrets
    && left.tombstonesAvailable === right.tombstonesAvailable
    && JSON.stringify(left.tombstones) === JSON.stringify(right.tombstones);
}

function removePersistentLegacyKeys(expectedFence?: string) {
  for (const key of [LOCAL_VAULT_KEY, SELECTION_KEY]) {
    if (expectedFence !== undefined) {
      try {
        if ((window.localStorage.getItem(CLEAR_FENCE_KEY) || 'initial') !== expectedFence) return false;
      } catch {
        return false;
      }
    }
    try { window.localStorage.removeItem(key); }
    catch { /* verify the resulting state below */ }
  }
  try {
    if (expectedFence !== undefined && (window.localStorage.getItem(CLEAR_FENCE_KEY) || 'initial') !== expectedFence) return false;
    window.localStorage.setItem(LOCAL_PROFILES_KEY, '[]');
  } catch {
    // A prior tokenized empty sentinel may already satisfy the invariant.
  }
  try { window.localStorage.setItem(LOCAL_SECRETS_KEY, '[]'); }
  catch { /* verify the resulting state below */ }
  try {
    return window.localStorage.getItem(LOCAL_VAULT_KEY) === null
      && window.localStorage.getItem(SELECTION_KEY) === null
      && isCredentialVaultLegacyV2EmptyValue(window.localStorage.getItem(LOCAL_PROFILES_KEY))
      && isCredentialVaultLegacyV2EmptyValue(window.localStorage.getItem(LOCAL_SECRETS_KEY));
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

async function migrateRememberedStorage(attempt = 0, forceLegacyClear = false): Promise<string[]> {
  const notices: string[] = [];
  const db = await database();
  let changedRevision: number | null = null;
  let retainedLegacyPayload = false;
  let legacySourceConflict = false;
  const migrationState: { snapshot?: ReturnType<typeof readLegacyMigrationSnapshot> } = {};
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const request = store.get(ACTIVE_KEY);
      request.onsuccess = () => {
        let snapshot: ReturnType<typeof readLegacyMigrationSnapshot>;
        try {
          snapshot = readLegacyMigrationSnapshot();
        } catch (error) {
          reject(error);
          tx.abort();
          return;
        }
        migrationState.snapshot = snapshot;
        const { legacyV3, localProfiles, localSecrets, v2Credentials, hasV2, v2SentinelIntact, tombstones, tombstonesAvailable } = snapshot;
        const sourceFingerprints = legacySourceFingerprints(snapshot);
        retainedLegacyPayload = legacyV3.present || (hasV2 && !v2SentinelIntact);
        const hasLegacyClear = legacyV3.cleared;
        const mustForceClear = forceLegacyClear;
        if (!tombstonesAvailable) {
          const durable = decodePersistent(request.result);
          const sessionProfiles = parseJson(SESSION_PROFILES_KEY, window.sessionStorage);
          const sessionSecrets = parseJson(SESSION_SECRETS_KEY, window.sessionStorage);
          const sessionConfirmedEmpty = !sessionProfiles.corrupt
            && !sessionSecrets.corrupt
            && Array.isArray(sessionProfiles.value)
            && Array.isArray(sessionSecrets.value)
            && sessionProfiles.value.length === 0
            && sessionSecrets.value.length === 0;
          if (request.result !== undefined
            && !durable.corrupt
            && durable.vault.credentials.length === 0
            && durable.vault.clearRevision > 0
            && sessionConfirmedEmpty) return;
          reject(new Error('无法核对旧版删除标记；为避免暴露或销毁长期密钥，本次读取已停止。'));
          tx.abort();
          return;
        }
        if (request.result !== undefined) {
          const existing = decodePersistent(request.result);
          const candidate = request.result && typeof request.result === 'object'
            ? request.result as Partial<PersistentVault>
            : null;
          const isCurrentEnvelope = candidate?.kind === VAULT_KIND
            && Number.isSafeInteger(candidate.revision)
            && Number(candidate.revision) >= 0
            && Array.isArray(candidate.credentials);
          if (isCurrentEnvelope) {
            const delta = legacyMigrationDelta(existing.vault, snapshot, forceLegacyClear);
            const { ambiguousLegacyChange, mustClear, newTombstoneIds, previousTombstones, storedFence } = delta;
            retainedLegacyPayload = delta.retainedLegacyPayload;
            if (ambiguousLegacyChange && newTombstoneIds.size === 0) {
              reject(new Error('旧版标签页修改了长期密钥副本，但没有可原子核对的删除信号。为避免恢复或覆盖密钥，新旧副本均已保留，当前读取已锁定；请关闭旧标签页后执行“清除所有密钥”并重新添加。'));
              tx.abort();
              return;
            }
            if (ambiguousLegacyChange) legacySourceConflict = true;
            const nextTombstoneMarkers = new Map(storedFence === legacyV3.clearFence ? previousTombstones : []);
            for (const entry of tombstones) nextTombstoneMarkers.set(entry.id, entry.value);
            const nextCredentials = mustClear
              ? []
              : existing.vault.credentials.filter((credential) => !newTombstoneIds.has(credential.id));
            const nextRevision = Math.max(existing.vault.revision + 1, legacyV3.revision);
            const nextSessionBarriers = new Map((mustClear ? [] : existing.vault.sessionBarriers)
              .map((barrier) => [barrier.id, barrier.token]));
            if (!mustClear) {
              for (const id of newTombstoneIds) nextSessionBarriers.set(id, `revision:${nextRevision}`);
            }
            const nextSelection = nextCredentials.some((credential) => credential.id === existing.vault.selectedId)
              ? existing.vault.selectedId
              : nextCredentials[0]?.id || '';
            const needsMetadata = storedFence === undefined
              || existing.vault.legacyTombstones === undefined
              || existing.vault.legacyV2Bridge !== true
              || existing.vault.legacySourceFingerprints === undefined;
            if (existing.corrupt || mustClear || newTombstoneIds.size > 0 || needsMetadata) {
              const revision = nextRevision;
              store.put({
                ...existing.vault,
                revision,
                clearRevision: mustClear ? revision : existing.vault.clearRevision,
                credentials: nextCredentials,
                selectedId: nextSelection,
                sessionBarriers: [...nextSessionBarriers]
                  .map(([id, token]) => ({ id, token }))
                  .sort((left, right) => left.id.localeCompare(right.id)),
                sessionBarrierAll: mustClear ? undefined : existing.vault.sessionBarrierAll,
                legacyClearFence: legacyV3.clearFence,
                legacyTombstones: [...nextTombstoneMarkers].map(([id, value]) => ({ id, value })),
                legacyV2Bridge: true,
                legacySourceFingerprints: legacySourceConflict ? existing.vault.legacySourceFingerprints : sourceFingerprints,
              } satisfies PersistentVault, ACTIVE_KEY);
              changedRevision = revision;
              if (mustClear) notices.push('已接收旧版标签页的清除操作，并使新版长期凭据与会话密钥失效。');
              else if (newTombstoneIds.size > 0) notices.push('已接收旧版标签页的模型删除操作。');
              else if (existing.corrupt) notices.push('长期凭据存储中的无效字段已被隔离并安全规范化。');
            }
            return;
          }

          const canUseV3 = legacyV3.present && (!legacyV3.corrupt || legacyV3.credentials.length > 0 || !hasV2);
          if (canUseV3) {
            const revision = Math.max(1, legacyV3.revision);
            const credentials = mustForceClear ? [] : legacyV3.credentials;
            store.put({
              kind: VAULT_KIND,
              revision,
              clearRevision: mustForceClear || legacyV3.cleared ? revision : 0,
              credentials,
              selectedId: credentials.some((credential) => credential.id === legacyV3.selectedId) ? legacyV3.selectedId : credentials[0]?.id || '',
              sessionBarriers: mustForceClear || legacyV3.cleared
                ? []
                : tombstones.map((entry) => ({ id: entry.id, token: `legacy:${revision}` })),
              legacyClearFence: legacyV3.clearFence,
              legacyTombstones: tombstones,
              legacyV2Bridge: true,
              legacySourceFingerprints: sourceFingerprints,
            } satisfies PersistentVault, ACTIVE_KEY);
            changedRevision = revision;
            notices.push(mustForceClear || legacyV3.cleared
              ? '迁移期间检测到旧版清除操作，旧密钥未被恢复。'
              : legacyV3.corrupt ? '损坏的长期凭据存储已从旧版安全副本中恢复；无效记录已被隔离。' : '损坏的长期凭据存储已从旧版安全副本中恢复。');
            return;
          }
          if (hasV2 || hasLegacyClear) {
            const mustClear = mustForceClear || hasLegacyClear;
            const migratedCredentials = mustClear ? [] : v2Credentials;
            const selectedId = mustClear ? '' : window.localStorage.getItem(SELECTION_KEY) || migratedCredentials[0]?.id || '';
            store.put({
              kind: VAULT_KIND,
              revision: 1,
              clearRevision: mustClear ? 1 : 0,
              credentials: migratedCredentials,
              selectedId,
              sessionBarriers: mustClear
                ? []
                : tombstones.map((entry) => ({ id: entry.id, token: 'legacy:1' })),
              legacyClearFence: legacyV3.clearFence,
              legacyTombstones: tombstones,
              legacyV2Bridge: true,
              legacySourceFingerprints: sourceFingerprints,
            } satisfies PersistentVault, ACTIVE_KEY);
            changedRevision = 1;
            notices.push(mustClear
              ? '迁移期间检测到旧版清除操作，旧密钥未被恢复。'
              : localProfiles.corrupt || localSecrets.corrupt ? '损坏的长期凭据存储已重置；旧配置中的无效记录已被隔离。' : '损坏的长期凭据存储已从旧版安全副本中恢复。');
          }
          return;
        }
        if (legacyV3.present) {
          const revision = Math.max(1, legacyV3.revision);
          const credentials = mustForceClear ? [] : legacyV3.credentials;
          store.put({
            kind: VAULT_KIND,
            revision,
            clearRevision: mustForceClear || legacyV3.cleared ? revision : 0,
            credentials,
            selectedId: credentials.some((credential) => credential.id === legacyV3.selectedId) ? legacyV3.selectedId : credentials[0]?.id || '',
            sessionBarriers: mustForceClear || legacyV3.cleared
              ? []
              : tombstones.map((entry) => ({ id: entry.id, token: `legacy:${revision}` })),
            legacyClearFence: legacyV3.clearFence,
              legacyTombstones: tombstones,
              legacyV2Bridge: true,
              legacySourceFingerprints: sourceFingerprints,
          } satisfies PersistentVault, ACTIVE_KEY);
          changedRevision = revision;
          notices.push(mustForceClear || legacyV3.cleared
            ? '迁移期间检测到旧版清除操作，旧密钥未被恢复。'
            : legacyV3.corrupt ? '部分旧的长期模型配置已损坏并被隔离。' : '长期模型配置已迁移到支持原子跨标签页更新的新存储格式。');
          return;
        }
        if (hasV2 || hasLegacyClear) {
          const mustClear = mustForceClear || hasLegacyClear;
          const migratedCredentials = mustClear ? [] : v2Credentials;
          store.put({
            kind: VAULT_KIND,
            revision: 1,
            clearRevision: mustClear ? 1 : 0,
            credentials: migratedCredentials,
            selectedId: mustClear ? '' : window.localStorage.getItem(SELECTION_KEY) || migratedCredentials[0]?.id || '',
            sessionBarriers: mustClear
              ? []
              : tombstones.map((entry) => ({ id: entry.id, token: 'legacy:1' })),
            legacyClearFence: legacyV3.clearFence,
            legacyTombstones: tombstones,
            legacyV2Bridge: true,
            legacySourceFingerprints: sourceFingerprints,
          } satisfies PersistentVault, ACTIVE_KEY);
          changedRevision = 1;
          notices.push(mustClear
            ? '迁移期间检测到旧版清除操作，旧密钥未被恢复。'
              : localProfiles.corrupt || localSecrets.corrupt ? '部分旧的长期模型配置已损坏并被隔离。' : '长期模型配置已迁移到支持原子跨标签页更新的新存储格式。');
          return;
        }
        if (tombstones.length > 0) {
          store.put({
            kind: VAULT_KIND,
            revision: 1,
            clearRevision: 0,
            credentials: [],
            selectedId: '',
            sessionBarriers: tombstones.map((entry) => ({ id: entry.id, token: 'revision:1' })),
            legacyClearFence: legacyV3.clearFence,
            legacyTombstones: tombstones,
            legacyV2Bridge: true,
            legacySourceFingerprints: sourceFingerprints,
          } satisfies PersistentVault, ACTIVE_KEY);
          changedRevision = 1;
          notices.push('已接收旧版标签页的模型删除操作。');
        }
      };
      request.onerror = () => reject(request.error || new Error('无法检查旧凭据存储。'));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('旧凭据迁移失败。'));
      tx.onabort = () => reject(tx.error || new Error('旧凭据迁移事务已取消。'));
    });
  } finally {
    db.close();
  }
  const incorporatedSnapshot = migrationState.snapshot;
  if (incorporatedSnapshot) {
    const currentSnapshot = readLegacyMigrationSnapshot();
    if (!sameLegacySignals(incorporatedSnapshot, currentSnapshot)) {
      if (attempt >= 4) throw new Error('旧版凭据存储持续变化；为避免恢复已删除的密钥，本次读取已停止。');
      const followUpNotices = await migrateRememberedStorage(attempt + 1, forceLegacyClear);
      return [...notices, ...followUpNotices];
    }
  }
  if (retainedLegacyPayload) {
    notices.push('检测到已迁移的旧版长期密钥副本。由于 localStorage 不支持原子条件删除，为避免覆盖仍在运行的旧标签页，原始副本已保留且不会自动合并或删除；关闭旧标签页并核对配置后，可用“清除所有密钥”彻底清理。');
  }
  if (changedRevision !== null) broadcastRevision(changedRevision);
  if (legacySourceConflict) {
    throw new Error('旧版标签页在发布删除标记的同时还修改了长期密钥副本。删除已生效，但其他新旧数据均已保留且当前读取已锁定；请关闭旧标签页后执行“清除所有密钥”并重新添加。');
  }
  return notices;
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
    const legacyAdditions = migrated.filter((credential) => !authoritativeIds.has(credential.id));
    const combined = [...authorizedCurrent, ...legacyAdditions];
    const accepted = authorizedSessionCredentials(vault, combined, authorizations);
    const acceptedById = new Map(accepted.map((credential) => [credential.id, JSON.stringify(credential)]));
    if (legacyAdditions.some((credential) => acceptedById.get(credential.id) !== JSON.stringify(credential))) {
      return '旧版模型配置与新版删除屏障冲突；为避免恢复已删除的密钥，旧版原始副本已保留，请清除全部密钥或重新添加该配置。';
    }
    const currentSelection = window.sessionStorage.getItem(SELECTION_KEY) || '';
    const legacySelection = window.localStorage.getItem(LEGACY_SELECTION_KEY) || '';
    const selectedId = combined.some((credential) => credential.id === currentSelection)
      ? currentSelection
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
      : '迁移期间检测到另一个标签页更新了旧版模型配置；旧快照已隔离并从新来源重新核对。', followUpNotice]
      .filter(Boolean)
      .join(' ');
  }
  return [sourceNotice, '旧版长期密钥已迁移并复制到当前会话。由于 localStorage 不支持原子条件删除，原始副本暂时保留；关闭旧版标签页后可用“清除所有密钥”彻底清理。']
    .filter(Boolean)
    .join(' ');
}

async function loadCredentialVaultInternal(operationGeneration: number): Promise<LoadedCredentialVault> {
  assertOperationCurrent(operationGeneration);
  const notices = await migrateRememberedStorage();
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
    const legacySnapshot = readLegacyMigrationSnapshot();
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
    if (!legacySnapshot.tombstonesAvailable) throw new Error('无法核对旧版删除标记，已拒绝保存以避免恢复旧密钥。');
    const unprocessedLegacy = legacyMigrationDelta(persistentBefore.vault, legacySnapshot);
    if (unprocessedLegacy.mustClear
      || unprocessedLegacy.newTombstoneIds.size > 0
      || unprocessedLegacy.ambiguousLegacyChange) {
      throw new CredentialVaultConflictError();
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
    window.sessionStorage.setItem(SELECTION_KEY, session.some((credential) => credential.id === selectedId) ? selectedId : '');
    writeLegacyV1SessionSource(legacyRawFingerprint(legacyV1Snapshot.vault), retainedLegacyV1DerivedIds);
    // Even a session-only vault needs a durable baseline for old v2/v3 sources.
    // Otherwise a later old-tab write can be mistaken for a first migration and
    // silently revive a key that this tab already replaced or removed.
    const persistBridgeMetadata = credentials.length > 0 || persistentBefore.vault.revision > 0;
    const bridgedSnapshot = readLegacyMigrationSnapshot();
    const bridgedV1Snapshot = readLegacyV1Snapshot();
    assertOperationCurrent(operationGeneration);
    const bridgeLegacyConflict = !sameLegacySignals(legacySnapshot, bridgedSnapshot);
    const bridgeV1Conflict = !sameLegacyV1Snapshot(legacyV1Snapshot, bridgedV1Snapshot);
    if (bridgeLegacyConflict || bridgeV1Conflict) {
      discardSessionOnFailure = bridgeLegacyConflict
        || (legacyV1Snapshot.vault !== bridgedV1Snapshot.vault && !canRestoreSessionAfterV1Change);
      throw new CredentialVaultConflictError();
    }
    const result = await commitPersistent(
      remembered,
      selectedId,
      expectedRevision ?? persistentBefore.vault.revision,
      false,
      false,
      persistBridgeMetadata ? legacySnapshot.legacyV3.clearFence : undefined,
      persistBridgeMetadata ? legacySnapshot.tombstones : undefined,
      persistBridgeMetadata ? true : undefined,
      nextBarrierState,
      persistBridgeMetadata ? legacySourceFingerprints(legacySnapshot) : undefined,
    );
    let afterCommit: ReturnType<typeof readLegacyMigrationSnapshot> | undefined;
    let afterV1Commit: ReturnType<typeof readLegacyV1Snapshot> | undefined;
    try { afterCommit = readLegacyMigrationSnapshot(); }
    catch { /* compensate below */ }
    try { afterV1Commit = readLegacyV1Snapshot(); }
    catch { /* compensate below */ }
    const operationInvalidated = operationGeneration !== operationInvalidationGeneration;
    const legacyConflict = !afterCommit || !sameLegacySignals(legacySnapshot, afterCommit);
    const v1Conflict = !afterV1Commit || !sameLegacyV1Snapshot(legacyV1Snapshot, afterV1Commit);
    if (operationInvalidated || legacyConflict || v1Conflict) {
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
  const legacyClearFence = `v4-${crypto.randomUUID()}`;
  const clearedLegacySourceFingerprints: LegacySourceFingerprints = {
    v3: legacyRawFingerprint(null),
    v2Profiles: legacyRawFingerprint('[]'),
    v2Secrets: legacyRawFingerprint('[]'),
  };
  let previousLegacyClearFence: string | undefined;
  try {
    try {
      previousLegacyClearFence = window.localStorage.getItem(CLEAR_FENCE_KEY) || 'initial';
    } catch {
      previousLegacyClearFence = undefined;
    }
    for (const key of SESSION_KEYS) window.sessionStorage.removeItem(key);
    const result = await commitPersistent(
      [],
      '',
      expectedRevision,
      true,
      true,
      legacyClearFence,
      [],
      true,
      undefined,
      clearedLegacySourceFingerprints,
    );
    let cleanupFence: string | undefined;
    let legacyFencePublished = false;
    try {
      const currentFence = window.localStorage.getItem(CLEAR_FENCE_KEY) || 'initial';
      if (previousLegacyClearFence !== undefined && currentFence === previousLegacyClearFence) {
        window.localStorage.setItem(CLEAR_FENCE_KEY, legacyClearFence);
        cleanupFence = legacyClearFence;
        legacyFencePublished = window.localStorage.getItem(CLEAR_FENCE_KEY) === legacyClearFence;
      } else {
        cleanupFence = currentFence;
        legacyFencePublished = currentFence !== 'initial';
      }
    } catch {
      cleanupFence = undefined;
    }
    try { window.sessionStorage.setItem(SESSION_CLEAR_REVISION_KEY, String(result.clearRevision)); }
    catch { /* the secrets are already removed */ }
    const persistentLegacyCleared = removePersistentLegacyKeys(cleanupFence);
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
    if (!legacyFencePublished || !persistentLegacyCleared || !v1Cleared) {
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

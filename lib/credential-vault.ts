import { env } from 'cloudflare:workers';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const LOCAL_ONLY_SECRET = 'figure-lens-local-development-secret-v1';

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function deriveUserKey(userId: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    encoder.encode(env.KEY_VAULT_SECRET || LOCAL_ONLY_SECRET),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode('figure-lens-credential-v1'),
      info: encoder.encode(userId),
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptCredential(userId: string, plaintext: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveUserKey(userId);
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plaintext));
  return { encryptedKey: toBase64(new Uint8Array(encrypted)), iv: toBase64(iv) };
}

export async function decryptCredential(userId: string, encryptedKey: string, iv: string) {
  const key = await deriveUserKey(userId);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(iv) },
    key,
    fromBase64(encryptedKey),
  );
  return decoder.decode(decrypted);
}

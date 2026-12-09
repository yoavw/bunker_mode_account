// Password-protected storage of a small secret (the browser's submission EOA key, later a software seed) with WebCrypto only: PBKDF2-HMAC-SHA-256 + AES-256-GCM.
// Platform-free (uses `globalThis.crypto.subtle`: browsers, extension pages and Node 20+).
//
// The record is VERSIONED and self-describing so the KDF can be upgraded without breaking old records: `v`, the KDF name and parameters, the cipher and IV are all
// in the record, and `vaultNeedsUpgrade()` tells a UI to re-seal (after a successful unlock) with the current defaults. The AAD binds the ciphertext to what it
// protects (for example the address of the key), so a record cannot be swapped between accounts. Nothing here stores or returns a password.
import { bytesToHex, hexToBytes } from 'viem';
import type { Hex } from 'viem';

export const MIN_PBKDF2_ITERATIONS = 600_000;
export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
const MAX_PBKDF2_ITERATIONS = 20_000_000; // refuse absurd values in a tampered record (denial of service)
export interface VaultRecord {
  v: 1;
  kdf: { name: 'PBKDF2-SHA256'; iterations: number; salt: Hex };
  cipher: { name: 'AES-256-GCM'; iv: Hex };
  /** what the ciphertext is bound to (authenticated, not secret) */
  aad: string;
  ct: Hex;
}
export class VaultError extends Error { constructor(m: string, readonly kind: 'wrong_password_or_tampered' | 'unsupported' | 'weak_parameters') { super(m); this.name = 'VaultError'; } }

/** a Uint8Array that is certainly backed by an ArrayBuffer (what WebCrypto accepts) */
const own = (b: Uint8Array): Uint8Array<ArrayBuffer> => { const c = new Uint8Array(new ArrayBuffer(b.length)); c.set(b); return c; };
const utf8 = (t: string): Uint8Array<ArrayBuffer> => own(new TextEncoder().encode(t));
const subtle = (): SubtleCrypto => { const s = globalThis.crypto?.subtle; if (!s) throw new VaultError('WebCrypto is not available in this context', 'unsupported'); return s; };
async function deriveKey(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number, usage: KeyUsage[]): Promise<CryptoKey> {
  const base = await subtle().importKey('raw', utf8(password.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, usage);
}

export async function sealSecret(password: string, secret: Uint8Array, aad: string, iterations = DEFAULT_PBKDF2_ITERATIONS): Promise<VaultRecord> {
  if (!password) throw new VaultError('a password is required', 'unsupported');
  if (iterations < MIN_PBKDF2_ITERATIONS) throw new VaultError(`at least ${MIN_PBKDF2_ITERATIONS} PBKDF2 iterations are required`, 'weak_parameters');
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16))); const iv = globalThis.crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const key = await deriveKey(password, salt, iterations, ['encrypt']);
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: utf8(aad) }, key, own(secret)));
  return { v: 1, kdf: { name: 'PBKDF2-SHA256', iterations, salt: bytesToHex(salt) }, cipher: { name: 'AES-256-GCM', iv: bytesToHex(iv) }, aad, ct: bytesToHex(ct) };
}

export async function openSecret(password: string, rec: VaultRecord): Promise<Uint8Array> {
  if (rec?.v !== 1 || rec.kdf?.name !== 'PBKDF2-SHA256' || rec.cipher?.name !== 'AES-256-GCM') throw new VaultError(`unsupported vault record (version ${String(rec?.v)}, ${String(rec?.kdf?.name)}): this build cannot open it`, 'unsupported');
  if (!Number.isInteger(rec.kdf.iterations) || rec.kdf.iterations < MIN_PBKDF2_ITERATIONS || rec.kdf.iterations > MAX_PBKDF2_ITERATIONS) throw new VaultError(`the record's PBKDF2 iteration count (${rec.kdf.iterations}) is outside the accepted range`, 'weak_parameters');
  const key = await deriveKey(password, own(hexToBytes(rec.kdf.salt)), rec.kdf.iterations, ['decrypt']);
  try { return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: own(hexToBytes(rec.cipher.iv)), additionalData: new TextEncoder().encode(rec.aad) }, key, own(hexToBytes(rec.ct)))); }
  catch { throw new VaultError('wrong password, or the record was modified', 'wrong_password_or_tampered'); }
}
/** true when the record should be re-sealed with the current defaults (after a successful unlock) */
export const vaultNeedsUpgrade = (rec: VaultRecord): boolean => rec.v !== 1 || rec.kdf.iterations < DEFAULT_PBKDF2_ITERATIONS;

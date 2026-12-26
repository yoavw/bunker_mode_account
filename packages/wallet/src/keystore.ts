// Web3 Secret Storage v3 keystores: EXPORT of a single private key and import for VERIFICATION. The format is docs/recovery/FORMATS.md §1 (binding).
//   * writers: scrypt N=2^17, r=8, p=1, dklen 32, 16-byte salt and 16-byte IV from the platform CSPRNG, aes-128-ctr, keccak MAC, via `ox/Keystore` (pinned, direct dependency);
//   * readers: BOTH a lower and an upper bound on the KDF cost, validated BEFORE any expensive computation; the address in the file is informational: the address derived from the
//     decrypted key is authoritative and a different `address` in the file refuses the import; a wrong password is an error with no partial output.
// PLATFORM-FREE (no node:* imports): scrypt is pure JavaScript (WebCrypto has no scrypt), so it blocks the calling thread for roughly a second at N=2^17.
// ox 0.14.67 NOTE: `Keystore.scryptAsync` / `Keystore.toKeyAsync` hard-code r=1, p=8 and IGNORE the requested parameters; only the synchronous `scrypt`/`toKey` honour n, r and p.
// This module therefore never uses the async variants (a standard r=8, p=1 file would decrypt to a wrong key), and checks the parameters of what it wrote.
// Secrets are Uint8Array where possible. Nothing here logs. JavaScript gives no guarantee that memory is wiped: `wipe()` is best effort.
import * as Keystore from 'ox/Keystore';
import { bytesToHex, hexToBytes, isHex, getAddress, type Address, type Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { SECP256K1_N } from '@bunker/core';

export const KEYSTORE_FORMAT = 'bunker-recovery-key/1';
/** What FORMATS.md §1 requires of a WRITER. */
export const KEYSTORE_WRITE_PARAMS = { n: 131072, r: 8, p: 1, dklen: 32 } as const;
/** What a READER accepts (both bounds). */
export const KEYSTORE_LIMITS = {
  maxFileBytes: 64 * 1024, maxMetaBytes: 4 * 1024,
  scrypt: { minLog2N: 14, maxLog2N: 20, rMin: 1, rMax: 16, pMin: 1, pMax: 4, dklen: 32, saltMin: 8, saltMax: 64, maxMemoryBytes: 1 << 30 },
  pbkdf2: { cMin: 100_000, cMax: 10_000_000, dklen: 32 },
} as const;

export type KeystoreErrorCode = 'too-large' | 'not-json' | 'invalid' | 'unsupported-kdf' | 'kdf-bounds' | 'wrong-password' | 'invalid-key' | 'address-mismatch' | 'invalid-raw-key' | 'weak-writer';
export class KeystoreError extends Error { constructor(readonly code: KeystoreErrorCode, m: string) { super(m); this.name = 'KeystoreError'; } }

/** Optional, informational, NEVER trusted metadata (FORMATS.md §1). */
export interface BunkerKeystoreMeta { account?: Address; chainId?: number; role?: 'emergency' | 'rotating' | 'replacement'; path?: string; createdAt?: string; note?: string }
export interface DecryptedKeystore { privateKey: Uint8Array; address: Address; meta?: Record<string, unknown> }

const enc = new TextEncoder();
/** best-effort clearing (no guarantee: copies may exist elsewhere in the JavaScript engine) */
export const wipe = (b: Uint8Array | undefined): void => { b?.fill(0); };
const rnd = (n: number): Uint8Array => globalThis.crypto.getRandomValues(new Uint8Array(n));
// noble's scrypt/pbkdf2 accept bytes as well as strings (a string is encoded as UTF-8, no normalisation, as geth/ethers/Python do); ox merely types it as string
const pwBytes = (p: string | Uint8Array): string => p as string;

export const isValidScalar = (b: Uint8Array): boolean => { if (b.length !== 32) return false; const v = BigInt(bytesToHex(b)); return v > 0n && v < SECP256K1_N; };
/** 32 random bytes from the platform CSPRNG that are a valid secp256k1 scalar (rejection sampling). */
export function generatePrivateKey(): Uint8Array { for (let i = 0; i < 64; i++) { const k = rnd(32); if (isValidScalar(k)) return k; } throw new Error('the platform random source produced no valid key'); }
export function addressOfKey(privateKey: Uint8Array): Address {
  if (!isValidScalar(privateKey)) throw new KeystoreError('invalid-key', 'not a valid secp256k1 private key');
  return privateKeyToAddress(bytesToHex(privateKey));
}

const HEX = /^[0-9a-fA-F]*$/;
const hexLen = (x: unknown, bytes: number): x is string => typeof x === 'string' && x.length === bytes * 2 && HEX.test(x);
const hexBetween = (x: unknown, min: number, max: number): x is string => typeof x === 'string' && x.length % 2 === 0 && x.length >= min * 2 && x.length <= max * 2 && HEX.test(x);
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

export interface ParsedKeystore { ks: Keystore.Keystore; fileAddress?: string; meta?: Record<string, unknown> }
/**
 * Structural validation of a keystore file: size, JSON shape, cipher, lengths, KDF kind and BOTH bounds of the KDF cost. Performs NO key derivation: it is the gate in front of every
 * expensive computation, and runs in microseconds even for a hostile file.
 */
export function parseKeystore(text: string): ParsedKeystore {
  if (typeof text !== 'string' || text.length > KEYSTORE_LIMITS.maxFileBytes || enc.encode(text).length > KEYSTORE_LIMITS.maxFileBytes) throw new KeystoreError('too-large', `a keystore file is at most ${KEYSTORE_LIMITS.maxFileBytes} bytes`);
  let j: unknown; try { j = JSON.parse(text); } catch { throw new KeystoreError('not-json', 'the file is not JSON'); }
  if (!isObj(j)) throw new KeystoreError('invalid', 'the keystore must be a JSON object');
  if (j.version !== 3) throw new KeystoreError('invalid', 'only Web3 Secret Storage version 3 is supported');
  const c = j.crypto; if (!isObj(c)) throw new KeystoreError('invalid', 'the keystore has no "crypto" object');
  if (c.cipher !== 'aes-128-ctr') throw new KeystoreError('invalid', 'the cipher must be aes-128-ctr');
  if (!isObj(c.cipherparams) || !hexLen(c.cipherparams.iv, 16)) throw new KeystoreError('invalid', 'the IV must be 16 bytes of hex');
  if (!hexLen(c.ciphertext, 32)) throw new KeystoreError('invalid', 'the ciphertext must be 32 bytes of hex (one private key)');
  if (!hexLen(c.mac, 32)) throw new KeystoreError('invalid', 'the MAC must be 32 bytes of hex');
  if (typeof j.id !== 'string' || j.id.length > 64) throw new KeystoreError('invalid', 'the keystore id is missing or malformed');
  const kp = c.kdfparams; if (!isObj(kp)) throw new KeystoreError('invalid', 'the keystore has no kdfparams');
  const L = KEYSTORE_LIMITS;
  if (c.kdf === 'scrypt') {
    const { n, r, p, dklen, salt } = kp;
    if (![n, r, p, dklen].every((v) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0)) throw new KeystoreError('invalid', 'scrypt parameters must be positive integers');
    const N = n as number; const R = r as number; const P = p as number;
    if ((N & (N - 1)) !== 0 || N < 2 ** L.scrypt.minLog2N || N > 2 ** L.scrypt.maxLog2N) throw new KeystoreError('kdf-bounds', `scrypt n must be a power of two between 2^${L.scrypt.minLog2N} and 2^${L.scrypt.maxLog2N}`);
    if (R < L.scrypt.rMin || R > L.scrypt.rMax) throw new KeystoreError('kdf-bounds', `scrypt r must be between ${L.scrypt.rMin} and ${L.scrypt.rMax}`);
    if (P < L.scrypt.pMin || P > L.scrypt.pMax) throw new KeystoreError('kdf-bounds', `scrypt p must be between ${L.scrypt.pMin} and ${L.scrypt.pMax}`);
    if (dklen !== L.scrypt.dklen) throw new KeystoreError('kdf-bounds', 'scrypt dklen must be 32');
    if (128 * N * R * P > L.scrypt.maxMemoryBytes) throw new KeystoreError('kdf-bounds', 'the scrypt memory requirement (128·n·r·p) exceeds 1 GiB');
    if (!hexBetween(salt, L.scrypt.saltMin, L.scrypt.saltMax)) throw new KeystoreError('invalid', 'the scrypt salt must be 8..64 bytes of hex');
  } else if (c.kdf === 'pbkdf2') {
    const { c: iter, dklen, prf, salt } = kp;
    if (typeof iter !== 'number' || !Number.isSafeInteger(iter) || iter < L.pbkdf2.cMin || iter > L.pbkdf2.cMax) throw new KeystoreError('kdf-bounds', `pbkdf2 c must be between ${L.pbkdf2.cMin} and ${L.pbkdf2.cMax}`);
    if (dklen !== L.pbkdf2.dklen) throw new KeystoreError('kdf-bounds', 'pbkdf2 dklen must be 32');
    if (prf !== 'hmac-sha256') throw new KeystoreError('unsupported-kdf', 'only pbkdf2 with hmac-sha256 is supported');
    if (!hexBetween(salt, L.scrypt.saltMin, L.scrypt.saltMax)) throw new KeystoreError('invalid', 'the pbkdf2 salt must be 8..64 bytes of hex');
  } else throw new KeystoreError('unsupported-kdf', 'only the scrypt and pbkdf2 key derivation functions are supported');
  let fileAddress: string | undefined;
  if (j.address !== undefined) { if (typeof j.address !== 'string' || !/^(0x)?[0-9a-fA-F]{40}$/.test(j.address)) throw new KeystoreError('invalid', 'the address field is malformed'); fileAddress = j.address.replace(/^0x/, '').toLowerCase(); }
  let meta: Record<string, unknown> | undefined;
  if (j['x-bunker'] !== undefined) { if (!isObj(j['x-bunker']) || enc.encode(JSON.stringify(j['x-bunker'])).length > L.maxMetaBytes) throw new KeystoreError('invalid', 'x-bunker must be an object of at most 4 KiB'); meta = j['x-bunker']; }
  return { ks: { version: 3, id: j.id, crypto: { cipher: 'aes-128-ctr', ciphertext: c.ciphertext as string, cipherparams: { iv: (c.cipherparams as { iv: string }).iv }, mac: c.mac as string, kdf: c.kdf, kdfparams: kp } as Keystore.Keystore['crypto'] }, fileAddress, meta };
}

/** Encrypt ONE private key as a v3 keystore with the FORMATS.md §1 writer parameters. Returns the file text and the address derived from the key. */
export function encryptKeystore(privateKey: Uint8Array, password: string | Uint8Array, meta: BunkerKeystoreMeta = {}, opts: { /** TESTS ONLY: lower scrypt n (still a power of two ≥ 2^14, the reader's floor). Production callers never pass it. */ unsafeKdfN?: number } = {}): { json: string; address: Address } {
  if (typeof password === 'string' ? password.length === 0 : password.length === 0) throw new KeystoreError('invalid', 'a password is required');
  const address = addressOfKey(privateKey);
  const n = opts.unsafeKdfN ?? KEYSTORE_WRITE_PARAMS.n;
  if (n < 2 ** KEYSTORE_LIMITS.scrypt.minLog2N || (n & (n - 1)) !== 0) throw new KeystoreError('weak-writer', 'refusing scrypt parameters below the reader floor');
  const iv = rnd(16); const salt = rnd(16);
  const [key, kopts] = Keystore.scrypt({ password: pwBytes(password), n, r: KEYSTORE_WRITE_PARAMS.r, p: KEYSTORE_WRITE_PARAMS.p, salt, iv });
  const ks = Keystore.encrypt(privateKey, key, { id: globalThis.crypto.randomUUID(), iv: kopts.iv, kdf: kopts.kdf, kdfparams: kopts.kdfparams });
  const kp = ks.crypto.kdfparams as { n: number; r: number; p: number; dklen: number; salt: string };
  // what was actually written must be what the specification says (guards against a library that ignores a parameter, as ox's async variant does)
  if (kp.n !== n || kp.r !== KEYSTORE_WRITE_PARAMS.r || kp.p !== KEYSTORE_WRITE_PARAMS.p || kp.dklen !== 32 || kp.salt.length !== 32) throw new KeystoreError('weak-writer', 'the keystore library did not apply the requested scrypt parameters');
  const xb: Record<string, unknown> = { format: KEYSTORE_FORMAT, ...Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined)) };
  if (typeof xb.note === 'string' && xb.note.length > 256) xb.note = (xb.note as string).slice(0, 256);
  const file = { version: 3, id: ks.id, address: address.slice(2).toLowerCase(), crypto: ks.crypto, 'x-bunker': xb };
  return { json: JSON.stringify(file, null, 2), address };
}

/**
 * Decrypt a keystore. Order: structural validation and KDF bounds (no expensive work), key derivation, MAC check (wrong password / corrupt file → 'wrong-password'), the decrypted value must be
 * a valid secp256k1 scalar, its address is derived, and a file `address` that differs is REFUSED (the derived address is authoritative). Returns the key as bytes; the caller wipes it.
 */
export function decryptKeystore(text: string, password: string | Uint8Array): DecryptedKeystore {
  const { ks, fileAddress, meta } = parseKeystore(text);
  const key = Keystore.toKey(ks, { password: pwBytes(password) });
  let out: Uint8Array;
  try { out = Keystore.decrypt(ks, key, { as: 'Bytes' }); } catch { throw new KeystoreError('wrong-password', 'wrong password, or the keystore is corrupt (the MAC does not verify)'); }
  if (!isValidScalar(out)) { wipe(out); throw new KeystoreError('invalid-key', 'the decrypted value is not a valid secp256k1 private key'); }
  const address = addressOfKey(out);
  if (fileAddress !== undefined && fileAddress !== address.slice(2).toLowerCase()) { wipe(out); throw new KeystoreError('address-mismatch', `the file claims address 0x${fileAddress} but its key derives ${address}: refusing the import (the derived address is authoritative)`); }
  return { privateKey: out, address, meta };
}
/** Decrypt only to learn and compare the address (verification of a saved backup); the key is wiped before returning. */
export function keystoreAddress(text: string, password: string | Uint8Array): Address { const d = decryptKeystore(text, password); wipe(d.privateKey); return d.address; }

/** Raw key format: `0x` + 64 hex (or 64 hex), one value, surrounding whitespace ignored; anything else is refused. */
export function parseRawKey(text: string): Uint8Array {
  const t = text.trim(); const m = /^(?:0x)?([0-9a-fA-F]{64})$/.exec(t);
  if (!m) throw new KeystoreError('invalid-raw-key', 'a raw key is 0x followed by 64 hexadecimal digits (a single value)');
  const k = hexToBytes(`0x${m[1]}` as Hex); if (!isValidScalar(k)) throw new KeystoreError('invalid-raw-key', 'not a valid secp256k1 private key');
  return k;
}
export const formatRawKey = (k: Uint8Array): string => bytesToHex(k);
export { getAddress, isHex };

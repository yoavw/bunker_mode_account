// Web3 Secret Storage v3 keystore IMPORT (docs/recovery/FORMATS.md section 1). Import only: this package has no key export.
//   * weak imported KDF parameters are IDENTIFIED (`weakKdf`); parameters below the default floors are refused unless the ADVANCED option `allowBelowFloor` is set
//     (hard floors scrypt N >= 2^10, pbkdf2 c >= 10 000; upper bounds and structural checks unchanged); new backups always use the approved scrypt parameters (wallet side),
//   * every structural bound is validated BEFORE any expensive computation (a hostile file cannot make the page compute a huge scrypt),
//   * KDF via ox/Keystore (scrypt and pbkdf2-hmac-sha256) and MAC/cipher via ox/Keystore.decrypt; the derived address is authoritative and a different
//     `address` field in the file REFUSES the import,
//   * the secret is returned as a Uint8Array the caller can overwrite (`wipe`). JavaScript gives NO zeroization guarantee: strings made from the key (the hex
//     used to derive the address), engine copies and swap are outside our control. Nothing is persisted, logged or transmitted.
//   * the KDF can run in a Web Worker when a worker factory is supplied, else inline (inline blocks the thread while it computes).
// NOTE (ox 0.14.67): `Keystore.scryptAsync` ignores the r and p parameters (hard-coded r=1, p=8) and would derive a wrong key for the standard r=8, p=1;
// this module therefore uses the synchronous `Keystore.scrypt`, which honours them (test/keystore.test.ts pins this with Python-generated fixtures).
import { Keystore } from 'ox';
import { hexToBytes, bytesToHex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import type { Address, Hex } from 'viem';
import { RecoveryError } from './errors.ts';
import { sameAddress } from './hex.ts';
import { SECP256K1_N } from './signature.ts';

export const KEYSTORE_LIMITS = {
  maxFileBytes: 64 * 1024, maxXBunkerBytes: 4 * 1024,
  scrypt: { minN: 2 ** 14, /** hard floor with the ADVANCED option `allowBelowFloor` only */ advancedMinN: 2 ** 10, /** below this an accepted file is reported as `weakKdf` (the approved writer parameter) */ recommendedN: 2 ** 17, maxN: 2 ** 20, minR: 1, maxR: 16, minP: 1, maxP: 4, dklen: 32, minSalt: 8, maxSalt: 64, maxMemory: 2 ** 30 },
  pbkdf2: { minC: 100_000, advancedMinC: 10_000, recommendedC: 600_000, maxC: 10_000_000, dklen: 32 },
} as const;
export class KeystoreError extends RecoveryError {}

export type KdfRequest =
  | { kdf: 'scrypt'; password: string; salt: Hex; n: number; r: number; p: number; dklen: 32 }
  | { kdf: 'pbkdf2'; password: string; salt: Hex; c: number; dklen: 32 };
export interface KeystoreMetadata { format?: string; account?: string; chainId?: number; role?: string; path?: string; createdAt?: string; note?: string }
/** an imported KDF that is weaker than what a new backup uses (scrypt N < 2^17, pbkdf2 c < 600 000); `belowFloor` = also below the DEFAULT acceptance floor (needs the advanced option) */
export interface WeakKdf { kdf: 'scrypt' | 'pbkdf2'; params: { n: number; r: number; p: number } | { c: number }; reason: string; belowFloor: boolean }
export interface ParseOptions {
  /** ADVANCED, off by default: accept an existing backup whose KDF is below the default floors, down to the hard floors (scrypt N >= 2^10, pbkdf2 c >= 10 000). Upper bounds and every structural check are unchanged. */
  allowBelowFloor?: boolean;
}
export interface ParsedKeystore {
  weakKdf?: WeakKdf;
  kdf: KdfRequestShape; ciphertext: Hex; iv: Hex; mac: Hex; fileAddress?: string; metadata: KeystoreMetadata; ox: Keystore.Keystore;
}
type KdfRequestShape = { kdf: 'scrypt'; salt: Hex; n: number; r: number; p: number } | { kdf: 'pbkdf2'; salt: Hex; c: number };

const isHexLen = (v: unknown, bytes: number): v is string => typeof v === 'string' && v.length === bytes * 2 && /^[0-9a-fA-F]+$/.test(v);
const isPow2 = (n: number) => Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;

/** Structural validation only: nothing expensive happens here. Throws KeystoreError. */
export function parseKeystore(input: string | Uint8Array, opts: ParseOptions = {}): ParsedKeystore {
  let text: string;
  if (typeof input === 'string') { if (input.length > KEYSTORE_LIMITS.maxFileBytes) throw new KeystoreError('too-large', 'keystore file is too large'); text = input; }
  else { if (input.byteLength > KEYSTORE_LIMITS.maxFileBytes) throw new KeystoreError('too-large', 'keystore file is too large'); try { text = new TextDecoder('utf-8', { fatal: true }).decode(input); } catch { throw new KeystoreError('bad-encoding', 'keystore is not UTF-8'); } }
  if (new TextEncoder().encode(text).length > KEYSTORE_LIMITS.maxFileBytes) throw new KeystoreError('too-large', 'keystore file is too large');
  let j: unknown; try { j = JSON.parse(text); } catch { throw new KeystoreError('bad-json', 'the keystore is not valid JSON'); }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) throw new KeystoreError('bad-shape', 'the keystore must be a JSON object');
  const o = j as Record<string, unknown>;
  if (o.version !== 3) throw new KeystoreError('bad-version', 'only Web3 Secret Storage version 3 is supported');
  const c = o.crypto;
  if (typeof c !== 'object' || c === null || Array.isArray(c)) throw new KeystoreError('bad-shape', 'missing crypto section');
  const cr = c as Record<string, unknown>;
  if (cr.cipher !== 'aes-128-ctr') throw new KeystoreError('bad-cipher', 'cipher must be aes-128-ctr');
  if (!isHexLen(cr.ciphertext, 32)) throw new KeystoreError('bad-ciphertext', 'ciphertext must be exactly 32 bytes of hex (one private key)');
  const cp = cr.cipherparams as Record<string, unknown> | null;
  if (typeof cp !== 'object' || cp === null || !isHexLen(cp.iv, 16)) throw new KeystoreError('bad-iv', 'cipherparams.iv must be 16 bytes of hex');
  if (!isHexLen(cr.mac, 32)) throw new KeystoreError('bad-mac', 'mac must be 32 bytes of hex');
  const kp = cr.kdfparams as Record<string, unknown> | null;
  if (typeof kp !== 'object' || kp === null) throw new KeystoreError('bad-kdf', 'missing kdfparams');
  if (kp.dklen !== 32) throw new KeystoreError('bad-kdf', 'dklen must be 32');
  const L = KEYSTORE_LIMITS;
  if (typeof kp.salt !== 'string' || !/^([0-9a-fA-F]{2}){8,64}$/.test(kp.salt)) throw new KeystoreError('bad-kdf', 'salt must be 8 to 64 bytes of hex');
  let kdf: KdfRequestShape; let weakKdf: WeakKdf | undefined;
  const advanced = opts.allowBelowFloor === true;
  if (cr.kdf === 'scrypt') {
    const { n, r, p } = kp as { n: unknown; r: unknown; p: unknown };
    if (typeof n !== 'number' || !isPow2(n) || n > L.scrypt.maxN || n < L.scrypt.advancedMinN) throw new KeystoreError('bad-kdf', `scrypt n must be a power of two in [2^14, 2^20] (never below 2^10)`);
    if (n < L.scrypt.minN && !advanced) throw new KeystoreError('kdf-below-floor', `scrypt N=${n} is below the default floor 2^14: this backup is easy to brute-force. An advanced import option exists for existing weak backups; replace such a backup with a new one`);
    if (typeof r !== 'number' || !Number.isInteger(r) || r < L.scrypt.minR || r > L.scrypt.maxR) throw new KeystoreError('bad-kdf', 'scrypt r must be in [1, 16]');
    if (typeof p !== 'number' || !Number.isInteger(p) || p < L.scrypt.minP || p > L.scrypt.maxP) throw new KeystoreError('bad-kdf', 'scrypt p must be in [1, 4]');
    if (128 * n * r * p > L.scrypt.maxMemory) throw new KeystoreError('bad-kdf', 'scrypt memory cost 128*n*r*p exceeds 1 GiB');
    kdf = { kdf: 'scrypt', salt: `0x${kp.salt}`, n, r, p };
    if (n < L.scrypt.recommendedN) weakKdf = { kdf: 'scrypt', params: { n, r, p }, belowFloor: n < L.scrypt.minN, reason: `scrypt N=${n} (2^${Math.log2(n)}) is below the approved N=2^17: an attacker who obtains the file can try passwords faster than against a new backup` };
  } else if (cr.kdf === 'pbkdf2') {
    if (kp.prf !== 'hmac-sha256') throw new KeystoreError('bad-kdf', 'pbkdf2 prf must be hmac-sha256');
    const cc = kp.c;
    if (typeof cc !== 'number' || !Number.isInteger(cc) || cc > L.pbkdf2.maxC || cc < L.pbkdf2.advancedMinC) throw new KeystoreError('bad-kdf', 'pbkdf2 c must be in [100000, 10000000] (never below 10000)');
    if (cc < L.pbkdf2.minC && !advanced) throw new KeystoreError('kdf-below-floor', `pbkdf2 c=${cc} is below the default floor 100000: this backup is easy to brute-force. An advanced import option exists for existing weak backups; replace such a backup with a new one`);
    kdf = { kdf: 'pbkdf2', salt: `0x${kp.salt}`, c: cc };
    if (cc < L.pbkdf2.recommendedC) weakKdf = { kdf: 'pbkdf2', params: { c: cc }, belowFloor: cc < L.pbkdf2.minC, reason: `pbkdf2 with ${cc.toLocaleString('en-US')} iterations is below the recommended 600,000 (and far below the approved scrypt N=2^17): the password is easier to brute-force` };
  } else throw new KeystoreError('bad-kdf', 'kdf must be scrypt or pbkdf2');
  let fileAddress: string | undefined;
  if (o.address !== undefined) {
    if (typeof o.address !== 'string' || !/^(0x)?[0-9a-fA-F]{40}$/.test(o.address)) throw new KeystoreError('bad-address', 'the keystore address field is malformed');
    fileAddress = `0x${o.address.replace(/^0x/, '')}`.toLowerCase();
  }
  const metadata: KeystoreMetadata = {};
  const xb = o['x-bunker'];
  if (xb !== undefined) {
    if (typeof xb !== 'object' || xb === null || Array.isArray(xb)) throw new KeystoreError('bad-metadata', 'x-bunker must be an object');
    if (JSON.stringify(xb).length > KEYSTORE_LIMITS.maxXBunkerBytes) throw new KeystoreError('bad-metadata', 'x-bunker is too large');
    for (const k of ['format', 'account', 'role', 'path', 'createdAt', 'note'] as const) { const v = (xb as Record<string, unknown>)[k]; if (typeof v === 'string' && v.length <= 256) metadata[k] = v; }
    const cid = (xb as Record<string, unknown>).chainId; if (typeof cid === 'number' && Number.isSafeInteger(cid) && cid > 0) metadata.chainId = cid;
  }
  const ox = { version: 3 as const, id: typeof o.id === 'string' ? o.id.slice(0, 64) : '', crypto: { cipher: 'aes-128-ctr' as const, ciphertext: (cr.ciphertext as string).toLowerCase(), cipherparams: { iv: (cp.iv as string).toLowerCase() }, mac: (cr.mac as string).toLowerCase(),
    kdf: cr.kdf, kdfparams: kp } } as unknown as Keystore.Keystore;
  return { ...(weakKdf ? { weakKdf } : {}), kdf, ciphertext: `0x${(cr.ciphertext as string).toLowerCase()}`, iv: `0x${(cp.iv as string).toLowerCase()}`, mac: `0x${(cr.mac as string).toLowerCase()}`, ...(fileAddress ? { fileAddress } : {}), metadata, ox };
}

// ---- KDF execution: inline or in a worker ---------------------------------------------------------------------------------------------
/** Runs one KDF and returns the 32-byte derived key. Pure computation; usable inline or as the body of a worker. */
export function runKdf(req: KdfRequest): Uint8Array {
  const iv = '0x00000000000000000000000000000000' as Hex;
  const [key] = req.kdf === 'scrypt'
    ? Keystore.scrypt({ password: req.password, salt: req.salt, n: req.n, r: req.r, p: req.p, iv })
    : Keystore.pbkdf2({ password: req.password, salt: req.salt, iterations: req.c, iv });
  return hexToBytes((typeof key === 'function' ? key() : key) as Hex);
}
export type KdfWorkerRequest = { id: number; request: KdfRequest };
export type KdfWorkerResponse = { id: number; ok: true; derivedKey: Uint8Array } | { id: number; ok: false; error: string };
/** The message handler a worker script must call: `self.onmessage = (e) => self.postMessage(handleKdfMessage(e.data))`. */
export function handleKdfMessage(msg: KdfWorkerRequest): KdfWorkerResponse {
  try { return { id: msg.id, ok: true, derivedKey: runKdf(msg.request) }; } catch (e) { return { id: msg.id, ok: false, error: e instanceof Error ? e.message.slice(0, 200) : 'kdf failed' }; }
}
/** the part of the Web Worker interface used here */
export interface WorkerLike { postMessage(msg: KdfWorkerRequest): void; terminate(): void; onmessage: ((ev: { data: KdfWorkerResponse }) => void) | null; onerror: ((ev: unknown) => void) | null }
export type WorkerFactory = () => WorkerLike;
let kdfId = 1;
async function deriveKey(req: KdfRequest, workerFactory?: WorkerFactory): Promise<Uint8Array> {
  if (!workerFactory) { await new Promise((r) => setTimeout(r, 0)); return runKdf(req); }
  const w = workerFactory();
  const id = kdfId++;
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
      w.onmessage = (ev) => { const d = ev.data; if (!d || d.id !== id) return; if (d.ok) resolve(d.derivedKey); else reject(new KeystoreError('kdf-failed', 'the key derivation failed in the worker')); };
      w.onerror = () => reject(new KeystoreError('kdf-failed', 'the key derivation worker failed'));
      w.postMessage({ id, request: req });
    });
  } finally { w.terminate(); }
}

export interface ImportedKey {
  /** 32-byte secret scalar. The caller owns it: overwrite with `wipe` when done. */
  privateKey: Uint8Array; address: Address; metadata: KeystoreMetadata;
  /** the file's own address field, if any (it matched the derived address, otherwise the import is refused) */
  fileAddress?: string;
  /** set when the file's KDF is weaker than a new backup's (see WeakKdf): the backup should be replaced */
  weakKdf?: WeakKdf;
}
export const wipe = (b: Uint8Array): void => { b.fill(0); };
export function isValidScalar(b: Uint8Array): boolean {
  if (b.length !== 32) return false;
  const n = BigInt(bytesToHex(b));
  return n > 0n && n < SECP256K1_N;
}
export function addressOfPrivateKey(pk: Uint8Array): Address {
  const hex = bytesToHex(pk);
  return privateKeyToAddress(hex);
}

/** Decrypts a keystore. Wrong password or a corrupt file -> KeystoreError('mac-mismatch'), no partial output. */
export async function importKeystore(file: string | Uint8Array, password: string, opts: { workerFactory?: WorkerFactory } & ParseOptions = {}): Promise<ImportedKey> {
  const ks = parseKeystore(file, opts);   // all structural bounds are checked here, before any KDF
  const req: KdfRequest = ks.kdf.kdf === 'scrypt'
    ? { kdf: 'scrypt', password, salt: ks.kdf.salt, n: ks.kdf.n, r: ks.kdf.r, p: ks.kdf.p, dklen: 32 }
    : { kdf: 'pbkdf2', password, salt: ks.kdf.salt, c: ks.kdf.c, dklen: 32 };
  const dk = await deriveKey(req, opts.workerFactory);
  let secret: Uint8Array;
  try {
    // ox verifies the MAC (keccak256(dk[16..32] || ciphertext)) and decrypts AES-128-CTR; it throws 'corrupt keystore' on mismatch
    secret = Keystore.decrypt(ks.ox, bytesToHex(dk), { as: 'Bytes' }) as Uint8Array;
  } catch { throw new KeystoreError('mac-mismatch', 'wrong password or corrupt keystore'); }
  finally { wipe(dk); }
  if (!isValidScalar(secret)) { wipe(secret); throw new KeystoreError('bad-key', 'the decrypted value is not a valid secp256k1 private key'); }
  const address = addressOfPrivateKey(secret);
  if (ks.fileAddress && !sameAddress(ks.fileAddress, address)) { wipe(secret); throw new KeystoreError('address-mismatch', `the keystore claims address ${ks.fileAddress} but its key derives ${address}: import refused`); }
  return { privateKey: secret, address, metadata: ks.metadata, ...(ks.weakKdf ? { weakKdf: ks.weakKdf } : {}), ...(ks.fileAddress ? { fileAddress: ks.fileAddress } : {}) };
}

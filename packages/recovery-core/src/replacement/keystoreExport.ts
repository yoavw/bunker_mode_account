// Web3 Secret Storage v3 keystore EXPORT (docs/recovery/FORMATS.md section 1, the same standard the primary wallet writes). recovery-core had IMPORT only (src/keystore.ts); this small
// module writes the backup of a GENERATED replacement key: scrypt N=2^17, r=8, p=1, dklen 32, 16-byte salt and IV from the platform CSPRNG, aes-128-ctr, keccak MAC, via the pinned `ox/Keystore`.
// ox 0.14.67: `scryptAsync` ignores r and p, so ONLY the synchronous `Keystore.scrypt` is used, and what was actually written is checked against the specification (a library that ignored
// a parameter would otherwise produce a weaker or unreadable backup). The file contains no secret other than the encrypted key; `x-bunker` is an informational label, never trusted.
import * as Keystore from 'ox/Keystore';

import type { Address } from 'viem';
import { RecoveryError } from '../errors.ts';
import { addressOfPrivateKey, isValidScalar, KEYSTORE_LIMITS } from '../keystore.ts';

export const KEYSTORE_FORMAT = 'bunker-recovery-key/1';
/** what FORMATS.md section 1 requires of a WRITER */
export const KEYSTORE_WRITE_PARAMS = { n: 131072, r: 8, p: 1, dklen: 32 } as const;
export const MIN_PASSWORD_LENGTH = 8;
export interface KeystoreLabel { account?: Address; chainId?: number; role?: 'emergency' | 'rotating' | 'replacement'; path?: string; createdAt?: string; note?: string }
const rnd = (n: number): Uint8Array => globalThis.crypto.getRandomValues(new Uint8Array(n));
/** 32 CSPRNG bytes that are a valid secp256k1 scalar (rejection sampling) */
export function randomPrivateKey(): Uint8Array { for (let i = 0; i < 64; i++) { const k = rnd(32); if (isValidScalar(k)) return k; } throw new RecoveryError('no-entropy', 'the platform random source produced no valid key'); }

/** Encrypts ONE private key. `unsafeKdfN` is for TESTS ONLY (a power of two >= 2^14, the reader's default floor); production callers never pass it. */
export function encryptKeystore(privateKey: Uint8Array, password: string, label: KeystoreLabel = {}, opts: { unsafeKdfN?: number } = {}): { json: string; address: Address } {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) throw new RecoveryError('password-too-short', `the backup password needs at least ${MIN_PASSWORD_LENGTH} characters`);
  if (!isValidScalar(privateKey)) throw new RecoveryError('bad-key', 'not a valid secp256k1 private key');
  const address = addressOfPrivateKey(privateKey);
  const n = opts.unsafeKdfN ?? KEYSTORE_WRITE_PARAMS.n;
  if (n < KEYSTORE_LIMITS.scrypt.minN || (n & (n - 1)) !== 0) throw new RecoveryError('weak-writer', 'refusing scrypt parameters below the reader floor');
  const iv = rnd(16), salt = rnd(16);
  const [key, kopts] = Keystore.scrypt({ password, n, r: KEYSTORE_WRITE_PARAMS.r, p: KEYSTORE_WRITE_PARAMS.p, salt, iv });
  const ks = Keystore.encrypt(privateKey, key, { id: globalThis.crypto.randomUUID(), iv: kopts.iv, kdf: kopts.kdf, kdfparams: kopts.kdfparams });
  const kp = ks.crypto.kdfparams as { n: number; r: number; p: number; dklen: number; salt: string };
  if (kp.n !== n || kp.r !== KEYSTORE_WRITE_PARAMS.r || kp.p !== KEYSTORE_WRITE_PARAMS.p || kp.dklen !== 32 || kp.salt.length !== 32) throw new RecoveryError('weak-writer', 'the keystore library did not apply the requested scrypt parameters');
  const xb: Record<string, unknown> = { format: KEYSTORE_FORMAT, ...Object.fromEntries(Object.entries(label).filter(([, v]) => v !== undefined)) };
  if (typeof xb.note === 'string' && xb.note.length > 256) xb.note = xb.note.slice(0, 256);
  const file = { version: 3, id: ks.id, address: address.slice(2).toLowerCase(), crypto: ks.crypto, 'x-bunker': xb };
  return { json: JSON.stringify(file, null, 2), address };
}


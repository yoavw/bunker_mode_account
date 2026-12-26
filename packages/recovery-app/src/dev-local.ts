// Local software access for ADDRESS DERIVATION: raw private key, encrypted keystore, recovery phrase (+ passphrase). The secret lives inside a core access object
// only while this function runs; it is disposed in `finally` and only the PUBLIC address(es) leave. Nothing is stored, logged, copied or transmitted.
// (JavaScript offers no guarantee that memory is wiped: see the warning text in the UI.)
import { KeystoreError, MnemonicAccess, KEYSTORE_LIMITS, bunkerPathString, enumerateRange, fromKeystore, fromPrivateKeyText, parseKeystore, parsePathString } from '@bunker/recovery-core';
import type { DerivationRange, WeakKdf } from '@bunker/recovery-core';
import type { DerivedEntry } from './state.ts';
import { requestSize } from './dev-hardware.ts';
import type { DeriveRequest } from './dev-hardware.ts';
import { workerFactory, workerSupported } from './worker.ts';

export function addressOfRawKey(text: string): DerivedEntry {
  const k = fromPrivateKeyText(text);
  try { return { address: k.address, path: '' }; } finally { k.dispose(); }
}

export interface KeystoreInfo { kdf: string; memory: string; detail: string; /** set when the file's KDF is weaker than a new backup's */ weak?: { reason: string; belowFloor: boolean } }
/** structure-only inspection (nothing expensive runs): shows what unlocking will cost before a password is asked. Parameters below the default floors throw KeystoreError('kdf-below-floor') unless `allowBelowFloor` (the advanced option). */
export function inspectKeystore(text: string, allowBelowFloor = false): KeystoreInfo {
  const ks = parseKeystore(text, { allowBelowFloor });
  const weak = ks.weakKdf ? { weak: { reason: ks.weakKdf.reason, belowFloor: ks.weakKdf.belowFloor } } : {};
  if (ks.kdf.kdf === 'scrypt') return { kdf: 'scrypt', memory: `${Math.round((128 * ks.kdf.n * ks.kdf.r * ks.kdf.p) / 1024 / 1024)} MiB`, detail: `scrypt, N=${ks.kdf.n}, r=${ks.kdf.r}, p=${ks.kdf.p}`, ...weak };
  return { kdf: 'pbkdf2', memory: 'small', detail: `pbkdf2-hmac-sha256, ${ks.kdf.c.toLocaleString('en-US')} iterations`, ...weak };
}
export const KDF_BOUNDS_TEXT = `Accepted: scrypt with N from 2^14 to 2^20 (r up to ${KEYSTORE_LIMITS.scrypt.maxR}, p up to ${KEYSTORE_LIMITS.scrypt.maxP}, at most 1 GiB of memory) or pbkdf2 with ${KEYSTORE_LIMITS.pbkdf2.minC.toLocaleString('en-US')} to ${KEYSTORE_LIMITS.pbkdf2.maxC.toLocaleString('en-US')} iterations. Anything weaker than a new backup (scrypt N=2^17, pbkdf2 600,000) is accepted but flagged as weak; below those minimums only with the Advanced option.`;

/** returns the address and whether the heavy computation ran in a worker or inline (blocking the page) */
export async function addressOfKeystore(text: string, password: string, advanced: { allowBelowFloor?: boolean } = {}): Promise<{ entry: DerivedEntry; mode: 'worker' | 'inline'; weakKdf?: WeakKdf }> {
  const adv = advanced.allowBelowFloor ? { allowBelowFloor: true } : {};
  let mode: 'worker' | 'inline' = workerSupported() ? 'worker' : 'inline';
  let k;
  try { k = await fromKeystore(text, password, mode === 'worker' ? { workerFactory, ...adv } : adv); }
  catch (e) {
    // a worker that could not start (not a wrong password) -> inline fallback
    if (mode === 'worker' && e instanceof KeystoreError && e.code === 'kdf-failed') { mode = 'inline'; k = await fromKeystore(text, password, adv); } else throw e;
  }
  try { return { entry: { address: k.address, path: '' }, mode, ...(k.weakKdf ? { weakKdf: k.weakKdf } : {}) }; } finally { k.dispose(); }
}

export function deriveFromMnemonic(phrase: string, passphrase: string, r: DeriveRequest): DerivedEntry[] {
  requestSize(r);
  const acc = new MnemonicAccess(phrase, passphrase === '' ? {} : { passphrase });
  try {
    const out: DerivedEntry[] = [];
    if (r.customPath && r.customPath.trim() !== '') { const path = r.customPath.trim(); parsePathString(path); out.push({ address: acc.addressAtPath(path), path }); return out; }
    for (const id of enumerateRange(r.range as DerivationRange, r.max)) out.push({ address: acc.addressAt(id), path: bunkerPathString(id), id });
    return out;
  } finally { acc.dispose(); }
}

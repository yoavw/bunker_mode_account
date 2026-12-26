// Replacement method 2 (R2_SPEC section 3): GENERATE a fresh private key locally. CSPRNG key; the encrypted keystore (Web3 v3, scrypt N=2^17, r=8, p=1) is the default backup, the raw
// key export is optional and deliberately explicit. THE PLAN CANNOT BE SIGNED until the SAVED backup file has been verified: `verifyBackup` decrypts the file the user selected back with
// the independent importer and compares the derived address with the generated one; only then is the BackupLedger marked (sign/flow.ts checks it) and the secret released from this
// object's references. The application never retains replacement keys and persists nothing; JavaScript gives no zeroization guarantee; no clipboard is used.
import { bytesToHex } from 'viem';
import type { Address } from 'viem';
import { RecoveryError } from '../errors.ts';
import { sameAddress } from '../hex.ts';
import { addressOfPrivateKey, importKeystore, KeystoreError, wipe } from '../keystore.ts';
import type { WeakKdf, WorkerFactory } from '../keystore.ts';
import type { ReplacementChoice } from '../plan/types.ts';
import { encryptKeystore, randomPrivateKey } from './keystoreExport.ts';
import type { KeystoreLabel } from './keystoreExport.ts';
import type { BackupLedger } from './ledger.ts';

export const RAW_KEY_WARNING = 'A raw private key is not encrypted: anyone who sees it controls the authority. Use it only to import into a wallet you trust, never store it in plain text, never paste it into a website, and never send it by message.';
export class GeneratedReplacement {
  #secret: Uint8Array | null;
  readonly address: Address;
  private constructor(secret: Uint8Array) { this.#secret = secret; this.address = addressOfPrivateKey(secret); }
  /** a fresh CSPRNG key */
  static create(): GeneratedReplacement { return new GeneratedReplacement(randomPrivateKey()); }
  /** TESTS: wraps a given key (the object takes ownership of the array) */
  static fromSecret(secret: Uint8Array): GeneratedReplacement { return new GeneratedReplacement(secret); }
  get released(): boolean { return this.#secret === null; }
  private secret(): Uint8Array { if (!this.#secret) throw new RecoveryError('released', 'the generated key was released from this object (its backup was verified, or it was discarded)'); return this.#secret; }
  /** the encrypted backup (default). `file` is a suggested name; saving is the caller's act (nothing is written by this library). */
  exportKeystore(password: string, label: KeystoreLabel = {}, opts: { unsafeKdfN?: number } = {}): { json: string; address: Address; file: string } {
    const r = encryptKeystore(this.secret(), password, { role: 'replacement', ...label }, opts);
    return { ...r, file: `bunker-recovery-key-${this.address.slice(2, 10).toLowerCase()}.json` };
  }
  /** OPTIONAL raw export: refused unless the caller passes the explicit risk acknowledgement; returns `0x` + 64 hex plus the warning to show */
  exportRawKey(ack: { acknowledgeRisks: true }): { privateKey: string; warning: string } {
    if (ack?.acknowledgeRisks !== true) throw new RecoveryError('ack-required', 'exporting a raw private key needs the explicit risk acknowledgement');
    return { privateKey: bytesToHex(this.secret()), warning: RAW_KEY_WARNING };
  }
  /** drops the secret from this object (best effort: no zeroization guarantee) */
  release(): void { if (this.#secret) { wipe(this.#secret); this.#secret = null; } }
  /** the planner input for this replacement; `backupVerified` reflects the ledger (the signing gate checks the ledger again) */
  choice(ledger?: BackupLedger, extra: { label?: string } = {}): ReplacementChoice { return { address: this.address, method: 'generated', backupVerified: ledger?.isVerified(this.address) === true, ...(extra.label ? { label: extra.label } : {}) }; }
}
export type BackupVerification =
  | { ok: true; address: Address; keystoreId?: string; weakKdf?: WeakKdf }
  | { ok: false; code: 'wrong-password' | 'address-mismatch' | 'invalid-file' | 'kdf-below-floor' | 'password-empty'; detail: string };
/**
 * Verifies the SAVED backup: decrypts the file the user selected back (independent importer: structure bounds, MAC, scalar check, file-address check) and compares the derived address
 * with `expectedAddress`. Never throws on user error (wrong file, wrong password). On success marks `ledger` (the signing gate) and releases the generated secret if given.
 */
export async function verifyBackup(file: string | Uint8Array, password: string, expectedAddress: Address, o: { ledger?: BackupLedger; generated?: GeneratedReplacement; workerFactory?: WorkerFactory } = {}): Promise<BackupVerification> {
  if (typeof password !== 'string' || password.length === 0) return { ok: false, code: 'password-empty', detail: 'enter the backup password' };
  let key: Awaited<ReturnType<typeof importKeystore>>;
  try { key = await importKeystore(file, password, o.workerFactory ? { workerFactory: o.workerFactory } : {}); }
  catch (e) {
    if (e instanceof KeystoreError) return { ok: false, code: e.code === 'mac-mismatch' ? 'wrong-password' : e.code === 'kdf-below-floor' ? 'kdf-below-floor' : e.code === 'address-mismatch' ? 'address-mismatch' : 'invalid-file', detail: e.message.slice(0, 200) };
    return { ok: false, code: 'invalid-file', detail: 'the file could not be read as a keystore' };
  }
  try {
    if (!sameAddress(key.address, expectedAddress)) return { ok: false, code: 'address-mismatch', detail: `the file decrypts to ${key.address}, not to the generated address ${expectedAddress}: this is not the backup of this key` };
    let id: string | undefined; try { const j = JSON.parse(typeof file === 'string' ? file : new TextDecoder().decode(file)) as { id?: unknown }; if (typeof j.id === 'string') id = j.id.slice(0, 64); } catch { /* informational */ }
    o.ledger?.markVerified({ address: key.address, ...(id ? { keystoreId: id } : {}), weakKdf: key.weakKdf !== undefined });
    o.generated?.release();
    return { ok: true, address: key.address, ...(id ? { keystoreId: id } : {}), ...(key.weakKdf ? { weakKdf: key.weakKdf } : {}) };
  } finally { wipe(key.privateKey); }
}

// LOCAL software access (read-only milestone): private key, keystore, mnemonic (+ passphrase). They yield ADDRESSES and answer `holds(address)`; no signing
// function exists in this package. Secrets stay inside the object, can be wiped with `dispose()`, and are never persisted, logged or exported. Documented limit:
// JavaScript gives no zeroization guarantee (see keystore.ts).
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import type { Address } from 'viem';
import { RecoveryError } from './errors.ts';
import { sameAddress } from './hex.ts';
import { enumerateRange, bunkerPath, bunkerPathString, formatPath, parsePathString } from './authority.ts';
import type { AccessMethod, BunkerKeyId, DerivationRange, DerivedAddress } from './authority.ts';
import { addressOfPrivateKey, importKeystore, wipe } from './keystore.ts';
import type { WeakKdf, WorkerFactory } from './keystore.ts';
import { importRawKey } from './rawkey.ts';

/** one fixed address (private key or keystore). `kind` says where it came from. */
export class SingleKeyAccess implements AccessMethod {
  #secret: Uint8Array | null;
  readonly address: Address;
  constructor(readonly kind: 'private-key' | 'keystore', secret: Uint8Array) { this.#secret = secret; this.address = addressOfPrivateKey(secret); }
  describe(): string { return `${this.kind === 'private-key' ? 'private key' : 'keystore'} controlling ${this.address}`; }
  async holds(address: Address): Promise<boolean> { return this.#secret !== null && sameAddress(address, this.address); }
  /** overwrite the secret held by this object (best effort: no zeroization guarantee in JavaScript) */
  dispose(): void { if (this.#secret) { wipe(this.#secret); this.#secret = null; } }
  get disposed(): boolean { return this.#secret === null; }
  /** Lends the secret to `fn` for the duration of the call (the callback must not keep it). The ONLY consumer is the designated local signer module (src/sign/local.ts, R2a); nothing else is meant to use it. */
  useSecret<T>(fn: (secret: Uint8Array) => T): T { if (!this.#secret) throw new RecoveryError('disposed', 'this key access was disposed'); return fn(this.#secret); }
}
export const fromPrivateKeyText = (text: string): SingleKeyAccess => { const { privateKey } = importRawKey(text); return new SingleKeyAccess('private-key', privateKey); };
export async function fromKeystore(file: string | Uint8Array, password: string, opts: { workerFactory?: WorkerFactory; allowBelowFloor?: boolean } = {}): Promise<SingleKeyAccess & { weakKdf?: WeakKdf }> {
  const k = await importKeystore(file, password, opts); const a: SingleKeyAccess & { weakKdf?: WeakKdf } = new SingleKeyAccess('keystore', k.privateKey); if (k.weakKdf) a.weakKdf = k.weakKdf; return a;
}

export interface MnemonicOptions { passphrase?: string }
/** BIP-39 mnemonic (+ optional passphrase) -> addresses at any BIP-32 path (Bunker spec v2 paths or arbitrary user paths). The seed is kept only for the object's lifetime. */
export class MnemonicAccess implements AccessMethod {
  readonly kind = 'mnemonic' as const;
  #master: HDKey | null;
  readonly #derived = new Set<string>();
  constructor(mnemonic: string, opts: MnemonicOptions = {}) {
    const m = mnemonic.normalize('NFKD').trim().split(/\s+/).join(' ');
    if (!validateMnemonic(m, wordlist)) throw new RecoveryError('bad-mnemonic', 'not a valid BIP-39 English mnemonic (word list or checksum)');
    const seed = mnemonicToSeedSync(m, opts.passphrase ?? '');
    this.#master = HDKey.fromMasterSeed(seed);
    wipe(seed);
  }
  describe(): string { return 'mnemonic (BIP-39)'; }
  private requireMaster(): HDKey { if (!this.#master) throw new RecoveryError('disposed', 'this mnemonic access was disposed'); return this.#master; }
  /** address at a path given as numbers (hardened bit set) or as `m/44'/...` */
  addressAtPath(path: readonly number[] | string): Address {
    const comps = typeof path === 'string' ? parsePathString(path) : [...path];
    const child = this.requireMaster().derive(formatPath(comps));
    try {
      if (!child.privateKey) throw new RecoveryError('derive-failed', 'derivation produced no key');
      const a = addressOfPrivateKey(child.privateKey);
      this.#derived.add(a.toLowerCase());
      return a;
    } finally { child.wipePrivateData(); }
  }
  addressAt(id: BunkerKeyId): Address { return this.addressAtPath(bunkerPath(id)); }
  async *listAddresses(range: DerivationRange, opts: { signal?: AbortSignal; max?: number } = {}): AsyncGenerator<DerivedAddress> {
    for (const id of enumerateRange(range, opts.max)) {
      if (opts.signal?.aborted) return;
      yield { id, path: bunkerPathString(id), address: this.addressAt(id) };
    }
  }
  /** Lends the private key at `path` to `fn` for the duration of the call (see SingleKeyAccess.useSecret); the derived private data is wiped afterwards. */
  useKeyAtPath<T>(path: readonly number[] | string, fn: (secret: Uint8Array) => T): T {
    const comps = typeof path === 'string' ? parsePathString(path) : [...path];
    const child = this.requireMaster().derive(formatPath(comps));
    try { if (!child.privateKey) throw new RecoveryError('derive-failed', 'derivation produced no key'); return fn(child.privateKey); } finally { child.wipePrivateData(); }
  }
  /** true when this seed derived the address earlier in this session (a lookup, not a scan) */
  async holds(address: Address): Promise<boolean> { return this.#derived.has(address.toLowerCase()); }
  dispose(): void { this.#master?.wipePrivateData(); this.#master = null; this.#derived.clear(); }
}

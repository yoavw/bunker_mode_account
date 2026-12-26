// The ONE module that signs an OUTER (direct submission) Ethereum transaction: explicitly allowlisted in scripts/check-boundary.mjs and test/policy.test.ts, separate from src/sign/* (which signs recovery
// authorizations). The submission EOA is an ordinary non-delegated account funded by the user to pay gas; it is NOT, and must never be, a recovery authority of any account (`assertDistinctFromAuthorities`).
// Its secret exists only in memory, only as long as the caller keeps this object, and `dispose()` overwrites the held bytes (JavaScript offers no stronger guarantee). It is never logged, persisted or put in a URL.
import { bytesToHex, keccak256, serializeTransaction } from 'viem';
import type { Address, Hex } from 'viem';
import { sign } from 'viem/accounts';
import { RecoveryError } from '../errors.ts';
import { addressOfPrivateKey, isValidScalar, wipe } from '../keystore.ts';
import { importRawKey } from '../rawkey.ts';
import { encryptKeystore, randomPrivateKey } from '../replacement/keystoreExport.ts';
import type { KeystoreLabel } from '../replacement/keystoreExport.ts';
import { sameAddress } from '../hex.ts';

export interface OuterTxFields { chainId: number; to: Address; data: Hex; nonce: number; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; value: 0n }
export interface OuterSigner { readonly address: Address; signOuter(tx: OuterTxFields): Promise<Hex>; dispose?(): void }

/** a submission EOA that is, or could be mistaken for, a recovery authority is refused: the keys must stay separate (an outer-gas key is exposed to the node operators and to every bundler of the network) */
export function assertDistinctFromAuthorities(eoa: Address, authorities: Iterable<string>): void {
  for (const a of authorities) if (sameAddress(a, eoa)) throw new RecoveryError('eoa-is-authority', 'the submission EOA must be a different key from every recovery authority (authenticator, replacements, additions, retirements and every discovered or exposed authority)');
}

export class LocalOuterSigner implements OuterSigner {
  readonly address: Address; #key: Uint8Array | null;
  private constructor(key: Uint8Array) { this.#key = key; this.address = addressOfPrivateKey(key); }
  /** a fresh CSPRNG key (the caller MUST offer a backup before funding it: `exportKeystore`) */
  static generate(): LocalOuterSigner { return new LocalOuterSigner(randomPrivateKey()); }
  /** takes ownership of the bytes (they are overwritten by `dispose`) */
  static fromPrivateKey(key: Uint8Array): LocalOuterSigner { if (!isValidScalar(key)) throw new RecoveryError('bad-key', 'not a valid secp256k1 private key'); return new LocalOuterSigner(key); }
  static fromRawKeyText(text: string): LocalOuterSigner { const k = importRawKey(text); return new LocalOuterSigner(k.privateKey); }
  /** Web3 Secret Storage v3 backup of the submission key (scrypt N=2^17): an INDEPENDENT backup option for the key that holds the outer gas funds */
  exportKeystore(password: string, label: KeystoreLabel = {}): { json: string; address: Address } { if (!this.#key) throw new RecoveryError('disposed', 'the submission key was released'); return encryptKeystore(this.#key, password, { ...label, note: label.note ?? 'Bunker recovery submission EOA (gas only: not a recovery authority)' }); }
  async signOuter(tx: OuterTxFields): Promise<Hex> {
    if (!this.#key) throw new RecoveryError('disposed', 'the submission key was released');
    // The EIP-1559 transaction is serialized, its hash signed with the key (secp256k1) and the signed form serialized: what viem's account object does, written out so that the application bundle carries only this
    // primitive (an account object would also bring its message, typed-data and authorization signing methods into the artifact).
    const fields = { type: 'eip1559' as const, chainId: tx.chainId, to: tx.to, data: tx.data, nonce: tx.nonce, gas: tx.gas, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas, value: 0n };
    const sig = await sign({ hash: keccak256(serializeTransaction(fields)), privateKey: bytesToHex(this.#key) });
    const yParity = sig.yParity ?? (sig.v === 28n || sig.v === 1n ? 1 : 0);
    return serializeTransaction(fields, { r: sig.r, s: sig.s, yParity });
  }
  dispose(): void { if (this.#key) { wipe(this.#key); this.#key = null; } }
}

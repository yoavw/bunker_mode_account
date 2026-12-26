// LOCAL signer: a private key, keystore or mnemonic-derived key held by the R1 access objects (`SingleKeyAccess`, `MnemonicAccess`) signs the EIP-191 digest of the 32 raw userOpHash
// bytes with secp256k1 (low s, no network). The secret is only lent to the signing call and never copied into this object; JavaScript gives no zeroization guarantee.
import { bytesToHex, concat, hashMessage, hexToBytes, numberToHex, pad } from 'viem';
import { privateKeyToAddress, sign } from 'viem/accounts';
import type { Address, Hex } from 'viem';
import type { MnemonicAccess, SingleKeyAccess } from '../local.ts';
import { sameAddress } from '../hex.ts';
import type { PreflightResult, SignerPort, SignOutcome, SignRequest } from './flow.ts';

export type LocalKeySource = { access: SingleKeyAccess } | { mnemonic: MnemonicAccess; path: string | readonly number[] };
export class LocalSigner implements SignerPort {
  readonly kind = 'local' as const;
  constructor(private readonly src: LocalKeySource) {}
  describe(): string { return 'local key (signs in this page; no network)'; }
  private lend<T>(fn: (secret: Uint8Array) => T): T { return 'access' in this.src ? this.src.access.useSecret(fn) : this.src.mnemonic.useKeyAtPath(this.src.path, fn); }
  private addressOf(): Address { return this.lend((k) => privateKeyToAddress(bytesToHex(k))); }
  async preflight(req: SignRequest): Promise<PreflightResult> {
    try { const a = this.addressOf(); return sameAddress(a, req.address) ? { ok: true } : { ok: false, code: 'local-address-mismatch', detail: `this key controls ${a}, not the authenticator ${req.address}` }; }
    catch (e) { return { ok: false, code: 'local-key-unavailable', detail: e instanceof Error ? e.message.slice(0, 120) : 'the key is not available' }; }
  }
  async sign(req: SignRequest): Promise<SignOutcome> {
    try {
      const digest = hashMessage({ raw: hexToBytes(req.userOpHash) });
      const s = await this.lend((k) => sign({ hash: digest, privateKey: bytesToHex(k) }));
      const signature: Hex = concat([pad(s.r, { size: 32 }), pad(s.s, { size: 32 }), numberToHex(27 + (s.yParity ?? 0), { size: 1 })]);
      return { kind: 'signed', signature };
    } catch (e) { return { kind: 'uncertain', reason: `local signing failed (${e instanceof Error ? e.message.slice(0, 100) : 'error'})` }; }
  }
}

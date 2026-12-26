// The Signer interface. Implementations hold or reach the key material; this library never sees a private key or xpub of a hardware signer.
// A signer is asked for exactly one thing: personal_sign of the 32 raw bytes of the userOpHash at a bunker key id (signature type v = 31/32 after
// conversion; docs/SIGNATURE_FORMAT.md). Nothing in `estimate/` may import this module (checked by test/import-graph.test.ts).
import type { Address, Hex } from 'viem';
import { HDKey } from 'viem/accounts';
import { bytesToHex, hexToBytes } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { bunkerPath, signUserOpHash, parseSignature, recoverSigner, SECP256K1_N, type BunkerKeyId } from '@bunker/core';
import { mnemonicToSeedSync as _m } from './bip39.ts';

/** The device or user explicitly refused: DEFINITELY no signature was produced. Anything else is "unknown outcome" and stays exposed. */
export class SignerCancelled extends Error { constructor(m = 'signing was cancelled on the device') { super(m); this.name = 'SignerCancelled'; } }

/** The device returned a signature, but it does not recover to the key it was asked to sign with (wrong seed/passphrase/device, or a wrong address record). A signing DID happen; the signature is unusable for this operation. */
export class SignatureMismatch extends Error {
  constructor(readonly expected: Address, readonly recovered: Address | null, readonly reason: string) {
    super(recovered ? `the signature does not recover to the expected signer ${expected} (it recovers to ${recovered}): refusing it` : `the signature is unusable (${reason}): refusing it`);
    this.name = 'SignatureMismatch';
  }
}

export interface RawSignature { r: Hex; s: Hex; v: number }
export interface Signer {
  readonly kind: 'software' | 'ledger' | 'trezor' | (string & {});
  /** the address of a bunker key (no signing; hardware may show nothing or a prompt, documented per device) */
  getAddress(id: BunkerKeyId): Promise<Address>;
  /** personal_sign over the 32 raw bytes of `userOpHash` */
  personalSignDigest(id: BunkerKeyId, userOpHash: Hex): Promise<RawSignature>;
}

/** Convert a device's (r,s,v) personal_sign result to the account's 65-byte format (v 31/32), normalising to low-s, and verify it recovers to `expected`. */
export async function toAccountSignature(raw: RawSignature, userOpHash: Hex, expected: Address): Promise<Hex> {
  let s = BigInt(raw.s);
  let rec = raw.v >= 27 ? raw.v - 27 : raw.v; // 0/1
  if (s > SECP256K1_N >> 1n) { s = SECP256K1_N - s; rec ^= 1; }
  const v = 31 + rec;
  const sig = (`0x${BigInt(raw.r).toString(16).padStart(64, '0')}${s.toString(16).padStart(64, '0')}${v.toString(16).padStart(2, '0')}`) as Hex;
  const p = parseSignature(sig);
  if (!p.ok) throw new SignatureMismatch(expected, null, String(p.error));
  const who = await recoverSigner(userOpHash, sig);
  if (!who || who.toLowerCase() !== expected.toLowerCase()) throw new SignatureMismatch(expected, who ?? null, who ? 'recovers to another address' : 'no signer could be recovered');
  return sig;
}

/**
 * SOFTWARE seed signer: derives the bunker key from a BIP-39 mnemonic in process memory. It gives NONE of the protection of a hardware wallet
 * (the seed is in this process). Intended for tests and the dev chain; the CLI requires an explicit flag to use it.
 */
export class SoftwareSeedSigner implements Signer {
  readonly kind = 'software';
  private root: HDKey;
  constructor(mnemonic: string, passphrase = '') { this.root = HDKey.fromMasterSeed(_m(mnemonic, passphrase)); }
  private pk(id: BunkerKeyId): Hex {
    let k = this.root;
    for (const c of bunkerPath(id)) k = k.deriveChild(c);
    if (!k.privateKey) throw new Error('no private key');
    return bytesToHex(k.privateKey);
  }
  async getAddress(id: BunkerKeyId): Promise<Address> { return privateKeyToAddress(this.pk(id)); }
  /**
   * EXPORT of one derived private key (32 bytes). A method of THIS class only, deliberately NOT part of the `Signer` interface: a hardware signer can never offer it, and generic code that
   * holds a `Signer` cannot reach it. Used only by the explicit, user-initiated emergency-key export (CLI `keys export`, the extension's export window), which is restricted to the software
   * test signer on development chains. The caller must wipe the returned bytes and must never log, print or store them unencrypted by default.
   */
  exportPrivateKey(id: BunkerKeyId): Uint8Array { return hexToBytes(this.pk(id)); }
  async personalSignDigest(id: BunkerKeyId, userOpHash: Hex): Promise<RawSignature> {
    const sig = await signUserOpHash(this.pk(id), userOpHash, 'personal');
    return { r: (`0x${sig.slice(2, 66)}`) as Hex, s: (`0x${sig.slice(66, 130)}`) as Hex, v: parseInt(sig.slice(130), 16) - 4 };
  }
}

/**
 * What a device failure PROVES. Only an explicit refusal by the user on the device proves that no signature was produced. Everything else (USB or transport failure,
 * disconnection, timeout, locked device, wrong app, unexpected message, any firmware failure) leaves the outcome UNKNOWN: a signature may already exist, so the key stays
 * recorded as possibly exposed.
 */
export type DeviceOutcome = 'definitely_rejected' | 'unknown';
export function classifyDeviceError(e: unknown): DeviceOutcome {
  const x = e as { statusCode?: number; kind?: string; name?: string };
  if (x?.statusCode === 0x6985) return 'definitely_rejected'; // Ledger: conditions of use not satisfied = the user rejected on the device
  if (x?.name === 'TrezorError' && x.kind === 'user_cancelled') return 'definitely_rejected'; // Trezor Failure_ActionCancelled / PinCancelled
  return 'unknown';
}

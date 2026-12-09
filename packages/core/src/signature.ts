// ERC-4337 signatures of the Bunker Mode account: a plain 65-byte ECDSA signature r || s || v over the standard EntryPoint `userOpHash`,
// using Safe's convention for the signature type in `v`:
//   v = 27 / 28  ('typed')    ECDSA over `userOpHash` itself (the EIP-712 digest; eth_signTypedData_v4 of the PackedUserOperation)
//   v = 31 / 32  ('personal') ECDSA over the EIP-191 personal_sign wrapping of the 32-byte `userOpHash` (recovered with v - 4)
// Anything else is unsupported. Mirrors SimpleBunkerModeAccount._recover (OpenZeppelin ECDSA semantics: low-s only).
// There is no other digest: the replacement signer is in `callData`, which `userOpHash` commits to (rotation.ts).
import { hashMessage, hexToBigInt, hexToBytes, isHex, size, slice, concat, numberToHex, pad, recoverAddress } from 'viem';
import { sign } from 'viem/accounts';
import type { Address, Hex } from 'viem';

export type SignatureKind = 'typed' | 'personal';
export const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const SECP256K1_HALF_N = SECP256K1_N >> 1n;

/** The value ECDSA signs for a given userOpHash and kind. */
export function digestToSign(userOpHash: Hex, kind: SignatureKind): Hex {
  if (!isHex(userOpHash) || size(userOpHash) !== 32) throw new TypeError('userOpHash must be 32 bytes');
  return kind === 'typed' ? userOpHash : hashMessage({ raw: hexToBytes(userOpHash) });
}

export interface ParsedSignature { kind: SignatureKind; r: Hex; s: Hex; v: number; recoveryV: 27 | 28 }
export type SignatureError = 'length' | 'v' | 'high-s' | 'zero-component';

/** Strict parse: exactly 65 bytes, v in {27, 28, 31, 32}, 0 < r < n, 0 < s <= n/2. Never throws on untrusted input. */
export function parseSignature(signature: Hex): { ok: true; value: ParsedSignature } | { ok: false; error: SignatureError } {
  if (!isHex(signature) || size(signature) !== 65) return { ok: false, error: 'length' };
  const r = slice(signature, 0, 32), s = slice(signature, 32, 64), v = Number(hexToBigInt(slice(signature, 64, 65)));
  if (v !== 27 && v !== 28 && v !== 31 && v !== 32) return { ok: false, error: 'v' };
  const rn = hexToBigInt(r), sn = hexToBigInt(s);
  if (rn === 0n || sn === 0n || rn >= SECP256K1_N) return { ok: false, error: 'zero-component' };
  if (sn > SECP256K1_HALF_N) return { ok: false, error: 'high-s' };
  const personal = v > 30;
  return { ok: true, value: { kind: personal ? 'personal' : 'typed', r, s, v, recoveryV: (personal ? v - 4 : v) as 27 | 28 } };
}

/** Sign a userOpHash. Low-s is guaranteed by the underlying library; verified here anyway. */
export async function signUserOpHash(privateKey: Hex, userOpHash: Hex, kind: SignatureKind): Promise<Hex> {
  const sig = await sign({ hash: digestToSign(userOpHash, kind), privateKey, to: 'object' });
  if (hexToBigInt(sig.s) > SECP256K1_HALF_N) throw new Error('signer produced a high-s signature');
  const v = 27 + (sig.yParity ?? 0) + (kind === 'personal' ? 4 : 0);
  return concat([pad(sig.r, { size: 32 }), pad(sig.s, { size: 32 }), numberToHex(v, { size: 1 })]);
}

/** Recover the signer of a userOpHash from a signature field; null if the signature is unsupported or does not recover. */
export async function recoverSigner(userOpHash: Hex, signature: Hex): Promise<Address | null> {
  const p = parseSignature(signature);
  if (!p.ok) return null;
  try {
    return await recoverAddress({ hash: digestToSign(userOpHash, p.value.kind), signature: { r: p.value.r, s: p.value.s, yParity: p.value.recoveryV - 27 } });
  } catch { return null; }
}
